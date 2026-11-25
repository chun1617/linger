package native

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// ACPProbe summarizes authentication and model discovery for an ACP runtime.
type ACPProbe struct {
	AuthenticationRequired bool
	Models                 ModelList
}

type acpRuntimeSpec struct {
	kind           string
	displayName    string
	defaultProgram string
	defaultModel   string
	defaultLabel   string
}

var (
	mimoCodeSpec = acpRuntimeSpec{
		kind:           "mimocode",
		displayName:    "MiMo Code",
		defaultProgram: "mimo",
		defaultModel:   "mimocode-default",
		defaultLabel:   "MiMo Code default",
	}
	kimiCodeSpec = acpRuntimeSpec{
		kind:           "kimicode",
		displayName:    "Kimi Code",
		defaultProgram: "kimi",
		defaultModel:   "kimicode-default",
		defaultLabel:   "Kimi Code default",
	}
)

// ProbeKimiCode opens an ACP session against `kimi acp` to check sign-in and
// discover available models.
func ProbeKimiCode(ctx context.Context, inv Invocation) (ACPProbe, error) {
	return probeGenericACP(ctx, kimiCodeSpec, inv)
}

// ProbeMiMoCode checks Xiaomi MiMo credentials and, when signed in, opens an
// ACP session against `mimo acp` to discover available models.
func ProbeMiMoCode(ctx context.Context, inv Invocation) (ACPProbe, error) {
	env := invocationEnvironment(inv)
	if !mimoCodeHasCredentials(env) {
		return ACPProbe{AuthenticationRequired: true}, nil
	}
	return probeGenericACP(ctx, mimoCodeSpec, inv)
}

// DiscoverKimiCodeModels returns the model list advertised by a signed-in Kimi Code CLI.
func DiscoverKimiCodeModels(ctx context.Context, inv Invocation) (ModelList, error) {
	probe, err := ProbeKimiCode(ctx, inv)
	if err != nil {
		return ModelList{}, err
	}
	if probe.AuthenticationRequired {
		return ModelList{}, errors.New("Kimi Code sign-in is required to list models")
	}
	return probe.Models, nil
}

// DiscoverMiMoCodeModels returns the model list advertised by a signed-in MiMo Code CLI.
func DiscoverMiMoCodeModels(ctx context.Context, inv Invocation) (ModelList, error) {
	probe, err := ProbeMiMoCode(ctx, inv)
	if err != nil {
		return ModelList{}, err
	}
	if probe.AuthenticationRequired {
		return ModelList{}, errors.New("MiMo Code sign-in is required to list models")
	}
	return probe.Models, nil
}

// mimoCodeHasCredentials reports whether MiMo Code has persisted credentials or
// an explicit API key environment variable. `mimo acp` permits an anonymous
// session without login, so readiness checks credentials directly rather than
// relying on `session/new` failing.
func mimoCodeHasCredentials(env map[string]string) bool {
	if strings.TrimSpace(env["XIAOMI_API_KEY"]) != "" || strings.TrimSpace(env["MIMO_API_KEY"]) != "" {
		return true
	}
	if raw := strings.TrimSpace(env["MIMOCODE_AUTH_CONTENT"]); raw != "" && jsonObjectNonEmpty([]byte(raw)) {
		return true
	}
	for _, path := range mimoCodeAuthPaths(env) {
		data, err := os.ReadFile(path)
		if err == nil && jsonObjectNonEmpty(data) {
			return true
		}
	}
	return false
}

func mimoCodeAuthPaths(env map[string]string) []string {
	var paths []string
	if xdg := strings.TrimSpace(env["XDG_DATA_HOME"]); xdg != "" {
		paths = append(paths, filepath.Join(xdg, "mimocode", "auth.json"))
	}
	if localAppData := strings.TrimSpace(env["LOCALAPPDATA"]); localAppData != "" {
		paths = append(paths, filepath.Join(localAppData, "mimocode", "auth.json"))
	}
	if appData := strings.TrimSpace(env["APPDATA"]); appData != "" {
		paths = append(paths, filepath.Join(appData, "mimocode", "auth.json"))
	}
	home := antigravityProbeHome(env)
	if home != "" {
		paths = append(paths, filepath.Join(home, ".local", "share", "mimocode", "auth.json"))
	}
	return paths
}

