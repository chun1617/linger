package runtimesetup

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var (
	genericURLPattern  = regexp.MustCompile(`https://[^\s"'<>]+`)
	deviceCodePattern  = regexp.MustCompile(`\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b`)
)

func isSupportedRuntime(runtimeKind string) bool {
	switch runtimeKind {
	case "codex", "claude", "pi", "antigravity", "mimocode", "kimicode":
		return true
	default:
		return false
	}
}

func runtimeBinaryName(runtimeKind string) string {
	switch runtimeKind {
	case "codex":
		return "codex"
	case "claude":
		return "claude"
	case "pi":
		return "pi"
	case "antigravity":
		return "agy"
	case "kimicode":
		return "kimi"
	default:
		return "mimo"
	}
}

// startBrowserCaptureOAuth launches a CLI OAuth command with a temporary
// BROWSER hook script that captures the auto-callback authorization URL (for
// example Claude Code's http://localhost:<port>/callback URL) without opening
// a browser on the daemon host. It also scans combined stdout/stderr for a
// matching authorization URL and optional device user_code.
func startBrowserCaptureOAuth(
	ctx context.Context,
	runtimeKind string,
	executable string,
	args []string,
	env map[string]string,
	preferBrowserHook bool,
) (string, string, func() error, func(), error) {
	hookDir, err := os.MkdirTemp("", "linger-oauth-hook-")
	if err != nil {
		return "", "", nil, nil, err
	}
	captureFile := filepath.Join(hookDir, "url.txt")
	hookPath, err := writeBrowserCaptureHook(hookDir, captureFile)
	if err != nil {
		_ = os.RemoveAll(hookDir)
		return "", "", nil, nil, err
	}

	runEnv := make(map[string]string, len(env)+1)
	for key, value := range env {
		runEnv[key] = value
	}
	runEnv["BROWSER"] = hookPath

	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Env = envList(runEnv)
	if home := envLookupCaseInsensitive(runEnv, "HOME"); home != "" {
		cmd.Dir = home
	} else if home := envLookupCaseInsensitive(runEnv, "USERPROFILE"); home != "" {
		cmd.Dir = home
	}
	pipeRead, pipeWrite, err := os.Pipe()
	if err != nil {
		_ = os.RemoveAll(hookDir)
		return "", "", nil, nil, err
	}
	cmd.Stdout = pipeWrite
	cmd.Stderr = pipeWrite
	if err := process.Start(cmd); err != nil {
		_ = pipeRead.Close()
		_ = pipeWrite.Close()
		_ = os.RemoveAll(hookDir)
		return "", "", nil, nil, err
	}
	_ = pipeWrite.Close()

	doneCh := make(chan error, 1)
	go func() {
		doneCh <- cmd.Wait()
	}()

	stop := func() {
		_ = process.Signal(cmd, syscall.SIGTERM)
		if !process.WaitEmpty(cmd, time.Second) {
			_ = process.Signal(cmd, syscall.SIGKILL)
			_ = process.WaitEmpty(cmd, 2*time.Second)
		}
		process.Release(cmd)
		_ = pipeRead.Close()
		_ = os.RemoveAll(hookDir)
	}

	type parsedOAuth struct {
		authURL  string
		userCode string
		fromHook bool
	}
	foundCh := make(chan parsedOAuth, 4)

	// Poll the BROWSER capture file so CLIs that pass a localhost-callback URL
	// to $BROWSER (while printing a manual fallback URL to stdout) return the
	// seamless auto-callback URL.
	hookDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-hookDone:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				raw, readErr := os.ReadFile(captureFile)
				if readErr != nil {
					continue
				}
				candidate := strings.TrimRight(strings.TrimSpace(string(raw)), ".,;:)")
				if candidate != "" && validAuthURL(runtimeKind, candidate) {
					select {
					case foundCh <- parsedOAuth{authURL: candidate, fromHook: true}:
					default:
					}
					return
				}
			}
		}
	}()

	go func() {
		scanner := bufio.NewScanner(pipeRead)
		var authURL, userCode string
		for scanner.Scan() {
			line := stripANSI(scanner.Text())
			if authURL == "" {
				for _, match := range genericURLPattern.FindAllString(line, -1) {
					cleaned := strings.TrimRight(match, ".,;:)")
					if validAuthURL(runtimeKind, cleaned) {
						authURL = cleaned
						if code := queryUserCode(authURL); code != "" {
							userCode = code
						}
						break
					}
				}
			}
			if userCode == "" {
				if match := deviceCodePattern.FindString(line); match != "" {
					userCode = match
				}
			}
			if authURL != "" && (userCode != "" || !strings.Contains(authURL, "device")) {
				select {
				case foundCh <- parsedOAuth{authURL: authURL, userCode: userCode}:
				default:
				}
				break
			}
		}
		if authURL != "" {
			select {
			case foundCh <- parsedOAuth{authURL: authURL, userCode: userCode}:
			default:
			}
		}
		for scanner.Scan() {
		}
	}()

	wait := func() error {
		return <-doneCh
	}

	startTimer := time.NewTimer(oauthStartBudget)
	defer startTimer.Stop()
	var fallback *parsedOAuth
	var graceTimer *time.Timer
	var graceCh <-chan time.Time
	defer func() {
		close(hookDone)
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	for {
		select {
		case result := <-foundCh:
			if result.fromHook || !preferBrowserHook {
				return result.authURL, result.userCode, wait, stop, nil
			}
			copied := result
			fallback = &copied
			if graceTimer == nil {
				// Give the BROWSER hook a brief window to deliver a localhost
				// auto-callback URL before falling back to stdout's URL.
				graceTimer = time.NewTimer(1500 * time.Millisecond)
				graceCh = graceTimer.C
			}
		case <-graceCh:
			if fallback != nil {
				return fallback.authURL, fallback.userCode, wait, stop, nil
			}
		case err := <-doneCh:
			stop()
			if err == nil {
				return "", "", nil, nil, errors.New("Sign-in process exited before producing an authorization URL")
			}
			return "", "", nil, nil, err
		case <-startTimer.C:
			if fallback != nil {
				return fallback.authURL, fallback.userCode, wait, stop, nil
			}
			stop()
			return "", "", nil, nil, errors.New("Timed out waiting for authorization URL")
		case <-ctx.Done():
			stop()
			return "", "", nil, nil, ctx.Err()
		}
	}
}

