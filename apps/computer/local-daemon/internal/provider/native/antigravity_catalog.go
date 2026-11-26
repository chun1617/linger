package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const antigravityProbeSeedLimit = 4 << 20

var antigravityProbeSeedFiles = []string{
	"antigravity-oauth-token",
	"settings.json",
}

// ErrAntigravityProbePrepare marks failures preparing the isolated local
// temporary environment for an Antigravity probe before launching `agy acp`.
var ErrAntigravityProbePrepare = errors.New("prepare Antigravity probe environment")

func wrapAntigravityProbePrepareError(err error) error {
	return fmt.Errorf("%w: %w", ErrAntigravityProbePrepare, err)
}

// AntigravityProbe is what one ACP session/new tells about the signed-in
// account: whether a session opens and which models it offers.
type AntigravityProbe struct {
	AuthenticationRequired bool
	Models                 ModelList
}

// PrepareAntigravityProtocolProbe creates an empty isolated Gemini directory
// and ACP log path for `agy acp` protocol handshakes without copying any user
// credentials or settings. When root is non-empty, it allocates a unique
// subdirectory inside root and the returned release function removes only that
// subdirectory, leaving root and any caller-owned lock files intact; when root
// is empty, it allocates under the OS temporary directory.
func PrepareAntigravityProtocolProbe(root string) ([]string, func(), error) {
	args, _, release, err := prepareAntigravityProbe(root, nil, false)
	return args, release, err
}

func prepareAntigravityProbe(root string, env map[string]string, seedCredentials bool) ([]string, string, func(), error) {
	if root != "" {
		if !filepath.IsAbs(root) {
			return nil, "", nil, wrapAntigravityProbePrepareError(errors.New("Antigravity probe root must be absolute"))
		}
		if err := privatefs.EnsureDir(root); err != nil {
			return nil, "", nil, wrapAntigravityProbePrepareError(err)
		}
	}
	// Allocate a unique child directory even inside a caller-provided root so
	// concurrent callers cannot collide and cleanup never touches caller-owned
	// lock handles or sibling files in root.
	probeDir, err := os.MkdirTemp(root, "linger-antigravity-probe-")
	if err != nil {
		return nil, "", nil, wrapAntigravityProbePrepareError(err)
	}
	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() {
			_ = os.RemoveAll(probeDir)
		})
	}
	geminiDir := filepath.Join(probeDir, "gemini")
	appDataDir := filepath.Join(geminiDir, "antigravity-cli")
	workDir := filepath.Join(probeDir, "workspace")
	for _, dir := range []string{probeDir, geminiDir, appDataDir, workDir} {
		if err := privatefs.EnsureDir(dir); err != nil {
			release()
			return nil, "", nil, wrapAntigravityProbePrepareError(err)
		}
	}
	if seedCredentials {
		if home := antigravityProbeHome(env); home != "" {
			sourceDir := filepath.Join(home, ".gemini", "antigravity-cli")
			for _, name := range antigravityProbeSeedFiles {
				if err := copyAntigravityProbeFile(filepath.Join(sourceDir, name), filepath.Join(appDataDir, name)); err != nil {
					release()
					return nil, "", nil, wrapAntigravityProbePrepareError(err)
				}
			}
		}
	}
	args := []string{"--gemini-dir", geminiDir, "--log-file", filepath.Join(probeDir, "acp.log")}
	return args, workDir, release, nil
}

func antigravityProbeHome(env map[string]string) string {
	if home := env["HOME"]; home != "" {
		return home
	}
	return env["USERPROFILE"]
}

func copyAntigravityProbeFile(source, destination string) error {
	file, err := os.Open(source)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read Antigravity probe file %s: %w", filepath.Base(source), err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("Antigravity probe file %s must be a regular file", filepath.Base(source))
	}
	data, err := io.ReadAll(io.LimitReader(file, antigravityProbeSeedLimit+1))
	if err != nil {
		return err
	}
	if len(data) > antigravityProbeSeedLimit {
		return fmt.Errorf("Antigravity probe file %s exceeds 4 MiB", filepath.Base(source))
	}
	return privatefs.WriteFile(destination, data, true)
}

