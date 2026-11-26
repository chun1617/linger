package provider

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type RuntimeDiagnostic struct {
	Type              string         `json:"type"`
	Status            string         `json:"status"`
	Protocol          string         `json:"protocol"`
	CheckedAt         time.Time      `json:"checked_at"`
	Version           string         `json:"version,omitempty"`
	Models            []RuntimeModel `json:"models"`
	ModelCatalogError string         `json:"model_catalog_error,omitempty"`
	// Preferred marks the Runtime the person chose at installation.
	Preferred      bool             `json:"preferred,omitempty"`
	Error          *DiagnosticError `json:"error,omitempty"`
	ExecutablePath string           `json:"-"`
	EntryPath      string           `json:"-"`
	ExecutionPath  string           `json:"-"`
	// Internal provenance: only an authentication probe failure may be
	// retried without rerunning version and protocol discovery.
	authProbeFailed bool
	// searchPath is the PATH this observation searched and executable the
	// file it probed, so the monitor can notice an install or upgrade
	// without a full discovery (changedInstallations).
	searchPath string
	executable os.FileInfo
}

type RuntimeModel struct {
	ID                     string   `json:"id"`
	Label                  string   `json:"label"`
	AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
	DefaultReasoningEffort string   `json:"default_reasoning_effort,omitempty"`
	// ContextWindow is the model's context length in tokens, as
	// newGetModelLink resolves it; zero when unknown.
	ContextWindow int `json:"context_window,omitempty"`
	// Link is how the Runtime reaches the model, linkAPI or linkSubscription.
	Link string `json:"link,omitempty"`
	// IsDefault marks the model the Runtime runs when none is selected.
	IsDefault bool `json:"is_default,omitempty"`
	// resolved is the concrete model an alias runs, which a gateway lists.
	resolved string
}

// OnAPILink reports whether the Runtime reaches the model through an API
// gateway and key in its own configuration rather than a vendor subscription.
func (m RuntimeModel) OnAPILink() bool { return m.Link == linkAPI }

type DiagnosticError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type DiscoveryResult struct {
	Diagnostics   []RuntimeDiagnostic
	Installations map[string]RuntimeDiagnostic
}

type DiscoveryOptions struct {
	RuntimeHomeRoot string
	// TempBase holds per-probe temporary directories inside the Daemon's private state directory; empty falls back to the OS temporary directory.
	TempBase        string
	ConfiguredPaths map[string]string
	// ManagedPaths holds installer- or harness-managed Runtime executables
	// checked after user PATH and macOS app bundles, and before BundledPaths.
	ManagedPaths map[string]string
	BundledPaths map[string]string
	Environment  map[string]string
	Timeout      time.Duration
	// Runtimes limits discovery to these types; empty diagnoses every Runtime.
	Runtimes []string
	// PreferredRuntime is the type whose diagnostic is marked Preferred.
	PreferredRuntime string
	// SkipModelCatalog skips model catalog listing after protocol and
	// authentication verification (used by stateless setup/auth probes).
	SkipModelCatalog bool
}

type runtimeDefinition struct {
	Type, Command, Protocol string
}

var runtimeDefinitions = []runtimeDefinition{
	{"codex", "codex", "app-server"},
	{"claude", "claude", "stream-json"},
	{"pi", "pi", "rpc"},
	{"antigravity", "agy", "acp"},
}

// AllRuntimeTypes returns every supported Runtime type in canonical discovery order.
func AllRuntimeTypes() []string {
	types := make([]string, len(runtimeDefinitions))
	for i, definition := range runtimeDefinitions {
		types[i] = definition.Type
	}
	return types
}

