package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const maxAntigravityCheckpointBytes = 64 << 20

// CompactResult is what one Runtime compaction of a parked session did.
type CompactResult struct {
	// Outcome is compacted, nothing_to_compact, canceled or failed.
	Outcome string
	// PreTokens is the context size the Runtime reported before it compacted.
	PreTokens *int64
	Reason    string
}

// ParkedSession is a parked Codex, Claude, Pi, or Antigravity process taken out
// of its resident table for one compaction, so no Run can take it meanwhile.
type ParkedSession struct {
	codex       *codexProcess
	claude      *claudeProcess
	pi          *piProcess
	antigravity *acpProcess
	fence       releaseFence
	logger      *slog.Logger
}

// TakeParkedSession takes the process parked for an execution Context, or
// returns nil when none is. CompactWithPrepare must then be called exactly
// once.
func TakeParkedSession(runtimeType, contextKey string) *ParkedSession {
	session := &ParkedSession{logger: slog.Default().With("execution_context_key", contextKey)}
	var taken bool
	switch runtimeType {
	case "codex":
		session.codex, session.fence, taken = codexResidents.takeContext(contextKey, session.logger)
	case "claude":
		session.claude, session.fence, taken = claudeResidents.takeContext(contextKey, session.logger)
	case "pi":
		session.pi, session.fence, taken = piResidents.takeContext(contextKey, session.logger)
	case "antigravity":
		session.antigravity, session.fence, taken = antigravityResidents.takeContext(contextKey, session.logger)
	}
	if !taken {
		return nil
	}
	return session
}

// CompactWithPrepare runs the Runtime's own compaction of the session. A turn
// that ends cleanly parks the process back unchanged, so the next Run reuses
// it. The prepare hook applies to Pi compaction only: it runs after local
// pre-flight checks confirm the session can compact, receiving the active model
// observed from get_state (or launch), before the compact RPC is sent.
func (s *ParkedSession) CompactWithPrepare(ctx context.Context, instructions string, prepare func(ctx context.Context, modelID string) error) CompactResult {
	if s.pi != nil {
		if ctx.Err() != nil {
			s.retirePi()
			return compactContextResult(ctx)
		}
		return s.compactPi(ctx, instructions, prepare)
	}
	var status, reason string
	var compactions int64
	var preTokens *int64
	switch {
	case s.codex != nil:
		status, reason, compactions = s.compactCodex(ctx)
	case s.antigravity != nil:
		status, reason, compactions, preTokens = s.compactAntigravity(ctx, instructions)
	default:
		status, reason, compactions, preTokens = s.compactClaude(ctx, instructions)
	}
	switch {
	case status == statusCompleted && compactions > 0:
		return CompactResult{Outcome: "compacted", PreTokens: preTokens}
	case status == statusCompleted && (s.claude != nil || s.antigravity != nil):
		// Claude and Antigravity answer a session too short to compact without
		// recording a compaction boundary.
		return CompactResult{Outcome: "nothing_to_compact"}
	case status == statusCompleted:
		return CompactResult{Outcome: "failed", Reason: "Codex ended the compaction turn without compacting"}
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return CompactResult{Outcome: "failed", Reason: "Session compaction deadline exceeded"}
	case ctx.Err() != nil:
		return CompactResult{Outcome: "canceled", Reason: "Session compaction canceled"}
	}
	return CompactResult{Outcome: "failed", Reason: reason}
}

// compactCodex runs thread/compact/start on the loaded thread. Codex reads
// its compact prompt from process config, so instructions do not apply.
func (s *ParkedSession) compactCodex(ctx context.Context) (status, reason string, compactions int64) {
	proc := s.codex
	op := newCodexOperation(proc, Profile{}, RunSpec{}, "", 0, false, true, s.logger)
	op.fence = s.fence
	proc.mu.Lock()
	proc.op = op
	proc.mu.Unlock()
	failure := op.compact(ctx)
	op.closeStream()
	op.mu.Lock()
	compactions = op.compactions
	op.mu.Unlock()
	parked := false
	if failure.status == statusCompleted {
		proc.mu.Lock()
		proc.op = nil
		proc.mu.Unlock()
		if parked = codexResidents.park(proc, s.fence, false, s.logger, nil); !parked {
			proc.mu.Lock()
			proc.op = op
			proc.mu.Unlock()
		}
	}
	if !parked {
		// Cleanup interrupts a compaction still running. The Operation stays
		// attached so that its turn/completed reaches the tracker.
		codexResidents.retire(proc)
		proc.mu.Lock()
		if proc.op == op {
			proc.op = nil
		}
		proc.mu.Unlock()
	}
	return failure.status, failure.err, compactions
}

// compact starts Codex's own compaction of the bound thread and waits for
// its turn. Initialize and binding are skipped: the parked process holds
// both.
func (op *codexOperation) compact(ctx context.Context) codexFailure {
	thread := op.proc.boundThread()
	op.mu.Lock()
	op.gateArmed = true
	op.mu.Unlock()
	op.proc.trackTurnStart(thread)
	_, _, err := op.proc.transport.call(ctx, "thread/compact/start", map[string]any{"threadId": thread},
		op.budget("thread/compact/start"), &codexCallHooks{observe: op.proc.trackTurnAck})
	if codexUnsent(err) {
		op.proc.untrackTurnStart()
	}
	if err != nil {
		select {
		case <-op.terminal:
			return op.terminalFailure()
		default:
		}
		if ctx.Err() != nil {
			return op.contextFailure(ctx)
		}
		return codexFailure{status: statusFailed, err: "codex thread/compact/start failed: " + err.Error()}
	}
	return op.waitTurn(ctx)
}