func jsonObjectNonEmpty(raw []byte) bool {
	var parsed map[string]any
	return json.Unmarshal(raw, &parsed) == nil && len(parsed) > 0
}

func acpLaunchOptions(runtimeKind string, inv Invocation) (Invocation, []string) {
	if runtimeKind != "mimocode" {
		return inv, nil
	}
	// MiMo Code imports external Claude Code MCP servers unless disabled, which
	// can stall ACP session startup while unrelated MCP packages download or wait
	// on OAuth. Linger injects any needed MCP servers explicitly over ACP.
	base := invocationEnvironment(inv)
	env := make(map[string]string, len(base)+1)
	for key, value := range base {
		env[key] = value
	}
	env["MIMOCODE_DISABLE_CLAUDE_CODE"] = "1"
	return inv.WithEnvironment(env), []string{"--pure"}
}

func probeGenericACP(ctx context.Context, spec acpRuntimeSpec, inv Invocation) (ACPProbe, error) {
	workDir, err := os.MkdirTemp("", "linger-"+spec.kind+"-probe-")
	if err != nil {
		return ACPProbe{}, err
	}
	defer func() { _ = os.RemoveAll(workDir) }()
	var result ACPProbe
	launchInv, extraArgs := acpLaunchOptions(spec.kind, inv)
	proc, err := startACPRuntime(spec.kind, launchInv, workDir, nil, nil, extraArgs...)
	if err != nil {
		return ACPProbe{}, err
	}
	exchangeErr := func() error {
		if err := acpInitialize(ctx, proc.conn); err != nil {
			return err
		}
		raw, err := proc.conn.call(ctx, "session/new", map[string]any{"cwd": workDir, "mcpServers": []any{}})
		if acpNeedsAuth(err) {
			result.AuthenticationRequired = true
			return nil
		}
		if err != nil {
			return err
		}
		var session acpSession
		if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
			return fmt.Errorf("%s session/new returned no session", spec.displayName)
		}
		result.Models = genericACPCatalog(spec, session)
		return nil
	}()
	if !proc.stop() && exchangeErr == nil {
		exchangeErr = fmt.Errorf("%s probe process did not exit", spec.displayName)
	}
	return result, exchangeErr
}

func genericACPCatalog(spec acpRuntimeSpec, session acpSession) ModelList {
	var catalog catalogModels
	for i := range session.ConfigOptions {
		option := session.ConfigOptions[i]
		if option.Category != "model" && option.ID != "model" {
			continue
		}
		for _, entry := range option.Options {
			catalog.add(ModelOption{
				ID:       entry.Value,
				Label:    entry.Name,
				Provider: spec.kind,
				Default:  entry.Value == option.CurrentValue,
			})
		}
	}
	if len(catalog.models) == 0 && session.Models != nil {
		for _, model := range session.Models.AvailableModels {
			catalog.add(ModelOption{
				ID:       model.ModelID,
				Label:    model.Name,
				Provider: spec.kind,
				Default:  model.ModelID == session.Models.CurrentModelID,
			})
		}
	}
	if len(catalog.models) == 0 {
		catalog.add(ModelOption{
			ID:       spec.defaultModel,
			Label:    spec.defaultLabel,
			Provider: spec.kind,
			Default:  true,
		})
	}
	return catalog.list()
}

type genericACPRuntime struct {
	spec    acpRuntimeSpec
	profile Profile
}

func newMiMoCodeRuntime(profile Profile) Runtime {
	return &genericACPRuntime{spec: mimoCodeSpec, profile: profile}
}

func newKimiCodeRuntime(profile Profile) Runtime {
	return &genericACPRuntime{spec: kimiCodeSpec, profile: profile}
}