// MergeRuntimeDiagnostics combines base diagnostics with additions, replacing
// matching types and ordering known Runtimes in canonical discovery order.
func MergeRuntimeDiagnostics(base, additions []RuntimeDiagnostic) DiscoveryResult {
	byType := make(map[string]RuntimeDiagnostic, len(base)+len(additions))
	for _, diagnostic := range base {
		byType[diagnostic.Type] = diagnostic
	}
	for _, diagnostic := range additions {
		byType[diagnostic.Type] = diagnostic
	}
	merged := make([]RuntimeDiagnostic, 0, len(byType))
	for _, definition := range runtimeDefinitions {
		if diagnostic, ok := byType[definition.Type]; ok {
			merged = append(merged, diagnostic)
			delete(byType, definition.Type)
		}
	}
	if len(byType) > 0 {
		for _, source := range [][]RuntimeDiagnostic{base, additions} {
			for _, diagnostic := range source {
				if value, ok := byType[diagnostic.Type]; ok {
					merged = append(merged, value)
					delete(byType, diagnostic.Type)
				}
			}
		}
	}
	return DiscoveryResult{
		Diagnostics:   merged,
		Installations: InstallationsFromDiagnostics(merged),
	}
}

// ValidateRuntimeSelection accepts an omitted scope or a nonempty unique supported subset.
func ValidateRuntimeSelection(types []string) error {
	if types == nil {
		return nil
	}
	if len(types) == 0 {
		return errors.New("Runtime selection must not be empty")
	}
	seen := make(map[string]bool, len(types))
	for _, kind := range types {
		supported := false
		for _, definition := range runtimeDefinitions {
			supported = supported || definition.Type == kind
		}
		if !supported || seen[kind] {
			return errors.New("Runtime selection must contain unique supported types")
		}
		seen[kind] = true
	}
	return nil
}

// discoveryStageBudget is each discovery stage's default budget; tests lower it
// while no discovery runs.
var discoveryStageBudget = defaultDiscoveryStageBudget(runtime.GOOS)

func defaultDiscoveryStageBudget(goos string) time.Duration {
	if goos == "windows" || goos == "linux" {
		return 30 * time.Second
	}
	return 15 * time.Second
}

func Discover(ctx context.Context, options DiscoveryOptions) (DiscoveryResult, error) {
	options.Environment = terminalEnvironment(ctx, platformEnvironment(options.Environment))
	return discoverResolved(ctx, options), nil
}

func discoverResolved(ctx context.Context, options DiscoveryOptions) DiscoveryResult {
	budget := options.Timeout
	if budget <= 0 {
		budget = discoveryStageBudget
	}
	definitions := runtimeDefinitions
	if len(options.Runtimes) > 0 {
		definitions = slices.DeleteFunc(slices.Clone(runtimeDefinitions), func(definition runtimeDefinition) bool {
			return !slices.Contains(options.Runtimes, definition.Type)
		})
	}
	observations := make([]RuntimeDiagnostic, len(definitions))
	var workers sync.WaitGroup
	for index, definition := range definitions {
		workers.Go(func() {
			observations[index] = diagnose(ctx, definition.Type, definition.Command, definition.Protocol, options, budget)
			observations[index].Preferred = definition.Type == options.PreferredRuntime
		})
	}
	workers.Wait()
	return DiscoveryResult{Diagnostics: observations, Installations: InstallationsFromDiagnostics(observations)}
}

