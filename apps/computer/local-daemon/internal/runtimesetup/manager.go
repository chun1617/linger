// Package runtimesetup installs supported domestic coding CLIs (MiMo Code and
// Kimi Code) in the background and drives their web OAuth sign-in flows without
// requiring the user to open a terminal.
package runtimesetup

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	installTimeout   = 5 * time.Minute
	oauthWaitTimeout = 15 * time.Minute
	oauthStartBudget = 20 * time.Second
	serveReadyBudget = 15 * time.Second
)

// SetupError is a structured, owner-visible failure from runtime setup.
type SetupError struct {
	Code      string
	Message   string
	Retryable bool
}

func (e *SetupError) Error() string { return e.Message }

// Options configures a Manager for one Local Computer Daemon.
type Options struct {
	// ResolveEnvironment returns the current runtime environment map.
	ResolveEnvironment func() map[string]string
	// ResolveConfiguredPaths returns any explicitly configured runtime paths.
	ResolveConfiguredPaths func() map[string]string
	// CurrentStatus returns the latest discovered status ("not_installed",
	// "authentication_required", "ready", etc.) for a runtime kind.
	CurrentStatus func(runtimeKind string) string
	// RefreshDiagnostics runs discovery and publishes updated diagnostics.
	RefreshDiagnostics func(ctx context.Context)
	// InstallRunner overrides the installer command in tests.
	InstallRunner func(ctx context.Context, runtimeKind string, env map[string]string) error
	// LoginStarter overrides the OAuth starter in tests.
	LoginStarter func(ctx context.Context, runtimeKind, executable string, env map[string]string) (authURL, userCode string, wait func() error, stop func(), err error)
	// DeepSeekBaseURL overrides the default DeepSeek API base URL in tests.
	DeepSeekBaseURL string
	// HTTPClient overrides the outbound HTTP client used to verify API keys in tests.
	HTTPClient *http.Client
}

type runtimeJob struct {
	status wire.RuntimeSetupStatus
	cancel context.CancelFunc
	stop   func()
	gen    uint64
}

// Manager coordinates background install and OAuth login jobs per managed runtime.
type Manager struct {
	opts Options

	mu   sync.Mutex
	jobs map[string]*runtimeJob
	gen  uint64
}

// New creates a Manager for mimocode and kimicode setup flows.
func New(opts Options) *Manager {
	return &Manager{
		opts: opts,
		jobs: make(map[string]*runtimeJob),
	}
}

// Close cancels any running setup or OAuth helper processes.
func (m *Manager) Close() {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, job := range m.jobs {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
	}
	m.jobs = make(map[string]*runtimeJob)
}

// Act dispatches a status, install, login, or cancel action for runtimeKind.
func (m *Manager) Act(ctx context.Context, runtimeKind, action string) (wire.RuntimeSetupStatus, error) {
	if !isSupportedRuntime(runtimeKind) {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "One-click setup is not supported for this runtime",
			Retryable: false,
		}
	}
	switch action {
	case "status":
		return m.status(runtimeKind), nil
	case "install":
		return m.install(runtimeKind)
	case "login":
		return m.login(ctx, runtimeKind)
	case "cancel":
		return m.cancel(runtimeKind), nil
	default:
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported runtime setup action",
			Retryable: false,
		}
	}
}

func (m *Manager) currentDiscoveredStatus(runtimeKind string) string {
	if m.opts.CurrentStatus == nil {
		return ""
	}
	return m.opts.CurrentStatus(runtimeKind)
}

func (m *Manager) status(runtimeKind string) wire.RuntimeSetupStatus {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	m.mu.Lock()
	defer m.mu.Unlock()
	job := m.jobs[runtimeKind]
	if discovered == "ready" {
		if job != nil && (job.status.Phase == "awaiting_oauth" || job.status.Phase == "completing" || job.status.Phase == "installed" || job.status.Phase == "idle") {
			if job.cancel != nil {
				job.cancel()
			}
			if job.stop != nil {
				job.stop()
			}
			delete(m.jobs, runtimeKind)
		}
		if job == nil || job.status.Phase != "installing" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}
		}
	}
	if job != nil {
		return cloneStatus(job.status)
	}
	if discovered == "authentication_required" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}
	}
	return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "idle"}
}