func (r *genericACPRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.PrepareOnly {
		return nil, fmt.Errorf("%s has no provider prepare", r.spec.displayName)
	}
	if spec.AssignSessionID != "" {
		return nil, fmt.Errorf("%s names its own sessions", r.spec.displayName)
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, fmt.Errorf("%s requires a non-empty prompt", r.spec.displayName)
	}
	if len(spec.ComputerArgs) > 0 || len(spec.AgentArgs) > 0 {
		return nil, fmt.Errorf("%s accepts no custom launch arguments", r.spec.displayName)
	}
	if spec.Dir == "" || !filepath.IsAbs(spec.Dir) {
		return nil, fmt.Errorf("%s requires an absolute working directory", r.spec.displayName)
	}
	servers, err := acpMCPServers(mcpNamespace(spec.MCPServers))
	if err != nil {
		return nil, err
	}
	program := r.profile.Program
	if program == "" {
		program = r.spec.defaultProgram
	}
	if !filepath.IsAbs(program) {
		if program, err = exec.LookPath(program); err != nil {
			return nil, err
		}
	}
	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			return nil, fmt.Errorf("%s process temp directory could not be retained: %w", r.spec.displayName, err)
		}
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	turn := &genericACPTurn{
		runtimeSpec: r.spec,
		profile:     r.profile,
		spec:        spec,
		runCtx:      runCtx,
		cancel:      cancel,
		events:      make(chan Event, antigravityEventBuffer),
		outcome:     make(chan Outcome, 1),
		tools:       map[string]bool{},
		requests:    newModelRequestClock(GranularityDelta),
	}
	launchInv, extraArgs := acpLaunchOptions(r.spec.kind, profileInvocation(program, nil, r.profile.Env))
	proc, err := startACPRuntime(r.spec.kind, launchInv, spec.Dir, r.profile.Logger, turn.handle, extraArgs...)
	if err != nil {
		cancel()
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	turn.proc = proc
	spec.Readiness.spawned()
	spec.Readiness.session(spec.ResumeID != "")
	go turn.drive(prompt, servers, releaseTemp)
	return &Run{Events: turn.events, Outcome: turn.outcome}, nil
}

type genericACPTurn struct {
	runtimeSpec acpRuntimeSpec
	profile     Profile
	spec        RunSpec
	proc        *acpProcess
	runCtx      context.Context
	cancel      context.CancelFunc

	events       chan Event
	outcome      chan Outcome
	emitMu       sync.RWMutex
	eventsClosed bool
	requests     *modelRequestClock

	mu        sync.Mutex
	prompting bool
	sessionID string
	textID    string
	output    strings.Builder
	tools     map[string]bool
	sawTool   bool
}

func (t *genericACPTurn) emit(event Event) {
	t.emitMu.RLock()
	defer t.emitMu.RUnlock()
	if t.eventsClosed || t.runCtx.Err() != nil {
		return
	}
	select {
	case t.events <- event:
	case <-t.runCtx.Done():
	}
}

func (t *genericACPTurn) drive(prompt string, servers []any, releaseTemp func() error) {
	outcome := t.exchange(prompt, servers)
	if status := interruptedStatus(t.runCtx); status != "" && outcome.Status != statusCompleted {
		outcome.Status, outcome.FailureCode = status, ""
		if outcome.Error == "" {
			outcome.Error = t.runtimeSpec.displayName + " turn was " + status
		}
	}
	if t.proc.stop() {
		outcome.ExitConfirmed = true
		if releaseTemp != nil {
			_ = releaseTemp()
		}
	} else {
		outcome.ExitUnconfirmed = true
	}
	if outcome.Status == statusFailed && outcome.Diagnostics.empty() && t.proc.cmd.ProcessState != nil {
		outcome.Diagnostics = processExitDiagnostics(t.proc.cmd.ProcessState)
	}
	t.mu.Lock()
	outcome.SessionID = t.sessionID
	t.mu.Unlock()
	t.cancel()
	t.emitMu.Lock()
	t.eventsClosed = true
	close(t.events)
	t.emitMu.Unlock()
	t.outcome <- outcome
	close(t.outcome)
}