func diagnose(ctx context.Context, kind, executable, protocol string, options DiscoveryOptions, budget time.Duration) RuntimeDiagnostic {
	observation := RuntimeDiagnostic{Type: kind, Protocol: protocol, CheckedAt: time.Now().UTC(), Models: []RuntimeModel{}}
	reject := func(status, code, message string) RuntimeDiagnostic {
		observation.Status = status
		observation.Error = &DiagnosticError{Code: code, Message: message}
		return observation
	}
	observation.searchPath = options.Environment["PATH"]
	entry, err := resolveExecutableEntry(ctx, kind, executable, options)
	if err != nil {
		return reject("not_installed", "RUNTIME_NOT_INSTALLED", "Runtime executable not found")
	}
	canonical, err := canonicalExecutable(entry)
	if err != nil {
		return reject("not_installed", "RUNTIME_NOT_INSTALLED", "Runtime executable not found")
	}
	observation.EntryPath, observation.ExecutablePath = entry, canonical
	observation.executable, _ = os.Stat(canonical)
	observation.ExecutionPath = options.Environment["PATH"]
	versionEnv := options.Environment
	if kind == "claude" {
		versionEnv = native.ClaudeEnvironment(options.Environment)
	}
	command := native.NewInvocation(canonical, nil).WithEnvironment(versionEnv)
	version, err := discoverRuntimeVersion(ctx, command, budget)
	if err != nil {
		return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version probe failed")
	}
	observation.Version = version
	if err := native.RequireVersion(kind, version); err != nil {
		var old *native.VersionTooOldError
		if errors.As(err, &old) {
			return reject("incompatible", "RUNTIME_INCOMPATIBLE", err.Error())
		}
		return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version could not be verified")
	}
	// A cold --version process may exhaust its attempt under startup load.
	// Protocol/authentication still receive their own bounded phase afterward.
	probe, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	environment := options.Environment
	if kind == "codex" {
		// Discovery lists models, so its home reuses a Context's catalog
		// instead of fetching it on every refresh.
		prepared, release, err := localworkspace.CodexProbeEnvironment(probe, environment, version, codexProbeModelsCache(options.RuntimeHomeRoot))
		if err != nil {
			return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Codex diagnostic home could not be prepared")
		}
		defer release()
		environment = prepared
	}
	outcome := probeRuntime(probe, kind, canonical, environment, budget, probeOptions{runtimeHomeRoot: options.RuntimeHomeRoot, tempBase: options.TempBase})
	observation.Status = outcome.Status
	observation.authProbeFailed = outcome.protocolVerified && outcome.Status == "error" && outcome.Code == "RUNTIME_DIAGNOSTIC_FAILED"
	if outcome.Status != "ready" {
		observation.Error = &DiagnosticError{Code: outcome.Code, Message: outcome.Message}
	}
	// Catalogs use live protocol exchanges. Preserve a failed protocol/auth
	// probe instead of replacing it with a second failure from model discovery.
	// Logged-out Claude must not receive an initialize request.
	catalogAllowed := !options.SkipModelCatalog && (outcome.Status == "ready" || ((kind == "codex" || kind == "pi") && outcome.Status == "authentication_required"))
	if catalogAllowed {
		catalogCtx, stop := context.WithTimeout(ctx, budget)
		observation.Models, observation.ModelCatalogError = probedRuntimeModels(catalogCtx, kind, canonical, environment, outcome, options.TempBase)
		if observation.ModelCatalogError == "" {
			getModelLink := newGetModelLink(catalogCtx, kind, environment)
			for i := range observation.Models {
				link := getModelLink(observation.Models[i])
				observation.Models[i].Link, observation.Models[i].ContextWindow = link.link, link.window
			}
		}
		stop()
		if observation.ModelCatalogError != "" {
			observation.Models = []RuntimeModel{}
			observation.authProbeFailed = false
			return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", observation.ModelCatalogError)
		}
	}

	return observation
}

// discoverRuntimeVersion retries a timed-out cold start once, after ProbeVersion
// has reaped its owned process tree. Each attempt has a fresh budget; the caller
// context bounds the entire discovery. Execution and cleanup errors are final.
func discoverRuntimeVersion(ctx context.Context, command native.Invocation, budget time.Duration) (string, error) {
	for attempt := 0; ; attempt++ {
		probe, cancel := context.WithTimeout(ctx, budget)
		version, err := native.ProbeVersion(probe, command)
		cancel()
		if err == nil || attempt == 1 || ctx.Err() != nil || !versionProbeTimedOut(err) {
			return version, err
		}
	}
}

func versionProbeTimedOut(err error) bool {
	// Do not retry a timeout joined with a process-tree cleanup failure.
	// Unwrap follows ordinary error wrappers but stops at joined errors.
	for err != nil {
		if err == context.DeadlineExceeded { //nolint:errorlint // joined cleanup errors must not classify as a retryable timeout
			return true
		}
		err = errors.Unwrap(err)
	}
	return false
}

