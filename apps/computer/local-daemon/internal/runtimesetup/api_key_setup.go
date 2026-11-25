package runtimesetup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultDeepSeekBaseURL = "https://api.deepseek.com"
	customBYOKProviderID   = "custom-byok"
	anthropicAPIVersion    = "2023-06-01"
	apiKeyProbeTimeout     = 15 * time.Second
	apiKeyMaxResponseBytes = 512 * 1024
	maxCustomBYOKModels    = 30
)

// APIKeyConfig carries owner-supplied API key / BYOK settings for one runtime.
// APIKey must never be logged or returned in errors.
type APIKeyConfig struct {
	Provider string
	APIKey   string
	BaseURL  string
	ModelID  string
}

type byokProtocolSpec struct {
	id         string
	piAPI      string
	authHeader bool
	anthropic  bool
}

func resolveBYOKProtocol(provider, rawBaseURL string) (byokProtocolSpec, bool) {
	normalized := strings.ToLower(strings.TrimSpace(provider))
	switch normalized {
	case "", "custom", "openai-chat", "openai-completions":
		if normalized == "" || normalized == "custom" {
			trimmed := strings.ToLower(strings.TrimRight(strings.TrimSpace(rawBaseURL), "/"))
			switch {
			case strings.HasSuffix(trimmed, "/responses"):
				return byokProtocolSpec{id: "openai-responses", piAPI: "openai-responses", authHeader: true}, true
			case strings.HasSuffix(trimmed, "/messages"):
				return byokProtocolSpec{id: "anthropic", piAPI: "anthropic-messages", anthropic: true}, true
			}
		}
		return byokProtocolSpec{id: "openai-chat", piAPI: "openai-completions", authHeader: true}, true
	case "openai-responses":
		return byokProtocolSpec{id: "openai-responses", piAPI: "openai-responses", authHeader: true}, true
	case "anthropic", "anthropic-messages":
		return byokProtocolSpec{id: "anthropic", piAPI: "anthropic-messages", anthropic: true}, true
	default:
		return byokProtocolSpec{}, false
	}
}

// ConfigureAPIKey verifies and persists an API key (and optional BYOK
// endpoint/protocol) directly into the runtime's local credential files, then
// refreshes diagnostics so the runtime becomes ready without affecting other
// runtimes.
func (m *Manager) ConfigureAPIKey(ctx context.Context, runtimeKind string, input APIKeyConfig) (wire.RuntimeSetupStatus, error) {
	if runtimeKind != "pi" {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_UNSUPPORTED",
			Message:   "API key setup is not supported for this runtime",
			Retryable: false,
		}
	}

	m.mu.Lock()
	if job := m.jobs[runtimeKind]; job != nil && job.status.Phase == "installing" {
		m.mu.Unlock()
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_BUSY",
			Message:   "Wait for installation to finish before configuring credentials",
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

	apiKey := strings.TrimSpace(input.APIKey)
	if apiKey == "" {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Enter an API key to connect Pi",
			Retryable: true,
		}
	}

	provider := strings.ToLower(strings.TrimSpace(input.Provider))
	if provider == "deepseek" {
		return m.configureLegacyDeepSeek(ctx, runtimeKind, apiKey)
	}

	spec, ok := resolveBYOKProtocol(provider, input.BaseURL)
	if !ok {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_SETUP_INVALID",
			Message:   "Unsupported API protocol",
			Retryable: false,
		}
	}

	baseURL, err := validateAndNormalizeBYOKBaseURL(input.BaseURL, spec)
	if err != nil {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   err.Error(),
			Retryable: true,
		}
	}

	client := m.opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: apiKeyProbeTimeout}
	}
	probeCtx, probeCancel := context.WithTimeout(ctx, apiKeyProbeTimeout)
	defer probeCancel()

	effectiveBaseURL, discoveredModels, probeErr := probeBYOKModels(probeCtx, client, baseURL, apiKey, spec)
	if probeErr != nil {
		return wire.RuntimeSetupStatus{}, probeErr
	}

	agentDir, setupErr := m.ensurePiAgentDir()
	if setupErr != nil {
		return wire.RuntimeSetupStatus{}, setupErr
	}

	explicitModel := strings.TrimSpace(input.ModelID)
	if nativeProvider := nativePiProviderForEndpoint(effectiveBaseURL, spec); nativeProvider != "" && explicitModel == "" {
		if err := upsertPiAuthKey(filepath.Join(agentDir, "auth.json"), nativeProvider, apiKey); err != nil {
			slog.Warn("runtime_setup.pi_auth_write_failed", "provider", nativeProvider, "error", err)
			return wire.RuntimeSetupStatus{}, &SetupError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   "Could not save API key on this Computer",
				Retryable: true,
			}
		}
		return m.finishPiAPIKeySetup(ctx, runtimeKind)
	}

	modelIDs := mergeCustomModelIDs(explicitModel, discoveredModels)
	if len(modelIDs) == 0 {
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not discover models from this endpoint. Enter a Model ID and try again.",
			Retryable: true,
		}
	}

	if err := upsertPiCustomBYOKModels(filepath.Join(agentDir, "models.json"), effectiveBaseURL, spec, modelIDs); err != nil {
		slog.Warn("runtime_setup.pi_models_write_failed", "protocol", spec.id, "error", err)
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not save endpoint settings on this Computer",
			Retryable: true,
		}
	}
	if err := upsertPiAuthKey(filepath.Join(agentDir, "auth.json"), customBYOKProviderID, apiKey); err != nil {
		slog.Warn("runtime_setup.pi_auth_write_failed", "protocol", spec.id, "error", err)
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not save API key on this Computer",
			Retryable: true,
		}
	}

	return m.finishPiAPIKeySetup(ctx, runtimeKind)
}