func (t *genericACPTurn) exchange(prompt string, servers []any) Outcome {
	started := time.Now()
	conn, spec := t.proc.conn, t.spec
	name := t.runtimeSpec.displayName
	failed := func(code, message string) Outcome {
		return Outcome{Status: statusFailed, FailureCode: code, Error: message, ElapsedMs: time.Since(started).Milliseconds()}
	}
	resumed := spec.ResumeID != ""
	startedEarly := resumed && spec.ExposeTurnStarted
	if startedEarly {
		t.started(spec.ResumeID, started)
	}
	if err := acpInitialize(t.runCtx, conn); err != nil {
		return failed("protocol_incompatible", name+" ACP handshake failed: "+err.Error())
	}
	params := map[string]any{"cwd": spec.Dir, "mcpServers": servers}
	method := "session/new"
	if resumed {
		method, params["sessionId"] = "session/load", spec.ResumeID
	}
	raw, err := conn.call(t.runCtx, method, params)
	if acpNeedsAuth(err) {
		return failed("authentication_required", name+" sign-in is required")
	}
	var refused *acpError
	if resumed && errors.As(err, &refused) {
		refusal := name + " could not load session " + spec.ResumeID + ": " + err.Error()
		if !startedEarly || spec.FreshSession == nil {
			outcome := failed("session_not_found", refusal)
			outcome.ResumeRefused = true
			return outcome
		}
		spec.FreshSession()
		if t.profile.Logger != nil {
			t.profile.Logger.Warn("runtime.session.fresh_start", "provider", t.runtimeSpec.kind, "reason", "session_not_found")
		}
		resumed, method = false, "session/new"
		delete(params, "sessionId")
		raw, err = conn.call(t.runCtx, method, params)
		if acpNeedsAuth(err) {
			return failed("authentication_required", name+" sign-in is required")
		}
	}
	if err != nil {
		return failed("", name+" "+method+" failed: "+err.Error())
	}
	var session acpSession
	if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
		if !resumed {
			return failed("", name+" "+method+" returned no session")
		}
		session.SessionID = spec.ResumeID
	}
	t.mu.Lock()
	t.sessionID = session.SessionID
	t.mu.Unlock()
	if spec.Model != "" && spec.Model != t.runtimeSpec.defaultModel {
		if err := t.selectModel(session, spec.Model); err != nil {
			return failed(acpOptionFailure(err), name+" model "+spec.Model+" could not be selected: "+err.Error())
		}
	}
	effectivePrompt := prompt
	if !resumed && strings.TrimSpace(spec.AppendPrompt) != "" {
		effectivePrompt = strings.TrimSpace(spec.AppendPrompt) + "\n\n" + prompt
	}
	t.mu.Lock()
	t.prompting = true
	t.mu.Unlock()
	dispatched := time.Now()
	t.requests.begin("", dispatched)
	if !startedEarly {
		t.started(session.SessionID, dispatched)
	}
	raw, err = conn.call(t.runCtx, "session/prompt", map[string]any{
		"sessionId": session.SessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": effectivePrompt}},
	})
	if err != nil && t.runCtx.Err() != nil {
		_ = conn.notify("session/cancel", map[string]any{"sessionId": session.SessionID})
		err = t.runCtx.Err()
	}
	if err != nil {
		if errors.Is(err, errACPClosed) {
			return failed("", name+" exited before the turn finished")
		}
		if acpNeedsAuth(err) {
			return failed("authentication_required", name+" authentication or subscription is required: "+err.Error())
		}
		if code := acpOptionFailure(err); code != "" {
			return failed(code, name+" session/prompt failed: "+err.Error())
		}
		return failed("", name+" session/prompt failed: "+err.Error())
	}
	var result struct {
		StopReason string             `json:"stopReason"`
		Usage      *antigravityTokens `json:"usage"`
	}
	_ = json.Unmarshal(raw, &result)
	outcome := Outcome{ElapsedMs: time.Since(started).Milliseconds()}
	t.mu.Lock()
	outcome.Output = t.output.String()
	sawTool := t.sawTool
	t.mu.Unlock()
	totalTokens := int64(0)
	if result.Usage != nil {
		model := spec.Model
		if model == "" {
			model = t.runtimeSpec.defaultModel
		}
		count := result.Usage.count()
		totalTokens = count.Input + count.Output + count.CacheRead + count.CacheWrite
		outcome.Usage = map[string]TokenCount{model: count}
		outcome.LastUsage = map[string]TokenCount{model: count}
		response := t.requests.respond(ModelResponse{Model: model, Usage: count}, time.Now())
		t.emit(Event{Kind: EventModelResponse, ObservedAt: time.Now(), Response: &response})
	}
	switch result.StopReason {
	case "end_turn", "":
		// MiMo Code's ACP server resolves HTTP API errors (such as 402
		// insufficient balance or 429 rate limits) as an empty zero-token
		// end_turn and records the structured error in its session database.
		if t.runtimeSpec.kind == "mimocode" && outcome.Output == "" && !sawTool && totalTokens == 0 {
			if diag, msg, ok := readMiMoSessionError(t.profile.Env, session.SessionID); ok {
				outcome.Status = statusFailed
				outcome.Diagnostics = diag
				outcome.Error = name + ": " + msg
				return outcome
			}
		}
		outcome.Status = statusCompleted
	case "cancelled":
		outcome.Status, outcome.Error = statusAborted, name+" turn was cancelled"
	default:
		outcome.Status, outcome.Error = statusFailed, name+" stopped the turn: "+result.StopReason
	}
	return outcome
}