func (m *Manager) cancel(runtimeKind string) wire.RuntimeSetupStatus {
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
		delete(m.jobs, runtimeKind)
	}
	m.mu.Unlock()
	return m.status(runtimeKind)
}

func (m *Manager) install(runtimeKind string) (wire.RuntimeSetupStatus, error) {
	discovered := m.currentDiscoveredStatus(runtimeKind)
	if discovered == "ready" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
	}
	if discovered == "authentication_required" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installed"}, nil
	}

	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current, nil
	}
	if job := m.jobs[runtimeKind]; job != nil {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
	}
	m.gen++
	gen := m.gen
	installCtx, cancel := context.WithTimeout(context.Background(), installTimeout)
	job := &runtimeJob{
		status: wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "installing"},
		cancel: cancel,
		gen:    gen,
	}
	m.jobs[runtimeKind] = job
	initial := cloneStatus(job.status)
	m.mu.Unlock()

	env := m.environment()
	go func() {
		defer cancel()
		runner := m.opts.InstallRunner
		if runner == nil {
			runner = runOfficialInstaller
		}
		err := runner(installCtx, runtimeKind, env)
		if err != nil {
			if installCtx.Err() == context.Canceled {
				return
			}
			slog.Warn("runtime_setup.install_failed", "runtime", runtimeKind, "error", redact.Text(err.Error()))
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      "RUNTIME_INSTALL_FAILED",
					Message:   "Installation failed: " + truncateMessage(redact.Text(err.Error()), 240),
					Retryable: true,
				},
			})
			return
		}
		if m.opts.RefreshDiagnostics != nil {
			refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
		}
		nextPhase := "installed"
		if m.currentDiscoveredStatus(runtimeKind) == "ready" {
			nextPhase = "ready"
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   nextPhase,
		})
	}()

	return initial, nil
}

func (m *Manager) login(ctx context.Context, runtimeKind string) (wire.RuntimeSetupStatus, error) {
	if m.currentDiscoveredStatus(runtimeKind) == "ready" {
		return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
	}
	if status := m.currentDiscoveredStatus(runtimeKind); (status == "error" || status == "unknown") && m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(ctx, 20*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
		if m.currentDiscoveredStatus(runtimeKind) == "ready" {
			return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
		}
	}
	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "awaiting_oauth" && job.status.AuthURL != "" {
		current := cloneStatus(job.status)
		m.mu.Unlock()
		return current, nil
	}
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		m.mu.Unlock()
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Wait for installation to finish before signing in",
			Retryable: true,
		}
	}
	if job := m.jobs[runtimeKind]; job != nil {
		if job.cancel != nil {
			job.cancel()
		}
		if job.stop != nil {
			job.stop()
		}
		delete(m.jobs, runtimeKind)
	}
	m.mu.Unlock()

	env := m.environment()
	executable, err := m.resolveExecutable(runtimeKind, env)
	if err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_NOT_INSTALLED",
			Message:   "Install the runtime before signing in",
			Retryable: false,
		}
	}

	loginCtx, cancel := context.WithTimeout(context.Background(), oauthWaitTimeout)
	startCtx, startCancel := context.WithTimeout(ctx, oauthStartBudget)
	defer startCancel()

	starter := m.opts.LoginStarter
	if starter == nil {
		starter = startOAuthFlow
	}
	authURL, userCode, waitFn, stopFn, err := starter(loginCtx, runtimeKind, executable, env)
	if err != nil {
		cancel()
		if stopFn != nil {
			stopFn()
		}
		if startCtx.Err() != nil {
			return wire.RuntimeSetupStatus{}, &SetupError{
				Code:      "RUNTIME_LOGIN_TIMEOUT",
				Message:   "Timed out waiting for the OAuth authorization link",
				Retryable: true,
			}
		}
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not start web OAuth sign-in: " + truncateMessage(redact.Text(err.Error()), 240),
			Retryable: true,
		}
	}
	if !validAuthURL(runtimeKind, authURL) {
		cancel()
		if stopFn != nil {
			stopFn()
		}
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Received an unexpected OAuth authorization URL",
			Retryable: true,
		}
	}

	m.mu.Lock()
	m.gen++
	gen := m.gen
	status := wire.RuntimeSetupStatus{
		Runtime:  runtimeKind,
		Phase:    "awaiting_oauth",
		AuthURL:  authURL,
		UserCode: userCode,
	}
	m.jobs[runtimeKind] = &runtimeJob{
		status: status,
		cancel: cancel,
		stop:   stopFn,
		gen:    gen,
	}
	m.mu.Unlock()

	go func() {
		defer cancel()
		defer func() {
			if stopFn != nil {
				stopFn()
			}
		}()
		waitErr := waitFn()
		if waitErr != nil {
			if loginCtx.Err() == context.Canceled {
				return
			}
			slog.Warn("runtime_setup.login_failed", "runtime", runtimeKind, "error", redact.Text(waitErr.Error()))
			m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
				Runtime: runtimeKind,
				Phase:   "failed",
				Error: &wire.AgentRunnerError{
					Code:      "RUNTIME_LOGIN_FAILED",
					Message:   "Web OAuth sign-in did not complete: " + truncateMessage(redact.Text(waitErr.Error()), 240),
					Retryable: true,
				},
			})
			return
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "completing",
		})
		if m.opts.RefreshDiagnostics != nil {
			refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
			m.opts.RefreshDiagnostics(refreshCtx)
			refreshCancel()
		}
		if m.opts.CurrentStatus != nil {
			if discovered := m.currentDiscoveredStatus(runtimeKind); discovered == "error" || discovered == "incompatible" {
				m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
					Runtime: runtimeKind,
					Phase:   "failed",
					Error: &wire.AgentRunnerError{
						Code:      "RUNTIME_DIAGNOSTIC_FAILED",
						Message:   "Sign-in completed, but the runtime check did not succeed yet. Try again.",
						Retryable: true,
					},
				})
				return
			}
		}
		m.updateJob(runtimeKind, gen, wire.RuntimeSetupStatus{
			Runtime: runtimeKind,
			Phase:   "ready",
		})
	}()

	return cloneStatus(status), nil
}

