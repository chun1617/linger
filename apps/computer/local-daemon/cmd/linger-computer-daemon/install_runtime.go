package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
)

// runInstallRuntime executes the single authoritative runtime installer shared
// with Settings -> Computers -> Harness -> Add, so Desktop first-run setup
// never duplicates shell commands or environment handling.
func runInstallRuntime(ctx context.Context, args []string, environment map[string]string) error {
	flags := flag.NewFlagSet("install-runtime", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var runtimeKind string
	flags.StringVar(&runtimeKind, "runtime", "", "runtime type to install")
	if err := flags.Parse(args); err != nil {
		return fmt.Errorf("invalid install-runtime arguments: %w", err)
	}
	if flags.NArg() != 0 {
		return errors.New("install-runtime does not accept positional arguments")
	}
	runtimeKind = strings.TrimSpace(runtimeKind)
	if runtimeKind == "" {
		return errors.New("install-runtime requires --runtime <type>")
	}
	return runtimesetup.Install(ctx, runtimeKind, environment)
}
