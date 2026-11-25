package provider

import (
	"context"
	"errors"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func probeKimiCodeAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration) runtimeProbeOutcome {
	ctx, cancel := context.WithTimeout(ctx, boundedAuthTimeout(timeout))
	defer cancel()
	probe, err := native.ProbeKimiCode(ctx, native.NewInvocation(executable, nil).WithEnvironment(environment))
	if err != nil {
		message := "Kimi Code authentication could not be verified"
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = "Kimi Code authentication check timed out"
		}
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: message}
	}
	if probe.AuthenticationRequired {
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Sign in to Kimi Code to continue"}
	}
	return runtimeProbeOutcome{Status: "ready", catalog: &probe.Models}
}

func probeMiMoCodeAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration) runtimeProbeOutcome {
	ctx, cancel := context.WithTimeout(ctx, boundedAuthTimeout(timeout))
	defer cancel()
	probe, err := native.ProbeMiMoCode(ctx, native.NewInvocation(executable, nil).WithEnvironment(environment))
	if err != nil {
		message := "MiMo Code authentication could not be verified"
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			message = "MiMo Code authentication check timed out"
		}
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: message}
	}
	if probe.AuthenticationRequired {
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Sign in to MiMo Code to continue"}
	}
	return runtimeProbeOutcome{Status: "ready", catalog: &probe.Models}
}

func acpLiveReply(ctx context.Context, runtimeType, executable string, environment map[string]string, timeout time.Duration) (string, error) {
	backend, err := native.Open(runtimeType, native.Profile{Program: executable, Env: environment})
	if err != nil {
		return "", err
	}
	run, err := backend.Start(ctx, liveCheckPrompt, native.RunSpec{Dir: environment["HOME"], Budget: timeout})
	if err != nil {
		return "", err
	}
	for range run.Events {
	}
	outcome, ok := <-run.Outcome
	if !ok {
		return "", errors.New("Runtime live check ended without a result")
	}
	if outcome.Status != "completed" {
		return "", errors.New(outcome.Error)
	}
	return outcome.Output, nil
}
