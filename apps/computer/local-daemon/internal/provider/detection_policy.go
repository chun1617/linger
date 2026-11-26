package provider

import (
	"context"
	"time"
)

// runtimeDetectionPolicy decides how discovery checks each Runtime. The Daemon
// and the CLI's setup and doctor share this one implementation.
type runtimeDetectionPolicy struct {
	// authenticationProbe asks the Runtime who is signed in. Nil means this
	// Runtime has no way to tell us, and readiness rests on protocol alone.
	authenticationProbe func(context.Context, string, map[string]string, time.Duration, string) runtimeProbeOutcome
	// authenticationBeforeProtocol reaches the authentication verdict first and
	// returns it without a handshake. Claude answers out of band, so a signed-out
	// CLI is reported as needing a login rather than as an incompatible
	// protocol; Codex reads the account inside the app-server session it has
	// already opened, so its handshake necessarily comes first.
	authenticationBeforeProtocol bool
	// authenticationRefresh re-probes authentication on the periodic refresh
	// without repeating discovery.
	authenticationRefresh bool
}

func withoutTempBase(probe func(context.Context, string, map[string]string, time.Duration) runtimeProbeOutcome) func(context.Context, string, map[string]string, time.Duration, string) runtimeProbeOutcome {
	return func(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, _ string) runtimeProbeOutcome {
		return probe(ctx, executable, environment, timeout)
	}
}

var runtimeDetectionPolicies = map[string]runtimeDetectionPolicy{
	"codex": {
		authenticationProbe:   withoutTempBase(probeCodexAuthentication),
		authenticationRefresh: true,
	},
	"claude": {
		authenticationProbe:          withoutTempBase(probeClaudeAuthentication),
		authenticationBeforeProtocol: true,
		authenticationRefresh:        true,
	},
	"pi":          {authenticationProbe: withoutTempBase(probePiAuthentication), authenticationRefresh: true},
	"antigravity": {authenticationProbe: probeAntigravityAuthentication, authenticationRefresh: true},
}