// compactClaude submits /compact as a turn of the parked conversation. A
// turn that does not park the process back ends with the process exit, so
// a later spawn on its session root never races it.
func (s *ParkedSession) compactClaude(ctx context.Context, instructions string) (status, reason string, compactions int64, preTokens *int64) {
	p := s.claude
	runCtx, runCancel := context.WithCancel(ctx)
	turn := claudeNewTurn(ctx, runCtx, p, runCancel, strings.TrimSpace("/compact "+instructions), RunSpec{}, Profile{Logger: s.logger}, true)
	turn.fence, turn.compaction = s.fence, true
	p.conv.reset(turn, uuid.NewString())
	p.stderrSnippet.Reset()
	if !p.bind(turn) {
		runCancel()
		claudeResidents.retire(p)
		return statusFailed, "Claude process ended before compaction", 0, nil
	}
	go turn.watch()
	go turn.submitReused()
	for range turn.events {
	}
	out := <-turn.outcome
	if out.CompactionCount != nil {
		compactions = *out.CompactionCount
	}
	return out.Status, out.Error, compactions, turn.preTokens
}

// compactAntigravity submits /compact as a turn of the parked ACP session.
// turn.drive parks the process back cleanly on statusCompleted or retires and
// stops it before closing turn.outcome on any error or cancellation.
func (s *ParkedSession) compactAntigravity(ctx context.Context, instructions string) (status, reason string, compactions int64, preTokens *int64) {
	p := s.antigravity
	p.mu.Lock()
	sessionID := p.sessionID
	storeRoot := p.storeRoot
	p.mu.Unlock()
	if sessionID == "" || !p.alive() {
		antigravityResidents.retire(p)
		return statusFailed, "Antigravity process ended before compaction", 0, nil
	}
	if storeRoot == "" {
		storeRoot, _ = localworkspace.AntigravitySourceHome(nil)
	}
	sizeBefore, _ := antigravityTranscriptSize(storeRoot, sessionID)
	compactPrompt := strings.TrimSpace("/compact " + strings.TrimSpace(instructions))
	runCtx, runCancel := context.WithCancel(ctx)
	turn := newAntigravityTurn(runCtx, runCancel, Profile{Logger: s.logger}, RunSpec{}, p, true, false, s.fence, p.shape)
	turn.compaction = true
	turn.compactStoreRoot = storeRoot
	turn.compactSizeBefore = sizeBefore
	if err := p.bind(turn); err != nil {
		runCancel()
		antigravityResidents.retire(p)
		return statusFailed, "Antigravity process ended before compaction", 0, nil
	}
	go turn.drive(compactPrompt, nil)
	for range turn.events {
	}
	out := <-turn.outcome
	turn.mu.Lock()
	preTokens = turn.preTokens
	postTokens := turn.postTokens
	turn.mu.Unlock()
	if out.Status == statusCompleted {
		newCheckpoints, checked := countAntigravityCheckpointsAfter(storeRoot, sessionID, sizeBefore, maxAntigravityCheckpointBytes)
		switch {
		case newCheckpoints > 0:
			compactions = newCheckpoints
		case checked:
			compactions = 0
		case preTokens != nil && postTokens != nil && *postTokens < *preTokens:
			compactions = 1
		default:
			compactions = 0
		}
	}
	return out.Status, out.Error, compactions, preTokens
}

// antigravityTranscriptSize returns the current byte size of the conversation's
// transcript without following symlinks or escaping the Antigravity store.
func antigravityTranscriptSize(storeRoot, sessionID string) (int64, bool) {
	file, info, err := runtimehistory.OpenAntigravityTranscript(storeRoot, sessionID)
	if err != nil {
		return 0, false
	}
	_ = file.Close()
	return info.Size(), true
}

// countAntigravityCheckpointsAfter counts valid JSONL CHECKPOINT records
// appended after byte offset without following symlinks or escaping the store.
// It returns (0, false) if the appended delta exceeds maxBytes so callers fall
// back to usage_update instead of misclassifying compaction as a no-op.
func countAntigravityCheckpointsAfter(storeRoot, sessionID string, offset, maxBytes int64) (int64, bool) {
	file, info, err := runtimehistory.OpenAntigravityTranscript(storeRoot, sessionID)
	if err != nil {
		return 0, false
	}
	defer file.Close()
	start := offset
	if start < 0 || info.Size() < start {
		start = 0
	}
	delta := info.Size() - start
	if delta == 0 {
		return 0, true
	}
	if delta > maxBytes {
		return 0, false
	}
	reader := bufio.NewReader(io.NewSectionReader(file, start, delta))
	var count int64
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var record struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(trimmed, &record) == nil && record.Type == "CHECKPOINT" {
				count++
			}
		}
		if readErr != nil {
			break
		}
	}
	return count, true
}
