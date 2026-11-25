package runtimesetup

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestManagerInstallAndWebOAuthLifecycle(t *testing.T) {
	dir := t.TempDir()
	kimiBin := filepath.Join(dir, "kimi")
	if err := os.WriteFile(kimiBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var discovered atomic.Value
	discovered.Store("not_installed")
	releaseLogin := make(chan struct{})
	var refreshed atomic.Int32

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir, "PATH": dir}
		},
		ResolveConfiguredPaths: func() map[string]string {
			return map[string]string{"kimicode": kimiBin}
		},
		CurrentStatus: func(runtimeKind string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {
			refreshed.Add(1)
		},
		InstallRunner: func(context.Context, string, map[string]string) error {
			discovered.Store("authentication_required")
			return nil
		},
		LoginStarter: func(_ context.Context, runtimeKind, _ string, _ map[string]string) (string, string, func() error, func(), error) {
			wait := func() error {
				<-releaseLogin
				discovered.Store("ready")
				return nil
			}
			return "https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH", "ABCD-EFGH", wait, func() {}, nil
		},
	})
	defer manager.Close()

	status, err := manager.Act(context.Background(), "kimicode", "install")
	if err != nil {
		t.Fatalf("install err=%v", err)
	}
	if status.Phase != "installing" {
		t.Fatalf("phase=%q want installing", status.Phase)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), "kimicode", "status")
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "installed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "installed" {
		t.Fatalf("phase=%q want installed", status.Phase)
	}

	loginStatus, err := manager.Act(context.Background(), "kimicode", "login")
	if err != nil {
		t.Fatalf("login err=%v", err)
	}
	if loginStatus.Phase != "awaiting_oauth" || loginStatus.UserCode != "ABCD-EFGH" || loginStatus.AuthURL == "" {
		t.Fatalf("loginStatus=%+v", loginStatus)
	}

	close(releaseLogin)
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		status, err = manager.Act(context.Background(), "kimicode", "status")
		if err != nil {
			t.Fatal(err)
		}
		if status.Phase == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if status.Phase != "ready" {
		t.Fatalf("phase=%q want ready", status.Phase)
	}
	if refreshed.Load() < 2 {
		t.Fatalf("refreshed=%d want >= 2", refreshed.Load())
	}
}

func TestValidAuthURLRestrictsHostsAndScheme(t *testing.T) {
	cases := []struct {
		runtime string
		url     string
		want    bool
	}{
		{"claude", "https://claude.com/cai/oauth/authorize?client_id=abc", true},
		{"claude", "https://claude.ai/oauth/authorize", true},
		{"claude", "https://evil.example/claude.ai", false},
		{"codex", "https://auth.openai.com/oauth/authorize?client_id=abc", true},
		{"codex", "https://auth.openai.com/codex/device", true},
		{"codex", "https://evil.example/openai.com", false},
		{"pi", "https://auth.openai.com/oauth/authorize", true},
		{"pi", "https://github.com/login/device", true},
		{"pi", "https://evil.example/pi", false},
		{"antigravity", "https://accounts.google.com/o/oauth2/v2/auth", true},
		{"antigravity", "https://evil.example/google.com", false},
		{"kimicode", "https://www.kimi.com/code/authorize_device?user_code=AAAA-BBBB", true},
		{"kimicode", "https://auth.kimi.ai/oauth", true},
		{"kimicode", "http://www.kimi.com/insecure", false},
		{"kimicode", "https://evil.example/kimi.com", false},
		{"mimocode", "https://platform.xiaomimimo.com/authorize?pk=abc", true},
		{"mimocode", "https://account.xiaomi.com/pass/oauth", true},
		{"mimocode", "javascript:alert(1)", false},
		{"mimocode", "https://evil.example/authorize", false},
	}
	for _, tc := range cases {
		if got := validAuthURL(tc.runtime, tc.url); got != tc.want {
			t.Errorf("validAuthURL(%q, %q) = %v, want %v", tc.runtime, tc.url, got, tc.want)
		}
	}
}