func (m *Manager) updateJob(runtimeKind string, gen uint64, status wire.RuntimeSetupStatus) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if job := m.jobs[runtimeKind]; job != nil && job.gen == gen {
		job.status = status
	}
}

func (m *Manager) environment() map[string]string {
	env := map[string]string{}
	if m.opts.ResolveEnvironment != nil {
		for key, value := range m.opts.ResolveEnvironment() {
			env[key] = value
		}
	} else {
		for _, entry := range os.Environ() {
			if key, value, ok := strings.Cut(entry, "="); ok {
				env[key] = value
			}
		}
	}
	if env["HOME"] == "" {
		if home, err := os.UserHomeDir(); err == nil {
			env["HOME"] = home
		}
	}
	return env
}

func envLookupCaseInsensitive(env map[string]string, target string) string {
	if value := env[target]; value != "" {
		return value
	}
	for key, value := range env {
		if strings.EqualFold(key, target) && value != "" {
			return value
		}
	}
	return ""
}

func resolveHomeDir(env map[string]string) string {
	if home := strings.TrimSpace(envLookupCaseInsensitive(env, "HOME")); home != "" {
		return home
	}
	if home := strings.TrimSpace(envLookupCaseInsensitive(env, "USERPROFILE")); home != "" {
		return home
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return strings.TrimSpace(home)
	}
	if current, err := user.Current(); err == nil && strings.TrimSpace(current.HomeDir) != "" {
		return strings.TrimSpace(current.HomeDir)
	}
	return ""
}

func (m *Manager) resolveExecutable(runtimeKind string, env map[string]string) (string, error) {
	var configured map[string]string
	if m.opts.ResolveConfiguredPaths != nil {
		configured = m.opts.ResolveConfiguredPaths()
	}
	return provider.ResolveExecutable(context.Background(), runtimeKind, provider.DiscoveryOptions{
		ConfiguredPaths: configured,
		Environment:     env,
	})
}