// probedRuntimeModels uses the catalog the probe already read, or discovers
// it.
func probedRuntimeModels(ctx context.Context, kind, executable string, environment map[string]string, outcome runtimeProbeOutcome, tempBase string) ([]RuntimeModel, string) {
	if outcome.catalog != nil {
		return catalogModels(*outcome.catalog, nil)
	}
	return discoverRuntimeModels(ctx, kind, executable, environment, tempBase)
}

func discoverRuntimeModels(ctx context.Context, kind, executable string, environment map[string]string, tempBase string) ([]RuntimeModel, string) {
	inv := native.NewInvocation(executable, nil).WithEnvironment(environment)
	if kind == "antigravity" {
		root, release, err := allocateAntigravityProbeRoot(tempBase)
		if err != nil {
			slog.Warn("runner.runtime_models.prepare_failed", "runtime_type", kind, "error", redact.Text(err.Error()))
			return []RuntimeModel{}, "Antigravity diagnostic environment could not be prepared"
		}
		defer release()
		catalog, err := native.DiscoverAntigravityModels(ctx, inv, root)
		if errors.Is(err, native.ErrAntigravityProbePrepare) {
			slog.Warn("runner.runtime_models.prepare_failed", "runtime_type", kind, "error", redact.Text(err.Error()))
			return []RuntimeModel{}, "Antigravity diagnostic environment could not be prepared"
		}
		return catalogModels(catalog, err)
	}
	return catalogModels(native.DiscoverModels(ctx, kind, inv))
}

func catalogModels(catalog native.ModelList, err error) ([]RuntimeModel, string) {
	if err == nil {
		models := normalizeRuntimeModels(catalog.Models)
		if len(models) > 0 || len(catalog.Models) == 0 {
			return models, ""
		}
		err = errors.New("Runtime model catalog has no usable entries")
	}
	return []RuntimeModel{}, boundedModelCatalogError(err)
}

func normalizeRuntimeModels(catalog []native.ModelOption) []RuntimeModel {
	// Retain default entries before applying the 100-model wire limit so a
	// configured gateway or local default near the end of a large catalog is
	// not dropped before overlay shaping runs.
	ordered := make([]native.ModelOption, 0, len(catalog))
	for _, entry := range catalog {
		if entry.Default {
			ordered = append(ordered, entry)
		}
	}
	for _, entry := range catalog {
		if !entry.Default {
			ordered = append(ordered, entry)
		}
	}
	result := make([]RuntimeModel, 0, min(MaxRuntimeModels, len(ordered)))
	seen := make(map[string]bool)
	for _, entry := range ordered {
		id := strings.TrimSpace(entry.ID)
		if id == "" || len([]rune(id)) > MaxRuntimeModelTextRunes || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(entry.Label)
		if label == "" {
			label = id
		}
		model := RuntimeModel{ID: id, Label: ClipRuntimeModelLabel(label), AllowedReasoningEffort: []string{}, IsDefault: entry.Default, resolved: strings.TrimSpace(entry.Resolved)}
		if entry.ContextWindow > 0 && entry.ContextWindow <= maxModelContextWindow {
			model.ContextWindow = entry.ContextWindow
		}
		if entry.Effort != nil {
			for _, effort := range entry.Effort.Options {
				if ValidRuntimeReasoningEffort(effort.Value) && !slices.Contains(model.AllowedReasoningEffort, effort.Value) {
					model.AllowedReasoningEffort = append(model.AllowedReasoningEffort, effort.Value)
					if len(model.AllowedReasoningEffort) == MaxRuntimeModelReasoningEfforts {
						break
					}
				}
			}
			if slices.Contains(model.AllowedReasoningEffort, entry.Effort.Default) {
				model.DefaultReasoningEffort = entry.Effort.Default
			}
		}
		result = append(result, model)
		if len(result) == MaxRuntimeModels {
			break
		}
	}
	return result
}

