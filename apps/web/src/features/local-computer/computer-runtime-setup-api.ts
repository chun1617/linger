import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type ManagedSetupRuntime = components["schemas"]["ManagedSetupRuntime"];
export type RuntimeSetupAction = components["schemas"]["RuntimeSetupAction"];
export type RuntimeSetupStatus = components["schemas"]["RuntimeSetupStatus"];

export function isManagedSetupRuntime(
  runtime: TeamHubLocalRuntimeType,
): runtime is ManagedSetupRuntime {
  return (
    runtime === "codex" ||
    runtime === "claude" ||
    runtime === "pi" ||
    runtime === "antigravity" ||
    runtime === "mimocode" ||
    runtime === "kimicode"
  );
}

export function getLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtimeType: ManagedSetupRuntime,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.GET(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup/{runtimeType}",
      {
        params: { path: { tenantId, computerId, runtimeType } },
        signal,
      },
    ),
  );
}

export interface RuntimeSetupActionOptions {
  readonly provider?: string;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly modelId?: string;
}

export function actOnLocalComputerRuntimeSetup(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtime: ManagedSetupRuntime,
  action: RuntimeSetupAction,
  options?: RuntimeSetupActionOptions,
  signal?: AbortSignal,
): Promise<RuntimeSetupStatus> {
  return teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/runtime-setup",
      {
        params: { path: { tenantId, computerId } },
        body: {
          runtime,
          action,
          ...(options?.provider ? { provider: options.provider } : {}),
          ...(options?.apiKey ? { api_key: options.apiKey } : {}),
          ...(options?.baseUrl ? { base_url: options.baseUrl } : {}),
          ...(options?.modelId ? { model_id: options.modelId } : {}),
        },
        signal,
      },
    ),
  );
}
