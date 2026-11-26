//go:build !windows

package native

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func codexCompactionItem() map[string]any {
	item := map[string]any{"id": "compact-1", "type": "contextCompaction"}
	return map[string]any{"method": "item/completed", "params": map[string]any{"threadId": "$THREAD", "turnId": "$TURN", "item": item}}
}

func takeParkedForTest(t *testing.T, runtimeType, contextKey string) *ParkedSession {
	t.Helper()
	session := TakeParkedSession(runtimeType, contextKey)
	if session == nil {
		t.Fatalf("no parked %s session to compact", runtimeType)
	}
	if TakeParkedSession(runtimeType, contextKey) != nil {
		t.Fatal("a compacting process stayed in the resident table")
	}
	return session
}

func TestCodexCompactionParksTheProcessBack(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{
		{Status: "completed"},
		{Status: "completed", Items: []map[string]any{codexCompactionItem()}},
		{Status: "completed"},
	}, nil)
	rt := fake.scopedRuntime(nil, "ctx-compact", "agent-1")
	if TakeParkedSession("codex", "ctx-compact") != nil {
		t.Fatal("took a session before any process was parked")
	}
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	if out.Status != statusCompleted {
		t.Fatalf("first = %+v", out)
	}
	if TakeParkedSession("codex", "ctx-other") != nil || TakeParkedSession("claude", "ctx-compact") != nil {
		t.Fatal("took a process parked for another Context or Runtime")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "codex", "ctx-compact").CompactWithPrepare(ctx, "ignored by Codex", nil)
	if result.Outcome != "compacted" || result.PreTokens != nil || result.Reason != "" {
		t.Fatalf("compaction = %+v", result)
	}
	requests := fake.requests("thread/compact/start")
	if len(requests) != 1 || requests[0]["params"].(map[string]any)["threadId"] != out.SessionID {
		t.Fatalf("thread/compact/start = %v", requests)
	}
	spec.ResumeID = out.SessionID
	out, events := codexDrain(t, rt, "two", spec)
	if out.Status != statusCompleted || codexReused(events) != "true" || fake.launchCount() != 1 || fake.count("turn/interrupt") != 0 {
		t.Fatalf("turn after compaction = %+v methods = %v", out, fake.methods())
	}
}