// nativePiProviderForEndpoint maps official provider base URLs to Pi's built-in
// provider IDs so Pi exposes their full curated model metadata (context window,
// reasoning, tool support) when the user did not override the model list.
func nativePiProviderForEndpoint(baseURL string, spec byokProtocolSpec) string {
	parsed, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	cleanPath := strings.TrimRight(strings.ToLower(parsed.Path), "/")
	switch host {
	case "api.deepseek.com":
		if !spec.anthropic && (cleanPath == "" || cleanPath == "/v1") {
			return "deepseek"
		}
	case "api.openai.com":
		if !spec.anthropic && (cleanPath == "" || cleanPath == "/v1") {
			return "openai"
		}
	case "api.anthropic.com":
		if spec.anthropic && (cleanPath == "" || cleanPath == "/v1") {
			return "anthropic"
		}
	case "openrouter.ai":
		if !spec.anthropic && cleanPath == "/api/v1" {
			return "openrouter"
		}
	}
	return ""
}

func (m *Manager) configureLegacyDeepSeek(ctx context.Context, runtimeKind, apiKey string) (wire.RuntimeSetupStatus, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(m.opts.DeepSeekBaseURL), "/")
	if baseURL == "" {
		baseURL = defaultDeepSeekBaseURL
	}
	client := m.opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: apiKeyProbeTimeout}
	}
	probeCtx, probeCancel := context.WithTimeout(ctx, apiKeyProbeTimeout)
	defer probeCancel()

	spec := byokProtocolSpec{id: "openai-chat", piAPI: "openai-completions", authHeader: true}
	if _, _, probeErr := probeBYOKModels(probeCtx, client, baseURL, apiKey, spec); probeErr != nil {
		return wire.RuntimeSetupStatus{}, probeErr
	}
	agentDir, setupErr := m.ensurePiAgentDir()
	if setupErr != nil {
		return wire.RuntimeSetupStatus{}, setupErr
	}
	if err := upsertPiAuthKey(filepath.Join(agentDir, "auth.json"), "deepseek", apiKey); err != nil {
		slog.Warn("runtime_setup.pi_auth_write_failed", "provider", "deepseek", "error", err)
		return wire.RuntimeSetupStatus{}, &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not save DeepSeek credentials on this Computer",
			Retryable: true,
		}
	}
	return m.finishPiAPIKeySetup(ctx, runtimeKind)
}

