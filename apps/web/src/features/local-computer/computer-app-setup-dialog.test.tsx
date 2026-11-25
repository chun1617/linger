// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";

import { AppSetupDialog } from "./computer-app-setup-dialog";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const baseComputer: TeamHubLocalComputerPage["items"][number] = {
  active_operations: 0,
  computer_id: "computer-1",
  display_name: "My Mac",
  platform: "darwin",
  runtimes: [],
  status: "online",
  upgrade_required: false,
  workspace_grants: [],
};

describe("AppSetupDialog zero-terminal setup", () => {
  it("auto-installs kimicode and opens web OAuth without terminal commands", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        data: { runtime: "kimicode", phase: "installing" },
      })
      .mockResolvedValueOnce({
        data: {
          runtime: "kimicode",
          phase: "awaiting_oauth",
          auth_url:
            "https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH",
          user_code: "ABCD-EFGH",
        },
      });
    const get = vi
      .fn()
      .mockResolvedValueOnce({
        data: { runtime: "kimicode", phase: "installed" },
      })
      .mockResolvedValueOnce({
        data: { runtime: "kimicode", phase: "ready" },
      });

    const client = {
      api: { GET: get, POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const onClose = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client } as unknown as TeamHubRuntime}
        >
          <AppSetupDialog
            app="kimicode"
            computer={baseComputer}
            onClose={onClose}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "kimicode", action: "install" },
      }),
    );
    expect(screen.queryByText(/curl -fsSL/)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: { runtime: "kimicode", action: "login" },
      }),
    );

    const signInButton = screen.getByRole("button", {
      name: "Open Kimi Code sign-in page",
    });
    expect(signInButton).toBeVisible();
    expect(screen.getByText("ABCD-EFGH")).toBeVisible();
    fireEvent.click(signInButton);
    expect(openSpy).toHaveBeenCalledWith(
      "https://www.kimi.com/code/authorize_device?user_code=ABCD-EFGH",
      "_blank",
      "noopener,noreferrer",
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("Kimi Code is ready");
  });

  it("auto-fills provider endpoint in Your API key (BYOK) so pasting a key connects in one click", async () => {
    const post = vi.fn().mockResolvedValueOnce({
      data: { runtime: "pi", phase: "ready" },
    });
    const get = vi.fn();
    const client = {
      api: { GET: get, POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const installedPiComputer: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "pi",
          status: "authentication_required",
          version: "1.6.0",
          models: [],
        },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client } as unknown as TeamHubRuntime}
        >
          <AppSetupDialog
            app="pi"
            computer={installedPiComputer}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    // Must not auto-trigger OAuth login for Pi.
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText("Your API key (BYOK)")).toBeVisible();

    // Only pasting the API key is needed because DeepSeek base URL + protocol are prefilled.
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-deepseek-test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: {
          runtime: "pi",
          action: "configure_api_key",
          provider: "openai-chat",
          api_key: "sk-deepseek-test",
          base_url: "https://api.deepseek.com",
        },
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Pi is ready");
  });

  it("supports Custom endpoints across all protocols and auto-detects Anthropic Messages from URL", async () => {
    const post = vi.fn().mockResolvedValueOnce({
      data: { runtime: "pi", phase: "ready" },
    });
    const client = {
      api: { GET: vi.fn(), POST: post },
    } as unknown as TeamHubClient;
    const queryClient = new QueryClient();
    const installedPiComputer: TeamHubLocalComputerPage["items"][number] = {
      ...baseComputer,
      runtimes: [
        {
          type: "pi",
          status: "authentication_required",
          version: "1.6.0",
          models: [],
        },
      ],
    };

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client } as unknown as TeamHubRuntime}
        >
          <AppSetupDialog
            app="pi"
            computer={installedPiComputer}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Custom" }));

    // Pasting an Anthropic /messages URL automatically selects Anthropic Messages.
    fireEvent.change(screen.getByLabelText("API base URL"), {
      target: { value: "https://api.anthropic.com/v1/messages" },
    });
    expect(
      screen.getByRole("tab", { name: /Anthropic Messages/ }),
    ).toHaveAttribute("aria-selected", "true");

    fireEvent.change(screen.getByLabelText("Model ID (optional)"), {
      target: { value: "claude-sonnet-4-6" },
    });
    fireEvent.change(screen.getByLabelText("API key"), {
      target: { value: "sk-ant-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(post).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      expect.objectContaining({
        body: {
          runtime: "pi",
          action: "configure_api_key",
          provider: "anthropic",
          api_key: "sk-ant-key",
          base_url: "https://api.anthropic.com/v1/messages",
          model_id: "claude-sonnet-4-6",
        },
      }),
    );
  });
});
