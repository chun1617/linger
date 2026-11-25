package native

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestMiMoCodeHasCredentialsChecksAuthJSONAndEnv(t *testing.T) {
	home := t.TempDir()
	env := map[string]string{"HOME": home}
	if mimoCodeHasCredentials(env) {
		t.Fatal("expected unauthenticated when auth.json is absent")
	}
	authDir := filepath.Join(home, ".local", "share", "mimocode")
	if err := os.MkdirAll(authDir, 0o700); err != nil {
		t.Fatal(err)
	}
	authPath := filepath.Join(authDir, "auth.json")
	if err := os.WriteFile(authPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if mimoCodeHasCredentials(env) {
		t.Fatal("expected unauthenticated when auth.json is empty")
	}
	if err := os.WriteFile(authPath, []byte(`{"xiaomi":{"type":"oauth","access":"tok"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !mimoCodeHasCredentials(env) {
		t.Fatal("expected authenticated when auth.json has credentials")
	}
}

func TestGenericACPRuntimeRunsTurnAndDiscoversModels(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses sh")
	}
	dir := t.TempDir()
	fakeCLI := filepath.Join(dir, "fake-acp")
	script := `#!/bin/sh
if [ "$1" != "acp" ]; then exit 2; fi
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true}}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ses-1","configOptions":[{"id":"model","category":"model","currentValue":"xiaomi/mimo-v2.6-pro","options":[{"value":"xiaomi/mimo-v2.6-pro","name":"MiMo V2.6 Pro"}]}]}}\n'
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"OK"}}}}\n'
      printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	authDir := filepath.Join(dir, ".local", "share", "mimocode")
	if err := os.MkdirAll(authDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(authDir, "auth.json"), []byte(`{"xiaomi":{"type":"oauth"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	probe, err := ProbeMiMoCode(ctx, NewInvocation(fakeCLI, nil).WithEnvironment(map[string]string{"HOME": dir}))
	if err != nil {
		t.Fatalf("probe err=%v", err)
	}
	if probe.AuthenticationRequired || len(probe.Models.Models) != 1 || probe.Models.Models[0].ID != "xiaomi/mimo-v2.6-pro" {
		t.Fatalf("probe=%+v", probe)
	}

	rt, err := Open("mimocode", Profile{Program: fakeCLI, Env: map[string]string{"HOME": dir}})
	if err != nil {
		t.Fatal(err)
	}
	run, err := rt.Start(ctx, "hello", RunSpec{Dir: dir, Model: "xiaomi/mimo-v2.6-pro"})
	if err != nil {
		t.Fatal(err)
	}
	for range run.Events {
	}
	outcome := <-run.Outcome
	if outcome.Status != statusCompleted || outcome.Output != "OK" || outcome.SessionID != "ses-1" {
		t.Fatalf("outcome=%+v", outcome)
	}
}

func TestGenericACPPromptAuthErrorClassifiesAsAuthenticationRequired(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses sh")
	}
	dir := t.TempDir()
	fakeCLI := filepath.Join(dir, "fake-kimi")
	script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ses-kimi"}}\n'
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","id":3,"error":{"code":-32000,"message":"Authentication required: subscription required"}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rt, err := Open("kimicode", Profile{Program: fakeCLI, Env: map[string]string{"HOME": dir}})
	if err != nil {
		t.Fatal(err)
	}
	run, err := rt.Start(ctx, "hello", RunSpec{Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	for range run.Events {
	}
	outcome := <-run.Outcome
	if outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" {
		t.Fatalf("expected authentication_required failure, got %+v", outcome)
	}
}

func TestMiMoZeroTokenEndTurnReadsAPIErrorFromDB(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture uses sh")
	}
	dir := t.TempDir()
	fakeCLI := filepath.Join(dir, "fake-mimo")
	script := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
      ;;
    *'"method":"session/new"'*)
      printf '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"ses-402"}}\n'
      ;;
    *'"method":"session/prompt"'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"inputTokens":0,"outputTokens":0}}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(fakeCLI, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	dataDir := filepath.Join(dir, ".local", "share", "mimocode")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(dataDir, "mimocode.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(
		`INSERT INTO message VALUES ('m1', 'ses-402', 100, ?)`,
		`{"role":"assistant","error":{"name":"APIError","data":{"message":"Insufficient account balance","statusCode":402}}}`,
	); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	rt, err := Open("mimocode", Profile{Program: fakeCLI, Env: map[string]string{"HOME": dir}})
	if err != nil {
		t.Fatal(err)
	}
	run, err := rt.Start(ctx, "hello", RunSpec{Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	for range run.Events {
	}
	outcome := <-run.Outcome
	if outcome.Status != statusFailed || outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 402 {
		t.Fatalf("expected failed outcome with HTTP 402 diagnostics, got %+v", outcome)
	}
}