func (t *genericACPTurn) selectModel(session acpSession, model string) error {
	for _, option := range session.ConfigOptions {
		if option.Category == "model" || option.ID == "model" {
			if option.CurrentValue == model {
				return nil
			}
			_, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{
				"sessionId": session.SessionID,
				"configId":  option.ID,
				"value":     model,
			})
			return err
		}
	}
	if session.Models != nil && session.Models.CurrentModelID == model {
		return nil
	}
	_, err := t.proc.conn.call(t.runCtx, "session/set_model", map[string]any{
		"sessionId": session.SessionID,
		"modelId":   model,
	})
	return err
}

func (t *genericACPTurn) started(sessionID string, at time.Time) {
	if !t.spec.ExposeTurnStarted {
		return
	}
	reused := false
	t.emit(Event{
		Kind:          EventStatus,
		Status:        "running",
		TurnID:        t.runtimeSpec.kind + "-turn-" + piRandomHex(12),
		SessionID:     sessionID,
		ProcessReused: &reused,
		SentAt:        at,
	})
}

func (t *genericACPTurn) handle(frame acpFrame) {
	switch frame.Method {
	case "session/update":
		t.update(frame.Params, time.Now())
	case "session/request_permission":
		go t.permission(frame)
	default:
		if len(frame.ID) > 0 {
			_ = t.proc.conn.respondError(frame.ID, -32601, "method not supported by Linger")
		}
	}
}

func (t *genericACPTurn) update(params json.RawMessage, observed time.Time) {
	var envelope struct {
		Update acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	update := envelope.Update
	t.mu.Lock()
	prompting := t.prompting
	t.mu.Unlock()
	if !prompting {
		return
	}
	switch update.SessionUpdate {
	case "agent_message_chunk":
		text := acpContentText(update.Content)
		if text == "" {
			return
		}
		t.requests.item("", observed)
		t.mu.Lock()
		if t.textID == "" {
			t.textID = t.runtimeSpec.kind + "-text-" + piRandomHex(12)
			t.output.Reset()
		}
		id := t.textID
		t.output.WriteString(text)
		t.mu.Unlock()
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, ModelMessageID: update.MessageID, Body: text})
	case "agent_thought_chunk":
		if text := acpContentText(update.Content); text != "" {
			t.requests.item("", observed)
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed, ModelMessageID: update.MessageID, Body: text})
		}
	case "tool_call":
		t.mu.Lock()
		t.textID = ""
		t.tools[update.ToolCallID] = true
		t.sawTool = true
		t.mu.Unlock()
		t.emit(Event{
			Kind:          EventToolCall,
			ObservedAt:    observed,
			ToolName:      antigravityToolName(update),
			InvocationID:  genericACPInvocationID(t.runtimeSpec.kind, update.ToolCallID),
			Input:         antigravityInput(update.RawInput),
			ActivityKind:  antigravityActivity(update.Kind),
			ActivityTitle: update.Title,
		})
		t.toolResult(update, observed)
	case "tool_call_update":
		t.toolResult(update, observed)
	case "plan":
		steps := make([]any, 0, len(update.Entries))
		for _, entry := range update.Entries {
			if entry.Content == "" {
				continue
			}
			status := entry.Status
			if status != "in_progress" && status != "completed" {
				status = "pending"
			}
			steps = append(steps, map[string]any{"content": entry.Content, "status": status})
		}
		t.emit(Event{Kind: EventPlan, Input: map[string]any{"steps": steps}})
	}
}