// ProbeAntigravity opens an empty ACP session inside a temporary isolated
// Gemini directory and removes that directory after `agy acp` exits, so
// probing never persists 0-step conversations or ACP logs under the user's
// ~/.gemini/antigravity-cli store. When root is non-empty, it creates its
// unique probe subdirectory inside root and leaves root intact for the caller;
// empty root falls back to the OS temporary directory. HOME/USERPROFILE stays
// unchanged so OS keyring auth and GEMINI_API_KEY continue working alongside
// the copied file-based OAuth token and settings.
func ProbeAntigravity(ctx context.Context, inv Invocation, root string) (AntigravityProbe, error) {
	env := invocationEnvironment(inv)
	if antigravityProbeHome(env) == "" {
		return AntigravityProbe{}, errors.New("Antigravity probe requires HOME")
	}
	probeArgs, workDir, release, err := prepareAntigravityProbe(root, env, true)
	if err != nil {
		return AntigravityProbe{}, err
	}
	defer release()
	var result AntigravityProbe
	err = withACPProcess(ctx, inv, workDir, probeArgs, nil, func(conn *acpConn) error {
		if _, err := acpInitialize(ctx, conn); err != nil {
			return err
		}
		raw, err := acpOpenSession(ctx, conn, env, func() (json.RawMessage, error) {
			return conn.call(ctx, "session/new", map[string]any{"cwd": workDir, "mcpServers": []any{}})
		})
		if acpNeedsAuth(err) {
			result.AuthenticationRequired = true
			return nil
		}
		if err != nil {
			return err
		}
		var session acpSession
		if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
			return errors.New("Antigravity session/new returned no session")
		}
		result.Models = antigravityCatalog(session)
		return nil
	})
	return result, err
}

// DiscoverAntigravityModels lists the models of the signed-in account using an
// isolated probe subdirectory inside root when non-empty (or the OS temporary
// directory when root is empty).
func DiscoverAntigravityModels(ctx context.Context, inv Invocation, root string) (ModelList, error) {
	probe, err := ProbeAntigravity(ctx, inv, root)
	if err != nil {
		return ModelList{}, err
	}
	if probe.AuthenticationRequired {
		return ModelList{}, errors.New("Antigravity sign-in is required to list models")
	}
	return probe.Models, nil
}

// antigravityCatalog turns a session's model selector into the catalog.
// Antigravity selects a model family and a thinking level separately, and
// names each family-and-level pair "<family>-<level>" in availableModels;
// the levels a family offers are the suffixes of its pairs.
func antigravityCatalog(session acpSession) ModelList {
	var families *acpConfigOption
	for i := range session.ConfigOptions {
		if session.ConfigOptions[i].Category == "model" {
			families = &session.ConfigOptions[i]
			break
		}
	}
	var catalog catalogModels
	if families == nil {
		return catalog.list()
	}
	var pairs []string
	current := ""
	if session.Models != nil {
		for _, model := range session.Models.AvailableModels {
			pairs = append(pairs, model.ModelID)
		}
		current = session.Models.CurrentModelID
	}
	for _, family := range families.Options {
		var efforts effortCatalog
		for _, level := range antigravityLevels {
			if slices.Contains(pairs, family.Value+"-"+level) {
				efforts.add(level, "")
			}
		}
		defaultEffort := ""
		if family.Value == families.CurrentValue {
			defaultEffort, _ = strings.CutPrefix(current, family.Value+"-")
		}
		catalog.add(ModelOption{
			ID: family.Value, Label: family.Name, Provider: "antigravity",
			Default: family.Value == families.CurrentValue, Effort: efforts.support(defaultEffort),
		})
	}
	return catalog.list()
}

// antigravityLevels are the product reasoning efforts Antigravity also
// names, in ascending order.
var antigravityLevels = []string{"low", "medium", "high", "xhigh", "max"}

// withACPProcess runs exchange against a fresh `agy acp` in dir, then
// reaps the process tree. ctx bounds the exchange only.
func withACPProcess(ctx context.Context, inv Invocation, dir string, extraArgs []string, handle func(acpFrame), exchange func(*acpConn) error) error {
	proc, err := startACP(inv, dir, nil, handle, extraArgs...)
	if err != nil {
		return err
	}
	exchangeErr := exchange(proc.conn)
	if !proc.stop() && exchangeErr == nil {
		exchangeErr = errors.New("Antigravity probe process did not exit")
	}
	return exchangeErr
}

// invocationEnvironment reads back the environment an Invocation carries.
func invocationEnvironment(inv Invocation) map[string]string {
	env := map[string]string{}
	entries := inv.Env
	if entries == nil {
		entries = os.Environ()
	}
	for _, entry := range entries {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env
}
