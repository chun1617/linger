package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// RuntimeSetupManager installs managed local runtimes and drives their browser
// OAuth login or API key configuration flows on this Computer.
type RuntimeSetupManager interface {
	Act(ctx context.Context, runtimeKind, action string) (wire.RuntimeSetupStatus, error)
	ConfigureAPIKey(ctx context.Context, runtimeKind string, input runtimesetup.APIKeyConfig) (wire.RuntimeSetupStatus, error)
	Close()
}

func (d *Daemon) handleRuntimeSetupCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityRuntimeSetup
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid runtime setup command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid runtime setup command expiry")
	}
	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityRuntimeSetupFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindRuntimeSetup,
			Runtime:         request.Runtime,
			Action:          request.Action,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityRuntimeSetupFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("RUNTIME_SETUP_FORBIDDEN", "This Computer does not belong to the owner", false)
	case !expiresAt.After(time.Now()):
		return sendFailed("RUNTIME_SETUP_TIMEOUT", "The runtime setup request expired; try again", true)
	case !d.runtimeEnabled(request.Runtime):
		return sendFailed("RUNTIME_NOT_ENABLED", "This AI runtime is not enabled on this Computer", false)
	case d.runtimeSetup == nil:
		return sendFailed("RUNTIME_SETUP_UNSUPPORTED", "This Computer cannot run one-click runtime setup", false)
	}

	commandCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()
	var (
		status wire.RuntimeSetupStatus
		actErr error
	)
	if request.Action == "configure_api_key" {
		status, actErr = d.runtimeSetup.ConfigureAPIKey(commandCtx, request.Runtime, runtimesetup.APIKeyConfig{
			Provider: request.Provider,
			APIKey:   request.APIKey,
			BaseURL:  request.BaseURL,
			ModelID:  request.ModelID,
		})
	} else {
		status, actErr = d.runtimeSetup.Act(commandCtx, request.Runtime, request.Action)
	}
	if actErr != nil {
		var typed *runtimesetup.SetupError
		if errors.As(actErr, &typed) {
			return sendFailed(typed.Code, typed.Message, typed.Retryable)
		}
		slog.Warn("runtime_setup.command_failed", "runtime", request.Runtime, "action", request.Action, "error", actErr)
		return sendFailed("RUNTIME_SETUP_FAILED", "Could not complete the runtime setup step on this Computer", true)
	}

	frame := wire.CapabilityRuntimeSetupSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindRuntimeSetup,
		Runtime:         request.Runtime,
		Action:          request.Action,
		Status:          status,
		Outcome:         wire.OutcomeSucceeded,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityRuntimeSetupSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}