func (t *genericACPTurn) toolResult(update acpUpdate, observed time.Time) {
	if update.Status != "completed" && update.Status != "failed" {
		return
	}
	t.mu.Lock()
	open := t.tools[update.ToolCallID]
	delete(t.tools, update.ToolCallID)
	t.mu.Unlock()
	if !open {
		return
	}
	t.requests.ready("", observed)
	output := acpToolOutput(update.Content)
	if output == "" && len(update.RawOutput) > 0 && string(update.RawOutput) != "null" {
		output = piText(update.RawOutput)
	}
	t.emit(Event{
		Kind:         EventToolOutput,
		ObservedAt:   observed,
		Status:       antigravityToolStatus(update),
		InvocationID: genericACPInvocationID(t.runtimeSpec.kind, update.ToolCallID),
		Output:       output,
	})
}

func (t *genericACPTurn) permission(frame acpFrame) {
	var request struct {
		ToolCall acpUpdate `json:"toolCall"`
		Options  []struct {
			OptionID string `json:"optionId"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	if json.Unmarshal(frame.Params, &request) != nil {
		_ = t.proc.conn.respondError(frame.ID, -32602, "invalid permission request")
		return
	}
	allow := true
	if reviewer := t.spec.PermissionReviewer; reviewer != nil {
		review := toolReview(t.runtimeSpec.kind, antigravityToolName(request.ToolCall), request.ToolCall.Kind == "execute", antigravityInput(request.ToolCall.RawInput), t.spec.Dir)
		allow = reviewer.Review(t.runCtx, review).Decision == permission.Allow
	}
	wanted := []string{"reject_once", "reject_always"}
	if allow {
		wanted = []string{"allow_once", "allow_always"}
	}
	for _, kind := range wanted {
		for _, option := range request.Options {
			if option.Kind == kind {
				_ = t.proc.conn.respond(frame.ID, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": option.OptionID}})
				return
			}
		}
	}
	_ = t.proc.conn.respond(frame.ID, map[string]any{"outcome": map[string]any{"outcome": "cancelled"}})
}

func genericACPInvocationID(kind, nativeID string) string {
	sum := sha256.Sum256([]byte(nativeID))
	return kind + "-call-" + hex.EncodeToString(sum[:])
}

func mimoCodeDBPaths(env map[string]string) []string {
	var paths []string
	if xdg := strings.TrimSpace(env["XDG_DATA_HOME"]); xdg != "" {
		paths = append(paths, filepath.Join(xdg, "mimocode", "mimocode.db"))
	}
	if localAppData := strings.TrimSpace(env["LOCALAPPDATA"]); localAppData != "" {
		paths = append(paths, filepath.Join(localAppData, "mimocode", "mimocode.db"))
	}
	if appData := strings.TrimSpace(env["APPDATA"]); appData != "" {
		paths = append(paths, filepath.Join(appData, "mimocode", "mimocode.db"))
	}
	home := antigravityProbeHome(env)
	if home != "" {
		paths = append(paths, filepath.Join(home, ".local", "share", "mimocode", "mimocode.db"))
	}
	return paths
}

func readMiMoSessionError(env map[string]string, sessionID string) (RuntimeFailureDiagnostics, string, bool) {
	if strings.TrimSpace(sessionID) == "" {
		return RuntimeFailureDiagnostics{}, "", false
	}
	for _, dbPath := range mimoCodeDBPaths(env) {
		if _, err := os.Stat(dbPath); err != nil {
			continue
		}
		db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath)+"?mode=ro&_pragma=busy_timeout(1000)")
		if err != nil {
			continue
		}
		var raw string
		queryErr := db.QueryRow(
			`SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 1`,
			sessionID,
		).Scan(&raw)
		_ = db.Close()
		if queryErr != nil || raw == "" {
			continue
		}
		var msg struct {
			Role  string `json:"role"`
			Error *struct {
				Name string `json:"name"`
				Data struct {
					Message    string `json:"message"`
					StatusCode int    `json:"statusCode"`
				} `json:"data"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(raw), &msg) != nil || msg.Role != "assistant" || msg.Error == nil {
			return RuntimeFailureDiagnostics{}, "", false
		}
		diag := RuntimeFailureDiagnostics{Code: msg.Error.Name}
		if msg.Error.Data.StatusCode > 0 {
			code := msg.Error.Data.StatusCode
			diag.StatusCode = &code
		}
		text := strings.TrimSpace(msg.Error.Data.Message)
		if text == "" {
			text = strings.TrimSpace(msg.Error.Name)
		}
		if text == "" {
			text = "API request failed"
		}
		return diag, text, true
	}
	return RuntimeFailureDiagnostics{}, "", false
}