func TestCodexCompactionCancelInterruptsAndRetires(t *testing.T) {
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed"}, {Stall: true}, {Status: "completed"}}, nil)
	rt := fake.scopedRuntime(nil, "ctx-compact", "agent-1")
	spec := fake.spec()
	out, _ := codexDrain(t, rt, "one", spec)
	session := takeParkedForTest(t, "codex", "ctx-compact")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan CompactResult, 1)
	go func() { done <- session.CompactWithPrepare(ctx, "", nil) }()
	deadline := time.Now().Add(10 * time.Second)
	for fake.count("thread/compact/start") == 0 {
		if time.Now().After(deadline) {
			t.Fatal("compaction did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case result := <-done:
		if result.Outcome != "canceled" {
			t.Fatalf("canceled compaction = %+v", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("canceled compaction did not return")
	}
	if fake.count("turn/interrupt") != 1 || TakeParkedSession("codex", "ctx-compact") != nil {
		t.Fatalf("canceled compaction was not interrupted and retired: %v", fake.methods())
	}
	spec.ResumeID = out.SessionID
	if out, events := codexDrain(t, rt, "two", spec); out.Status != statusCompleted || codexReused(events) != "false" || fake.launchCount() != 2 {
		t.Fatalf("turn after canceled compaction = %+v launches = %d", out, fake.launchCount())
	}
}

func claudeCompactionHome(t *testing.T) *claudeResidentHome {
	t.Helper()
	claudeEnableResidency(t, 8)
	home := claudeNewResidentHome(t, nil)
	home.profile.ContextKey, home.profile.AgentID = "ctx-compact", "agent-1"
	return home
}

func TestClaudeCompactionParksTheProcessBack(t *testing.T) {
	home := claudeCompactionHome(t)
	home.turn(t, "one", RunSpec{})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "claude", "ctx-compact").CompactWithPrepare(ctx, "keep the open questions", nil)
	if result.Outcome != "compacted" || result.PreTokens == nil || *result.PreTokens != 44445 || result.Reason != "" {
		t.Fatalf("compaction = %+v", result)
	}
	compacts, _ := os.ReadFile(filepath.Join(home.dir, "compacts"))
	if strings.TrimSpace(string(compacts)) != "/compact keep the open questions" {
		t.Fatalf("compaction input = %q", compacts)
	}
	empty := takeParkedForTest(t, "claude", "ctx-compact").CompactWithPrepare(ctx, "empty", nil)
	if empty.Outcome != "nothing_to_compact" || empty.PreTokens != nil {
		t.Fatalf("short session compaction = %+v", empty)
	}
	events, outcome := home.turn(t, "two", RunSpec{ResumeID: claudeTestSession})
	started := claudeTurnStarted(events)
	if outcome.Status != statusCompleted || started == nil || !*started.ProcessReused || len(home.pids(t)) != 1 {
		t.Fatalf("turn after compaction = %+v started = %+v pids = %v", outcome, started, home.pids(t))
	}
}

func TestClaudeCompactionCancelRetiresTheProcess(t *testing.T) {
	home := claudeCompactionHome(t)
	home.turn(t, "one", RunSpec{})
	session := takeParkedForTest(t, "claude", "ctx-compact")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan CompactResult, 1)
	go func() { done <- session.CompactWithPrepare(ctx, "hang", nil) }()
	deadline := time.Now().Add(10 * time.Second)
	for {
		events, _ := os.ReadFile(filepath.Join(home.dir, "events"))
		if strings.Count(string(events), "user ") == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("compaction did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case result := <-done:
		if result.Outcome != "canceled" {
			t.Fatalf("canceled compaction = %+v", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("canceled compaction did not return")
	}
	// The process is gone before Compact returns.
	claudeAssertGone(t, home.pids(t))
	events, outcome := home.turn(t, "two", RunSpec{ResumeID: claudeTestSession})
	if started := claudeTurnStarted(events); outcome.Status != statusCompleted || started == nil || *started.ProcessReused || len(home.pids(t)) != 2 {
		t.Fatalf("turn after canceled compaction = %+v pids = %v", outcome, home.pids(t))
	}
}

func TestAntigravityCompactionParksBackAndPreservesSessionState(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	if TakeParkedSession("antigravity", h.profile.ContextKey) != nil {
		t.Fatal("took a session before any process was parked")
	}
	spec := RunSpec{
		Dir:               h.dir,
		Model:             "gemini-flash",
		Effort:            "medium",
		SystemPrompt:      "Be brief.",
		ExposeTurnStarted: true,
	}
	run1, err := h.runtime().Start(t.Context(), "turn one", spec)
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1 = %+v", out1)
	}
	if TakeParkedSession("antigravity", "ctx-other") != nil || TakeParkedSession("claude", h.profile.ContextKey) != nil {
		t.Fatal("took a process parked for another Context or Runtime")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "antigravity", h.profile.ContextKey).CompactWithPrepare(ctx, "tool-attempt keep open questions", nil)
	if result.Outcome != "compacted" || result.PreTokens == nil || *result.PreTokens != 50000 || result.Reason != "" {
		t.Fatalf("compaction = %+v", result)
	}

	// Running compaction again when no new CHECKPOINT is written reports nothing_to_compact.
	empty := takeParkedForTest(t, "antigravity", h.profile.ContextKey).CompactWithPrepare(ctx, "empty", nil)
	if empty.Outcome != "nothing_to_compact" || empty.Reason != "" {
		t.Fatalf("empty compaction = %+v", empty)
	}

	// Next normal turn reuses the same parked process without re-resuming or re-setting model/effort.
	spec.ResumeID = out1.SessionID
	run2, err := h.runtime().Start(t.Context(), "turn two", spec)
	if err != nil {
		t.Fatal(err)
	}
	events2, out2 := drainAgy(t, run2)
	if out2.Status != statusCompleted || len(events2) == 0 || events2[0].ProcessReused == nil || !*events2[0].ProcessReused {
		t.Fatalf("turn2 = %+v events = %+v", out2, events2)
	}
	if pids := h.pids(); len(pids) != 1 {
		t.Fatalf("pids = %v, want 1 reused PID", pids)
	}
	reqs := h.requests()
	if len(reqs["session/resume"]) != 0 {
		t.Fatalf("compaction triggered unexpected session/resume: %v", reqs["session/resume"])
	}
	if len(reqs["session/set_config_option"]) != 2 {
		t.Fatalf("compaction clobbered applied model/effort: %v", reqs["session/set_config_option"])
	}
}

func TestAntigravityCompactionUsageFallbackWithoutTranscript(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1 = %+v", out1)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "antigravity", h.profile.ContextKey).CompactWithPrepare(ctx, "usage-only", nil)
	if result.Outcome != "compacted" || result.PreTokens == nil || *result.PreTokens != 50000 || result.Reason != "" {
		t.Fatalf("usage fallback compaction = %+v", result)
	}
}

func TestAntigravityCompactionCancelSendsCancelAndRetiresProcess(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1 = %+v", out1)
	}
	session := takeParkedForTest(t, "antigravity", h.profile.ContextKey)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan CompactResult, 1)
	go func() { done <- session.CompactWithPrepare(ctx, "hang", nil) }()

	deadline := time.Now().Add(10 * time.Second)
	for len(h.requests()["session/prompt"]) < 2 {
		if time.Now().After(deadline) {
			t.Fatal("compaction prompt did not reach fake agy")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()

	select {
	case result := <-done:
		if result.Outcome != "canceled" {
			t.Fatalf("canceled compaction = %+v", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("canceled compaction did not return")
	}
	if len(h.requests()["session/cancel"]) == 0 || TakeParkedSession("antigravity", h.profile.ContextKey) != nil {
		t.Fatalf("canceled compaction did not cancel and retire: %v", h.requests())
	}

	run2, err := h.runtime().Start(t.Context(), "turn two", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	events2, out2 := drainAgy(t, run2)
	if out2.Status != statusCompleted || len(events2) == 0 || events2[0].ProcessReused == nil || *events2[0].ProcessReused || len(h.pids()) != 2 {
		t.Fatalf("turn after canceled compaction = %+v pids = %v", out2, h.pids())
	}
}

func TestAntigravityCompactionInlineErrorFailsAndRetiresProcess(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1 = %+v", out1)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "antigravity", h.profile.ContextKey).CompactWithPrepare(ctx, "inline-error", nil)
	if result.Outcome != "failed" || !strings.Contains(result.Reason, "FAILED_PRECONDITION") {
		t.Fatalf("inline-error compaction = %+v, want failed with FAILED_PRECONDITION", result)
	}
	if TakeParkedSession("antigravity", h.profile.ContextKey) != nil {
		t.Fatal("failed inline-error compaction left a parked process behind")
	}

	run2, err := h.runtime().Start(t.Context(), "turn two", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	events2, out2 := drainAgy(t, run2)
	if out2.Status != statusCompleted || len(events2) == 0 || events2[0].ProcessReused == nil || *events2[0].ProcessReused || len(h.pids()) != 2 {
		t.Fatalf("turn after failed compaction = %+v pids = %v", out2, h.pids())
	}
}

func TestAntigravityCompactionCheckpointTextWithoutUsageSucceedsAndParksBack(t *testing.T) {
	h := newAgyResidentHarness(t, "turn", nil)
	run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	_, out1 := drainAgy(t, run1)
	if out1.Status != statusCompleted {
		t.Fatalf("turn1 = %+v", out1)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	result := takeParkedForTest(t, "antigravity", h.profile.ContextKey).CompactWithPrepare(ctx, "checkpoint-text-no-usage", nil)
	if result.Outcome != "compacted" || result.Reason != "" {
		t.Fatalf("checkpoint-text-no-usage compaction = %+v, want compacted", result)
	}

	run2, err := h.runtime().Start(t.Context(), "turn two", RunSpec{Dir: h.dir, ResumeID: out1.SessionID, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	events2, out2 := drainAgy(t, run2)
	if out2.Status != statusCompleted || len(events2) == 0 || events2[0].ProcessReused == nil || !*events2[0].ProcessReused || len(h.pids()) != 1 {
		t.Fatalf("turn after checkpoint-text compaction = %+v pids = %v", out2, h.pids())
	}
}

func TestCountAntigravityCheckpointsAfter(t *testing.T) {
	home := t.TempDir()
	storeRoot := filepath.Join(home, ".gemini", "antigravity-cli")
	sessionID := "agy-offset-test"
	logsDir := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcriptPath := filepath.Join(logsDir, "transcript.jsonl")

	// Pre-existing prefix larger than maxBytes containing an old CHECKPOINT.
	prefix := `{"type":"CHECKPOINT","content":"old"}` + "\n" +
		`{"type":"USER_INPUT","content":"` + strings.Repeat("a", 1024) + `"}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(prefix), 0o600); err != nil {
		t.Fatal(err)
	}
	offset, ok := antigravityTranscriptSize(storeRoot, sessionID)
	if !ok || offset != int64(len(prefix)) {
		t.Fatalf("antigravityTranscriptSize = (%d, %v), want (%d, true)", offset, ok, len(prefix))
	}

	// No new bytes yet -> (0, true), ignoring the old CHECKPOINT before offset.
	if count, checked := countAntigravityCheckpointsAfter(storeRoot, sessionID, offset, 512); count != 0 || !checked {
		t.Fatalf("unchanged transcript = (%d, %v), want (0, true)", count, checked)
	}

	// Appending a new CHECKPOINT past a prefix larger than maxBytes counts only the new one.
	newLine := `{"type":"CHECKPOINT","content":"new"}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(prefix+newLine), 0o600); err != nil {
		t.Fatal(err)
	}
	if count, checked := countAntigravityCheckpointsAfter(storeRoot, sessionID, offset, 512); count != 1 || !checked {
		t.Fatalf("appended checkpoint = (%d, %v), want (1, true)", count, checked)
	}

	// Appending more than maxBytes returns (0, false) so callers fall back to usage_update.
	hugeSuffix := `{"type":"USER_INPUT","content":"` + strings.Repeat("b", 600) + `"}` + "\n" + newLine
	if err := os.WriteFile(transcriptPath, []byte(prefix+hugeSuffix), 0o600); err != nil {
		t.Fatal(err)
	}
	if count, checked := countAntigravityCheckpointsAfter(storeRoot, sessionID, offset, 512); count != 0 || checked {
		t.Fatalf("oversized delta = (%d, %v), want (0, false)", count, checked)
	}
}