func (m *Manager) ensurePiAgentDir() (string, *SetupError) {
	env := m.environment()
	agentDir, err := resolvePiAgentDir(env)
	if err != nil {
		return "", &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not resolve Pi configuration directory on this Computer",
			Retryable: true,
		}
	}
	if err := os.MkdirAll(agentDir, 0o700); err != nil {
		return "", &SetupError{
			Code:      "RUNTIME_LOGIN_FAILED",
			Message:   "Could not create Pi configuration directory on this Computer",
			Retryable: true,
		}
	}
	return agentDir, nil
}

func (m *Manager) finishPiAPIKeySetup(ctx context.Context, runtimeKind string) (wire.RuntimeSetupStatus, error) {
	if m.opts.RefreshDiagnostics != nil {
		refreshCtx, refreshCancel := context.WithTimeout(ctx, 30*time.Second)
		m.opts.RefreshDiagnostics(refreshCtx)
		refreshCancel()
	}
	if m.opts.CurrentStatus != nil {
		if discovered := m.currentDiscoveredStatus(runtimeKind); discovered != "" && discovered != "ready" {
			return wire.RuntimeSetupStatus{}, &SetupError{
				Code:      "RUNTIME_DIAGNOSTIC_FAILED",
				Message:   "Credentials were saved, but Pi did not become ready yet. Check your API key or model settings and try again.",
				Retryable: true,
			}
		}
	}
	return wire.RuntimeSetupStatus{Runtime: runtimeKind, Phase: "ready"}, nil
}

func validateAndNormalizeBYOKBaseURL(raw string, spec byokProtocolSpec) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", errors.New("Enter an API base URL")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", errors.New("API base URL must be a valid https:// address")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && !(scheme == "http" && isLoopbackHost(parsed.Hostname())) {
		return "", errors.New("API base URL must use https:// (or http:// for localhost)")
	}
	// Strip well-known terminal endpoint paths if the owner pasted a full request URL.
	for _, suffix := range []string{"/chat/completions", "/responses", "/messages"} {
		if hasSuffixFold(trimmed, suffix) {
			trimmed = strings.TrimRight(trimmed[:len(trimmed)-len(suffix)], "/")
			break
		}
	}
	// Anthropic's SDK appends /v1/messages to baseUrl, so strip a trailing /v1.
	if spec.anthropic && hasSuffixFold(trimmed, "/v1") {
		trimmed = strings.TrimRight(trimmed[:len(trimmed)-len("/v1")], "/")
	}
	return trimmed, nil
}

func hasSuffixFold(value, suffix string) bool {
	if len(value) < len(suffix) {
		return false
	}
	return strings.EqualFold(value[len(value)-len(suffix):], suffix)
}

func isLoopbackHost(host string) bool {
	lower := strings.ToLower(strings.TrimSpace(host))
	if lower == "localhost" {
		return true
	}
	ip := net.ParseIP(lower)
	return ip != nil && ip.IsLoopback()
}

func endpointDisplayHost(rawURL string) string {
	if parsed, err := url.Parse(rawURL); err == nil && parsed.Host != "" {
		return parsed.Host
	}
	return "The provider"
}

func probeBYOKModels(ctx context.Context, client *http.Client, baseURL, apiKey string, spec byokProtocolSpec) (string, []string, error) {
	type probeAttempt struct {
		effectiveBase string
		modelsURL     string
	}
	var attempts []probeAttempt
	if spec.anthropic {
		attempts = []probeAttempt{
			{effectiveBase: baseURL, modelsURL: baseURL + "/v1/models"},
			{effectiveBase: baseURL, modelsURL: baseURL + "/models"},
		}
	} else {
		attempts = []probeAttempt{{effectiveBase: baseURL, modelsURL: baseURL + "/models"}}
		if !hasSuffixFold(baseURL, "/v1") {
			attempts = append(attempts, probeAttempt{
				effectiveBase: baseURL + "/v1",
				modelsURL:     baseURL + "/v1/models",
			})
		}
	}

	for idx, attempt := range attempts {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, attempt.modelsURL, nil)
		if err != nil {
			return "", nil, &SetupError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   "API base URL is invalid",
				Retryable: true,
			}
		}
		if spec.anthropic {
			req.Header.Set("x-api-key", apiKey)
			req.Header.Set("anthropic-version", anthropicAPIVersion)
		} else {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
		req.Header.Set("Accept", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			return "", nil, &SetupError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   "Could not reach the API endpoint. Check the URL and network connection.",
				Retryable: true,
			}
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, apiKeyMaxResponseBytes))
		_ = resp.Body.Close()

		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			host := endpointDisplayHost(attempt.modelsURL)
			return "", nil, &SetupError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   fmt.Sprintf("%s rejected this API key (HTTP %d). Check that the provider / API base URL matches your key.", host, resp.StatusCode),
				Retryable: true,
			}
		}
		if resp.StatusCode == http.StatusNotFound && idx+1 < len(attempts) {
			continue
		}
		if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
			// Some compatible gateways disable GET /models while still
			// accepting inference requests; allow setup with explicit Model ID.
			return baseURL, nil, nil
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return "", nil, &SetupError{
				Code:      "RUNTIME_LOGIN_FAILED",
				Message:   fmt.Sprintf("Provider returned HTTP %d while checking the API key", resp.StatusCode),
				Retryable: true,
			}
		}
		if readErr != nil {
			return attempt.effectiveBase, nil, nil
		}
		return attempt.effectiveBase, parseModelListIDs(body), nil
	}
	return baseURL, nil, nil
}