// Bounds of a Runtime's model catalog: how many models it lists, how many
// reasoning efforts a model lists, and how many runes a model ID or label may have.
const (
	MaxRuntimeModels                = 100
	MaxRuntimeModelReasoningEfforts = 32
	MaxRuntimeModelTextRunes        = 160
)

// MaxRuntimeModelContextWindow is the largest context window a catalog
// reports, as the Runner Gateway schema bounds it.
const MaxRuntimeModelContextWindow = maxModelContextWindow

// ValidRuntimeModel reports whether model has the shape normalizeRuntimeModels
// gives every catalog entry, which the Runner Gateway schema accepts: an ID
// and a label within the bound, known and distinct reasoning efforts with
// the default among them, a context window within the bound, and a known
// link.
func ValidRuntimeModel(model RuntimeModel) bool {
	if strings.TrimSpace(model.ID) != model.ID || model.ID == "" || len([]rune(model.ID)) > MaxRuntimeModelTextRunes ||
		model.Label == "" || len([]rune(model.Label)) > MaxRuntimeModelTextRunes || model.AllowedReasoningEffort == nil ||
		len(model.AllowedReasoningEffort) > MaxRuntimeModelReasoningEfforts {
		return false
	}
	for index, effort := range model.AllowedReasoningEffort {
		if !ValidRuntimeReasoningEffort(effort) || slices.Contains(model.AllowedReasoningEffort[:index], effort) {
			return false
		}
	}
	if model.DefaultReasoningEffort != "" && !slices.Contains(model.AllowedReasoningEffort, model.DefaultReasoningEffort) {
		return false
	}
	if model.ContextWindow < 0 || model.ContextWindow > maxModelContextWindow {
		return false
	}
	return model.Link == "" || model.Link == linkAPI || model.Link == linkSubscription
}

// ClipRuntimeModelLabel cuts a model label to the catalog bound.
func ClipRuntimeModelLabel(label string) string {
	return truncateRunes(label, MaxRuntimeModelTextRunes)
}

// ValidRuntimeReasoningEffort reports whether value matches the wire
// reasoning-effort token grammar.
func ValidRuntimeReasoningEffort(value string) bool {
	return native.ValidEffortToken(value)
}

// LegacyRuntimeReasoningEffort reports whether value is one of the seven
// reasoning efforts accepted by Agent Services before dynamic_reasoning_efforts.
func LegacyRuntimeReasoningEffort(value string) bool {
	switch value {
	case "none", "low", "medium", "high", "xhigh", "max", "ultra":
		return true
	default:
		return false
	}
}

// FilterLegacyReasoningEfforts returns a copy of observations with any
// non-legacy reasoning efforts removed from each model's catalog, and reports
// whether anything was removed.
func FilterLegacyReasoningEfforts(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	filtered := make([]RuntimeDiagnostic, len(observations))
	for i, diagnostic := range observations {
		filtered[i] = diagnostic
		if diagnostic.Models == nil {
			continue
		}
		models := make([]RuntimeModel, len(diagnostic.Models))
		for j, model := range diagnostic.Models {
			models[j] = model
			if model.AllowedReasoningEffort != nil {
				kept := make([]string, 0, len(model.AllowedReasoningEffort))
				for _, effort := range model.AllowedReasoningEffort {
					if LegacyRuntimeReasoningEffort(effort) {
						kept = append(kept, effort)
					} else {
						changed = true
					}
				}
				models[j].AllowedReasoningEffort = kept
			}
			if model.DefaultReasoningEffort != "" && !LegacyRuntimeReasoningEffort(model.DefaultReasoningEffort) {
				models[j].DefaultReasoningEffort = ""
				changed = true
			}
		}
		filtered[i].Models = models
	}
	if !changed {
		return observations, false
	}
	return filtered, true
}
func truncateRunes(value string, limit int) string {
	characters := []rune(value)
	return string(characters[:min(len(characters), max(limit, 0))])
}
func boundedModelCatalogError(err error) string {
	if err == nil || strings.TrimSpace(err.Error()) == "" {
		return "Runtime model discovery failed"
	}
	return truncateRunes(redact.Text(strings.TrimSpace(err.Error())), 240)
}