// Install runs the official installer for runtimeKind using the same
// cross-platform installer logic as Settings -> Computers -> Harness -> Add.
func Install(ctx context.Context, runtimeKind string, env map[string]string) error {
	if !isSupportedRuntime(runtimeKind) {
		return &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "One-click setup is not supported for this runtime",
			Retryable: false,
		}
	}
	normalized := make(map[string]string, len(env)+2)
	for key, value := range env {
		normalized[key] = value
	}
	if home := resolveHomeDir(normalized); home != "" {
		if envLookupCaseInsensitive(normalized, "HOME") == "" {
			normalized["HOME"] = home
		}
		if runtime.GOOS == "windows" && envLookupCaseInsensitive(normalized, "USERPROFILE") == "" {
			normalized["USERPROFILE"] = home
		}
	}
	installCtx, cancel := context.WithTimeout(ctx, installTimeout)
	defer cancel()
	return runOfficialInstaller(installCtx, runtimeKind, normalized)
}

func runOfficialInstaller(ctx context.Context, runtimeKind string, env map[string]string) error {
	var cmd *exec.Cmd
	switch runtimeKind {
	case "codex", "pi":
		pkg := "@openai/codex"
		if runtimeKind == "pi" {
			pkg = "@earendil-works/pi-coding-agent"
		}
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(ctx, "cmd.exe", "/C", "npm install -g "+pkg)
		} else {
			cmd = exec.CommandContext(ctx, "bash", "-c", "npm install -g "+pkg)
		}
	default:
		switch runtime.GOOS {
		case "windows":
			scriptURL := officialInstallURL(runtimeKind, true)
			psCommand := fmt.Sprintf("$ErrorActionPreference = 'Stop'; $Global:LASTEXITCODE = 0; irm %s | iex; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", scriptURL)
			cmd = exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCommand)
		default:
			scriptURL := officialInstallURL(runtimeKind, false)
			cmd = exec.CommandContext(ctx, "bash", "-c", fmt.Sprintf("curl -fsSL %s | bash", scriptURL))
		}
	}
	cmd.Env = envList(env)
	if home := resolveHomeDir(env); home != "" {
		cmd.Dir = home
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := process.Run(ctx, cmd, 2*time.Second); err != nil {
		tail := strings.TrimSpace(stderr.String())
		if tail != "" {
			lines := strings.Split(tail, "\n")
			return errors.New(strings.TrimSpace(lines[len(lines)-1]))
		}
		return err
	}
	return nil
}

func officialInstallURL(runtimeKind string, windows bool) string {
	switch runtimeKind {
	case "claude":
		if windows {
			return "https://claude.ai/install.ps1"
		}
		return "https://claude.ai/install.sh"
	case "antigravity":
		if windows {
			return "https://antigravity.google/cli/install.ps1"
		}
		return "https://antigravity.google/cli/install.sh"
	case "kimicode":
		if windows {
			return "https://code.kimi.com/kimi-code/install.ps1"
		}
		return "https://code.kimi.com/kimi-code/install.sh"
	default:
		if windows {
			return "https://mimo.xiaomi.com/install.ps1"
		}
		return "https://mimo.xiaomi.com/install"
	}
}

func startOAuthFlow(ctx context.Context, runtimeKind, executable string, env map[string]string) (string, string, func() error, func(), error) {
	switch runtimeKind {
	case "claude":
		return startClaudeOAuth(ctx, executable, env)
	case "codex":
		return startCodexOAuth(ctx, executable, env)
	case "pi":
		return startPiOAuth(ctx, executable, env)
	case "antigravity":
		return startAntigravityOAuth(ctx, executable, env)
	case "kimicode":
		return startKimiOAuth(ctx, executable, env)
	default:
		return startMiMoOAuth(ctx, executable, env)
	}
}

var (
	kimiURLPattern  = regexp.MustCompile(`https://[^\s"'<>]+`)
	kimiCodePattern = regexp.MustCompile(`\b[A-Z0-9]{4}-[A-Z0-9]{4}\b`)
	loopbackPattern = regexp.MustCompile(`http://127\.0\.0\.1:\d+`)
)

func startKimiOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	runEnv := make(map[string]string, len(env)+1)
	for key, value := range env {
		runEnv[key] = value
	}
	if runtime.GOOS != "windows" {
		runEnv["BROWSER"] = "/usr/bin/true"
	}
	cmd := exec.CommandContext(ctx, executable, "login")
	cmd.Env = envList(runEnv)
	if home := resolveHomeDir(runEnv); home != "" {
		cmd.Dir = home
	}
	pipeRead, pipeWrite, err := os.Pipe()
	if err != nil {
		return "", "", nil, nil, err
	}
	cmd.Stdout = pipeWrite
	cmd.Stderr = pipeWrite
	if err := process.Start(cmd); err != nil {
		_ = pipeRead.Close()
		_ = pipeWrite.Close()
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
	}

	type parsedOAuth struct {
		authURL  string
		userCode string
	}
	foundCh := make(chan parsedOAuth, 1)
	go func() {
		scanner := bufio.NewScanner(pipeRead)
		var authURL, userCode string
		for scanner.Scan() {
			line := scanner.Text()
			if authURL == "" {
				if match := kimiURLPattern.FindString(line); match != "" && validAuthURL("kimicode", match) {
					authURL = strings.TrimRight(match, ".,;:)")
					if parsed, parseErr := url.Parse(authURL); parseErr == nil {
						if code := parsed.Query().Get("user_code"); code != "" {
							userCode = code
						}
					}
				}
			}
			if userCode == "" {
				if match := kimiCodePattern.FindString(line); match != "" {
					userCode = match
				}
			}
			if authURL != "" {
				select {
				case foundCh <- parsedOAuth{authURL: authURL, userCode: userCode}:
				default:
				}
			}
		}
	}()

	startTimer := time.NewTimer(oauthStartBudget)
	defer startTimer.Stop()
	select {
	case found := <-foundCh:
		wait := func() error {
			select {
			case err := <-doneCh:
				return err
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return found.authURL, found.userCode, wait, stop, nil
	case err := <-doneCh:
		stop()
		if err == nil {
			return "", "", nil, nil, errors.New("Kimi login exited before producing an authorization URL")
		}
		return "", "", nil, nil, err
	case <-startTimer.C:
		stop()
		return "", "", nil, nil, errors.New("Kimi login did not produce an authorization URL in time")
	case <-ctx.Done():
		stop()
		return "", "", nil, nil, ctx.Err()
	}
}

func startMiMoOAuth(ctx context.Context, executable string, env map[string]string) (string, string, func() error, func(), error) {
	secretBytes := make([]byte, 24)
	if _, err := rand.Read(secretBytes); err != nil {
		return "", "", nil, nil, err
	}
	password := hex.EncodeToString(secretBytes)
	runEnv := make(map[string]string, len(env)+2)
	for key, value := range env {
		runEnv[key] = value
	}
	runEnv["MIMOCODE_SERVER_PASSWORD"] = password
	runEnv["MIMOCODE_DISABLE_CLAUDE_CODE"] = "1"

	cmd := exec.CommandContext(ctx, executable, "serve", "--pure", "--port", "0", "--hostname", "127.0.0.1")
	cmd.Env = envList(runEnv)
	if home := resolveHomeDir(runEnv); home != "" {
		cmd.Dir = home
	}
	pipeRead, pipeWrite, err := os.Pipe()
	if err != nil {
		return "", "", nil, nil, err
	}
	cmd.Stdout = pipeWrite
	cmd.Stderr = pipeWrite
	if err := process.Start(cmd); err != nil {
		_ = pipeRead.Close()
		_ = pipeWrite.Close()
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
	}

	serverURLCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(pipeRead)
		for scanner.Scan() {
			if match := loopbackPattern.FindString(scanner.Text()); match != "" {
				select {
				case serverURLCh <- match:
				default:
				}
			}
		}
	}()

	readyTimer := time.NewTimer(serveReadyBudget)
	defer readyTimer.Stop()
	var serverURL string
	select {
	case serverURL = <-serverURLCh:
	case err := <-doneCh:
		stop()
		if err == nil {
			err = errors.New("MiMo server exited before listening")
		}
		return "", "", nil, nil, err
	case <-readyTimer.C:
		stop()
		return "", "", nil, nil, errors.New("MiMo server did not start in time")
	case <-ctx.Done():
		stop()
		return "", "", nil, nil, ctx.Err()
	}

	authHeader := "Basic " + base64.StdEncoding.EncodeToString([]byte("mimocode:"+password))
	authorizeCtx, authorizeCancel := context.WithTimeout(ctx, oauthStartBudget)
	defer authorizeCancel()
	authorizeReq, err := http.NewRequestWithContext(authorizeCtx, http.MethodPost, serverURL+"/provider/xiaomi/oauth/authorize", strings.NewReader(`{"method":0}`))
	if err != nil {
		stop()
		return "", "", nil, nil, err
	}
	authorizeReq.Header.Set("Authorization", authHeader)
	authorizeReq.Header.Set("Content-Type", "application/json")
	client := &http.Client{}
	authorizeResp, err := client.Do(authorizeReq)
	if err != nil {
		stop()
		return "", "", nil, nil, err
	}
	authorizeBody, readErr := io.ReadAll(io.LimitReader(authorizeResp.Body, 64*1024))
	_ = authorizeResp.Body.Close()
	if readErr != nil || authorizeResp.StatusCode < 200 || authorizeResp.StatusCode >= 300 {
		stop()
		return "", "", nil, nil, fmt.Errorf("MiMo OAuth authorize failed (HTTP %d)", authorizeResp.StatusCode)
	}
	var payload struct {
		URL string `json:"url"`
	}
	if json.Unmarshal(authorizeBody, &payload) != nil || strings.TrimSpace(payload.URL) == "" {
		stop()
		return "", "", nil, nil, errors.New("MiMo OAuth authorize returned no URL")
	}

	wait := func() error {
		callbackReq, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, serverURL+"/provider/xiaomi/oauth/callback", strings.NewReader(`{"method":0}`))
		if reqErr != nil {
			return reqErr
		}
		callbackReq.Header.Set("Authorization", authHeader)
		callbackReq.Header.Set("Content-Type", "application/json")
		resp, doErr := client.Do(callbackReq)
		if doErr != nil {
			return doErr
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("MiMo OAuth callback returned HTTP %d", resp.StatusCode)
		}
		return nil
	}
	return strings.TrimSpace(payload.URL), "", wait, stop, nil
}