func TestManagerConfigurePiAPIKeyProtocols(t *testing.T) {
	dir := t.TempDir()
	var discovered atomic.Value
	discovered.Store("authentication_required")
	var refreshed atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/models" && r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("x-api-key") == "sk-ant-valid" && r.Header.Get("anthropic-version") != "" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-4-6"}]}`))
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-valid-key" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"deepseek-chat"},{"id":"deepseek-reasoner"}]}`))
	}))
	defer server.Close()

	manager := New(Options{
		ResolveEnvironment: func() map[string]string {
			return map[string]string{"HOME": dir}
		},
		CurrentStatus: func(string) string {
			return discovered.Load().(string)
		},
		RefreshDiagnostics: func(context.Context) {
			refreshed.Add(1)
			discovered.Store("ready")
		},
		HTTPClient: server.Client(),
	})
	defer manager.Close()

	// Invalid key must fail without writing auth.json.
	_, err := manager.ConfigureAPIKey(context.Background(), "pi", APIKeyConfig{
		Provider: "openai-chat",
		BaseURL:  server.URL,
		APIKey:   "sk-wrong-key",
	})
	var setupErr *SetupError
	if !errors.As(err, &setupErr) || setupErr.Code != "RUNTIME_LOGIN_FAILED" {
		t.Fatalf("expected RUNTIME_LOGIN_FAILED, got %v", err)
	}
	authPath := filepath.Join(dir, ".pi", "agent", "auth.json")
	if _, statErr := os.Stat(authPath); !os.IsNotExist(statErr) {
		t.Fatalf("auth.json should not be created on rejected key, statErr=%v", statErr)
	}

	type modelsFile struct {
		Providers map[string]struct {
			BaseURL    string `json:"baseUrl"`
			API        string `json:"api"`
			AuthHeader bool   `json:"authHeader"`
			Models     []struct {
				ID string `json:"id"`
			} `json:"models"`
		} `json:"providers"`
	}
	readModels := func() modelsFile {
		t.Helper()
		raw, readErr := os.ReadFile(filepath.Join(dir, ".pi", "agent", "models.json"))
		if readErr != nil {
			t.Fatalf("read models.json: %v", readErr)
		}
		var doc modelsFile
		if unmarshalErr := json.Unmarshal(raw, &doc); unmarshalErr != nil {
			t.Fatalf("unmarshal models.json: %v", unmarshalErr)
		}
		return doc
	}

	// 1) OpenAI Chat (/chat/completions suffix stripped, authHeader=true, explicit model first).
	status, err := manager.ConfigureAPIKey(context.Background(), "pi", APIKeyConfig{
		Provider: "openai-chat",
		APIKey:   "sk-valid-key",
		BaseURL:  server.URL + "/chat/completions",
		ModelID:  "deepseek-v4-pro",
	})
	if err != nil || status.Phase != "ready" {
		t.Fatalf("openai-chat failed: status=%+v err=%v", status, err)
	}
	custom := readModels().Providers["custom-byok"]
	if custom.BaseURL != server.URL || custom.API != "openai-completions" || !custom.AuthHeader {
		t.Fatalf("unexpected openai-chat provider: %+v", custom)
	}
	if len(custom.Models) < 3 || custom.Models[0].ID != "deepseek-v4-pro" {
		t.Fatalf("expected explicit model first, got %+v", custom.Models)
	}

	// 2) OpenAI Responses (/responses suffix stripped, api=openai-responses).
	discovered.Store("authentication_required")
	status, err = manager.ConfigureAPIKey(context.Background(), "pi", APIKeyConfig{
		Provider: "openai-responses",
		APIKey:   "sk-valid-key",
		BaseURL:  server.URL + "/v1/responses",
	})
	if err != nil || status.Phase != "ready" {
		t.Fatalf("openai-responses failed: status=%+v err=%v", status, err)
	}
	custom = readModels().Providers["custom-byok"]
	if custom.BaseURL != server.URL+"/v1" || custom.API != "openai-responses" || !custom.AuthHeader {
		t.Fatalf("unexpected openai-responses provider: %+v", custom)
	}

	// 3) Anthropic Messages (/v1/messages stripped to root baseUrl, api=anthropic-messages, authHeader=false).
	discovered.Store("authentication_required")
	status, err = manager.ConfigureAPIKey(context.Background(), "pi", APIKeyConfig{
		Provider: "anthropic",
		APIKey:   "sk-ant-valid",
		BaseURL:  server.URL + "/v1/messages",
	})
	if err != nil || status.Phase != "ready" {
		t.Fatalf("anthropic failed: status=%+v err=%v", status, err)
	}
	custom = readModels().Providers["custom-byok"]
	if custom.BaseURL != server.URL || custom.API != "anthropic-messages" || custom.AuthHeader {
		t.Fatalf("unexpected anthropic provider: %+v", custom)
	}
	if len(custom.Models) != 1 || custom.Models[0].ID != "claude-sonnet-4-6" {
		t.Fatalf("unexpected anthropic models: %+v", custom.Models)
	}
	if refreshed.Load() < 3 {
		t.Fatalf("refreshed=%d want >= 3", refreshed.Load())
	}
}

func TestNativePiProviderForEndpoint(t *testing.T) {
	chat := byokProtocolSpec{id: "openai-chat", piAPI: "openai-completions", authHeader: true}
	resp := byokProtocolSpec{id: "openai-responses", piAPI: "openai-responses", authHeader: true}
	anth := byokProtocolSpec{id: "anthropic", piAPI: "anthropic-messages", anthropic: true}

	cases := []struct {
		url  string
		spec byokProtocolSpec
		want string
	}{
		{"https://api.deepseek.com", chat, "deepseek"},
		{"https://api.deepseek.com/v1", chat, "deepseek"},
		{"https://api.deepseek.com/anthropic", anth, ""},
		{"https://api.openai.com/v1", resp, "openai"},
		{"https://api.anthropic.com", anth, "anthropic"},
		{"https://openrouter.ai/api/v1", chat, "openrouter"},
		{"https://api.siliconflow.cn/v1", chat, ""},
	}
	for _, tc := range cases {
		if got := nativePiProviderForEndpoint(tc.url, tc.spec); got != tc.want {
			t.Errorf("nativePiProviderForEndpoint(%q, %q) = %q, want %q", tc.url, tc.spec.id, got, tc.want)
		}
	}
}

func TestWindowsBrowserCaptureHookProtectsQuerySeparators(t *testing.T) {
	name, content := browserCaptureHookContent(`C:\Temp\url.txt`, true)
	if name != "capture-browser.cmd" {
		t.Fatalf("name=%q want capture-browser.cmd", name)
	}
	if !strings.Contains(content, "EnableDelayedExpansion") || !strings.Contains(content, `set "URL=%~1"`) || !strings.Contains(content, "echo(!URL!") {
		t.Fatalf("Windows capture hook must use delayed expansion to preserve '&' in OAuth URLs, got:\n%s", content)
	}
}