func resolveExecutableEntry(ctx context.Context, kind, name string, options DiscoveryOptions) (string, error) {
	if selected := options.ConfiguredPaths[kind]; selected != "" {
		if options.ManagedPaths[kind] == "" && options.BundledPaths[kind] == "" {
			return selected, nil
		}
		if _, err := canonicalExecutable(selected); err == nil {
			return selected, nil
		}
	}
	path := options.Environment["PATH"]
	if path == "" {
		path = os.Getenv("PATH")
	}
	for _, candidate := range executableCandidates(name, path, options.Environment) {
		if _, err := canonicalExecutable(candidate); err == nil {
			return candidate, nil
		}
	}
	if bundle := applicationBundles[kind]; bundle != "" && runtime.GOOS == "darwin" {
		for _, parent := range []string{"/", options.Environment["HOME"]} {
			candidate := filepath.Join(parent, "Applications", bundle, "Contents", "Resources", name)
			if _, err := canonicalExecutable(candidate); err == nil {
				return candidate, nil
			}
		}
	}
	if managed := options.ManagedPaths[kind]; managed != "" {
		if _, err := canonicalExecutable(managed); err == nil {
			return managed, nil
		}
	}
	if bundled := options.BundledPaths[kind]; bundled != "" {
		if _, err := canonicalExecutable(bundled); err == nil {
			return bundled, nil
		}
	}
	return "", os.ErrNotExist
}

// macOS desktop apps ship their CLI inside the bundle, outside PATH.
var applicationBundles = map[string]string{"codex": "Codex.app", "claude": "Claude.app"}

// GatewayDiagnostics drops the Antigravity diagnostic when `agy` is not
// installed. An Agent Service released before Antigravity support rejects a
// runner.hello that names it, so a Computer without `agy` stays able to
// connect to one. The control API keeps the full list.
func GatewayDiagnostics(observations []RuntimeDiagnostic) []RuntimeDiagnostic {
	kept := slices.DeleteFunc(slices.Clone(observations), func(observation RuntimeDiagnostic) bool {
		return observation.Type == "antigravity" && observation.Status == "not_installed"
	})
	// The hello requires at least one diagnostic.
	if len(kept) == 0 {
		return observations
	}
	return kept
}

func canonicalExecutable(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", os.ErrNotExist
	}
	resolved, err := resolveFinalPath(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0111 == 0 {
		return "", os.ErrNotExist
	}
	return resolved, nil
}
func ValidateRuntimeExecutable(entry, expected string) error {
	resolved, err := canonicalExecutable(entry)
	if err != nil {
		return errors.New("Runtime executable entry is unavailable; waiting for full Runtime discovery")
	}
	if resolved != expected {
		return errors.New("Runtime executable entry changed; waiting for full Runtime discovery")
	}
	return nil
}
func environmentList(environment map[string]string) []string {
	entries := make([]string, 0, len(environment))
	for key, value := range environment {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}
func DiagnosticsJSON(observations []RuntimeDiagnostic) (json.RawMessage, error) {
	wire := slices.Clone(observations)
	for i := range wire {
		line, _, _ := strings.Cut(strings.TrimSpace(wire[i].Version), "\n")
		line, _, _ = strings.Cut(line, "\r")
		wire[i].Version = truncateRunes(redact.Text(strings.TrimSpace(line)), 120)
	}
	return json.Marshal(wire)
}

// codexProbeModelsCache is the peers a diagnostic home seeds its models cache
// from: the Context homes under runtimeHomeRoot and the source home.
func codexProbeModelsCache(runtimeHomeRoot string) *localworkspace.CodexModelsCachePeers {
	peers := &localworkspace.CodexModelsCachePeers{}
	if runtimeHomeRoot != "" {
		peers.Roots = []string{localworkspace.CodexRuntimeHomesDir(runtimeHomeRoot)}
	}
	return peers
}