func writeBrowserCaptureHook(dir, captureFile string) (string, error) {
	if runtime.GOOS == "windows" {
		hookPath := filepath.Join(dir, "capture-browser.cmd")
		content := fmt.Sprintf("@echo off\r\necho %%~1>\"%s\"\r\nexit /b 0\r\n", captureFile)
		if err := os.WriteFile(hookPath, []byte(content), 0o700); err != nil {
			return "", err
		}
		return hookPath, nil
	}
	hookPath := filepath.Join(dir, "capture-browser.sh")
	content := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$1\" > %q\n", captureFile)
	if err := os.WriteFile(hookPath, []byte(content), 0o700); err != nil {
		return "", err
	}
	return hookPath, nil
}

var ansiEscapePattern = regexp.MustCompile(`\x1b\[[0-9;]*[A-Za-z]`)

func stripANSI(text string) string {
	return ansiEscapePattern.ReplaceAllString(text, "")
}

func queryUserCode(rawURL string) string {
	idx := strings.Index(rawURL, "user_code=")
	if idx < 0 {
		return ""
	}
	rest := rawURL[idx+len("user_code="):]
	if amp := strings.IndexByte(rest, '&'); amp >= 0 {
		rest = rest[:amp]
	}
	return strings.TrimSpace(rest)
}

func startClaudeOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	return startBrowserCaptureOAuth(ctx, "claude", executable, []string{"auth", "login"}, env, true)
}

func startCodexOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	authURL, userCode, wait, stop, err := startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login"}, env, true)
	if err == nil {
		return authURL, userCode, wait, stop, nil
	}
	// If localhost:1455 cannot bind (for example another login is running),
	// fall back to Codex's RFC 8628 device-code flow.
	return startBrowserCaptureOAuth(ctx, "codex", executable, []string{"login", "--device-auth"}, env, false)
}

func startAntigravityOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	return startBrowserCaptureOAuth(ctx, "antigravity", executable, nil, env, true)
}

const piOAuthBridgeScript = `
import path from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const piExec = process.argv[1];
const resolved = realpathSync(piExec);
const pkgRoot = resolved.includes(path.sep + "dist" + path.sep)
  ? resolved.slice(0, resolved.indexOf(path.sep + "dist" + path.sep))
  : path.dirname(path.dirname(resolved));
const { ModelRuntime } = await import(pathToFileURL(path.join(pkgRoot, "dist", "index.js")).href);
const runtime = await ModelRuntime.create();
await runtime.login("openai-codex", "oauth", {
  notify(event) {
    if (event?.type === "auth_url" && event.url) {
      console.log("LINGER_OAUTH_URL=" + event.url);
    } else if (event?.type === "device_code" && event.verificationUri) {
      console.log("LINGER_OAUTH_URL=" + event.verificationUri);
      if (event.userCode) console.log("LINGER_OAUTH_CODE=" + event.userCode);
    }
  },
  async prompt(req) {
    if (req?.type === "select" && Array.isArray(req.options) && req.options.length > 0) {
      const browser = req.options.find((opt) => String(opt.id).includes("browser"));
      return (browser || req.options[0]).id;
    }
    return new Promise((_resolve, reject) => {
      if (req?.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      req?.signal?.addEventListener?.("abort", () => reject(new Error("aborted")), { once: true });
    });
  },
});
if (typeof runtime.settleCredentialWrites === "function") {
  await runtime.settleCredentialWrites();
}
process.exit(0);
`

func startPiOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	nodeBin, err := resolveNodeBinary(env)
	if err != nil {
		return "", "", nil, nil, errors.New("Node.js is required to start Pi web sign-in")
	}
	return startBrowserCaptureOAuth(
		ctx,
		"pi",
		nodeBin,
		[]string{"--input-type=module", "-e", piOAuthBridgeScript, executable},
		env,
		false,
	)
}

func resolveNodeBinary(env map[string]string) (string, error) {
	name := "node"
	if runtime.GOOS == "windows" {
		name = "node.exe"
	}
	for _, dir := range filepath.SplitList(envLookupCaseInsensitive(env, "PATH")) {
		if !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
			return candidate, nil
		}
	}
	return exec.LookPath(name)
}