func validAuthURL(runtimeKind, raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	switch runtimeKind {
	case "claude":
		return host == "claude.ai" || strings.HasSuffix(host, ".claude.ai") ||
			host == "claude.com" || strings.HasSuffix(host, ".claude.com") ||
			host == "anthropic.com" || strings.HasSuffix(host, ".anthropic.com")
	case "codex":
		return host == "openai.com" || strings.HasSuffix(host, ".openai.com") ||
			host == "chatgpt.com" || strings.HasSuffix(host, ".chatgpt.com")
	case "pi":
		return host == "openai.com" || strings.HasSuffix(host, ".openai.com") ||
			host == "chatgpt.com" || strings.HasSuffix(host, ".chatgpt.com") ||
			host == "claude.ai" || strings.HasSuffix(host, ".claude.ai") ||
			host == "claude.com" || strings.HasSuffix(host, ".claude.com") ||
			host == "anthropic.com" || strings.HasSuffix(host, ".anthropic.com") ||
			host == "github.com" || strings.HasSuffix(host, ".github.com")
	case "antigravity":
		return host == "accounts.google.com" || host == "google.com" || strings.HasSuffix(host, ".google.com") ||
			host == "antigravity.google" || strings.HasSuffix(host, ".antigravity.google")
	case "kimicode":
		return host == "kimi.com" || strings.HasSuffix(host, ".kimi.com") || host == "kimi.ai" || strings.HasSuffix(host, ".kimi.ai")
	case "mimocode":
		return host == "xiaomimimo.com" || strings.HasSuffix(host, ".xiaomimimo.com") || host == "xiaomi.com" || strings.HasSuffix(host, ".xiaomi.com") || host == "mi.com" || strings.HasSuffix(host, ".mi.com")
	default:
		return false
	}
}

func cloneStatus(status wire.RuntimeSetupStatus) wire.RuntimeSetupStatus {
	if status.Error != nil {
		copied := *status.Error
		status.Error = &copied
	}
	return status
}

func envList(env map[string]string) []string {
	entries := make([]string, 0, len(env))
	for key, value := range env {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}

func truncateMessage(text string, limit int) string {
	runes := []rune(strings.TrimSpace(text))
	if len(runes) <= limit {
		return string(runes)
	}
	return string(runes[:limit])
}