func parseModelListIDs(body []byte) []string {
	var payload struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return nil
	}
	seen := make(map[string]struct{}, len(payload.Data))
	ids := make([]string, 0, len(payload.Data))
	for _, entry := range payload.Data {
		id := strings.TrimSpace(entry.ID)
		if id == "" {
			continue
		}
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
		if len(ids) >= maxCustomBYOKModels {
			break
		}
	}
	return ids
}

func mergeCustomModelIDs(explicit string, discovered []string) []string {
	seen := make(map[string]struct{}, len(discovered)+1)
	ids := make([]string, 0, len(discovered)+1)
	if explicit != "" {
		seen[explicit] = struct{}{}
		ids = append(ids, explicit)
	}
	for _, id := range discovered {
		if _, exists := seen[id]; exists {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
		if len(ids) >= maxCustomBYOKModels {
			break
		}
	}
	return ids
}

func resolvePiAgentDir(env map[string]string) (string, error) {
	if configured := strings.TrimSpace(envLookupCaseInsensitive(env, "PI_CODING_AGENT_DIR")); configured != "" {
		return configured, nil
	}
	home := strings.TrimSpace(envLookupCaseInsensitive(env, "HOME"))
	if home == "" {
		home = strings.TrimSpace(envLookupCaseInsensitive(env, "USERPROFILE"))
	}
	if home == "" {
		var err error
		home, err = os.UserHomeDir()
		if err != nil || home == "" {
			return "", errors.New("home directory not found")
		}
	}
	return filepath.Join(home, ".pi", "agent"), nil
}

func upsertPiAuthKey(path, providerID, apiKey string) error {
	existing := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if unmarshalErr := json.Unmarshal(raw, &existing); unmarshalErr != nil {
			existing = map[string]any{}
		}
	}
	existing[providerID] = map[string]string{
		"type": "api_key",
		"key":  apiKey,
	}
	encoded, err := json.MarshalIndent(existing, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic(path, encoded, 0o600)
}

func upsertPiCustomBYOKModels(path, baseURL string, spec byokProtocolSpec, modelIDs []string) error {
	root := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if unmarshalErr := json.Unmarshal(raw, &root); unmarshalErr != nil {
			root = map[string]any{}
		}
	}
	providers, ok := root["providers"].(map[string]any)
	if !ok || providers == nil {
		providers = map[string]any{}
	}
	models := make([]map[string]string, 0, len(modelIDs))
	for _, id := range modelIDs {
		models = append(models, map[string]string{
			"id":   id,
			"name": id,
		})
	}
	entry := map[string]any{
		"baseUrl": baseURL,
		"api":     spec.piAPI,
		"models":  models,
	}
	if spec.authHeader {
		entry["authHeader"] = true
	}
	providers[customBYOKProviderID] = entry
	root["providers"] = providers
	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic(path, encoded, 0o600)
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := func() {
		_ = os.Remove(tmpPath)
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		cleanup()
		return err
	}
	return nil
}
