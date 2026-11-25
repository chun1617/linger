import {
  InformationCircleIcon,
  Key01Icon,
  Link01Icon,
  Loading03Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type ByokProtocol,
  byokProtocolFor,
} from "@linger/service-kit/byok-endpoint";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AppBrandIcon } from "./computer-app-brand-icon";
import { Hint } from "./computer-hint";
import {
  appNames,
  appOrder,
  appStatus,
  appSupported,
} from "./computer-readiness";
import {
  actOnLocalComputerRuntimeSetup,
  getLocalComputerRuntimeSetup,
  isManagedSetupRuntime,
  type ManagedSetupRuntime,
  type RuntimeSetupStatus,
} from "./computer-runtime-setup-api";
import { CopyValueButton } from "./computer-setup-instructions";
import { computersMessages } from "./computers.messages";
import { useDesktopComputer } from "./desktop-computer";
import { localComputersQueryKey } from "./local-computer-queries";
import {
  installCommand,
  signInCommand,
  updateCommand,
} from "./local-runtime-commands";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const readyCloseDelayMs = 1_200;
const managedSetupPollMs = 2_000;

/**
 * Installs and signs in to one AI app on a Computer. Managed domestic runtimes
 * (MiMo Code and Kimi Code) run zero-terminal installation and browser OAuth
 * directly on the online Computer; other runtimes hand over terminal commands.
 */
export function AppSetupDialog({
  app: initialApp,
  choosable = false,
  computer,
  localModelsHref,
  onClose,
  tenantId,
}: {
  app: TeamHubLocalRuntimeType;
  /** Lets the user pick which app to set up when none is installed yet. */
  choosable?: boolean;
  computer: LocalComputer;
  localModelsHref?: string;
  onClose: () => void;
  tenantId?: string;
}) {
  const t = useT();
  const desktop = useDesktopComputer();
  const [app, setApp] = useState(initialApp);
  const [waiting, setWaiting] = useState(false);
  const [managedStatus, setManagedStatus] = useState<RuntimeSetupStatus | null>(
    null,
  );
  const [managedUnsupported, setManagedUnsupported] = useState(false);
  const status = appStatus(computer, app);
  const outdated = status === "incompatible";
  // An incompatible app reinstalls through the same install command.
  const installed =
    (status !== "not_installed" && !outdated) ||
    managedStatus?.phase === "installed" ||
    managedStatus?.phase === "awaiting_oauth" ||
    managedStatus?.phase === "completing" ||
    managedStatus?.phase === "ready";
  const ready = status === "ready" || managedStatus?.phase === "ready";
  const online = computer.status === "online";
  const name = appNames[app];
  // Only an app that becomes ready while the dialog is open closes it.
  const [readyWhenShown, setReadyWhenShown] = useState(status === "ready");
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!ready || readyWhenShown) return;
    const timer = window.setTimeout(
      () => onCloseRef.current(),
      readyCloseDelayMs,
    );
    return () => window.clearTimeout(timer);
  }, [ready, readyWhenShown]);

  const handleUnsupported = useCallback(() => {
    setManagedUnsupported(true);
  }, []);

  const useManagedSetup =
    isManagedSetupRuntime(app) &&
    Boolean(tenantId) &&
    online &&
    !managedUnsupported;
  const login = signInCommand(app, computer, desktop);
  const setup = outdated
    ? updateCommand(app, computer.platform)
    : installCommand(app, computer.platform);
  const current = ready ? null : installed ? "signIn" : "install";

  return (
    <ModalDialog
      footer={
        <>
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-xs",
              ready ? "text-app-success" : "text-muted-foreground",
            )}
            role="status"
          >
            {!online ? (
              t(computersMessages.computerOffline, {
                computer: computer.display_name,
              })
            ) : ready ? (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t(computersMessages.appReady, { app: name })}
              </>
            ) : useManagedSetup && managedStatus?.phase === "installing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.autoInstalling, {
                    app: name,
                    computer: computer.display_name,
                  })}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "awaiting_oauth" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.waitingForOAuth)}
                </span>
              </>
            ) : useManagedSetup && managedStatus?.phase === "completing" ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.completingSetup, { app: name })}
                </span>
              </>
            ) : waiting ? (
              <>
                <Icon
                  className="animate-spin motion-reduce:animate-none"
                  icon={Loading03Icon}
                  size={14}
                />
                <span className="town-shimmer-text">
                  {t(computersMessages.checkingApp, { app: name })}
                </span>
              </>
            ) : null}
          </span>
          <Button data-voice-close onClick={onClose}>
            {t(commonMessages.close)}
          </Button>
        </>
      }
      onClose={onClose}
      size="lg"
      title={
        <span className="flex flex-wrap items-center gap-2">
          <AppBrandIcon active={ready} app={app} size={16} />
          {t(
            outdated
              ? computersMessages.updateApp
              : installed
                ? computersMessages.signInToApp
                : computersMessages.setUpApp,
            { app: name },
          )}
          <Hint
            focusable
            className="text-muted-foreground/70"
            placement="bottom"
            text={t(computersMessages.setupAccountHint, {
              computer: computer.display_name,
            })}
          >
            <span className="inline-flex">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        </span>
      }
    >
      <div className="px-5 py-4">
        {choosable ? (
          <div className="mb-4 inline-flex flex-wrap rounded-full bg-muted p-0.5">
            {appOrder
              .filter((option) => appSupported(computer, option))
              .map((option) => (
                <button
                  className={cn(
                    "inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors duration-150",
                    option === app
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={option}
                  onClick={() => {
                    setApp(option);
                    setReadyWhenShown(appStatus(computer, option) === "ready");
                    setWaiting(false);
                    setManagedStatus(null);
                    setManagedUnsupported(false);
                  }}
                  type="button"
                >
                  <AppBrandIcon
                    active={appStatus(computer, option) === "ready"}
                    app={option}
                    size={14}
                  />
                  {appNames[option]}
                </button>
              ))}
          </div>
        ) : null}
        <ol className="grid grid-cols-3 gap-3">
          <VisualStep
            label={t(
              outdated
                ? computersMessages.update
                : computersMessages.stepInstall,
            )}
            number={1}
            state={installed ? "done" : "current"}
          >
            {useManagedSetup ? (
              <MiniWindow>
                {installed ? (
                  <StepTick />
                ) : (
                  <Icon
                    className="animate-spin text-muted-foreground motion-reduce:animate-none"
                    icon={Loading03Icon}
                    size={16}
                  />
                )}
                <span className="text-[11px] font-medium text-foreground">
                  {name}
                </span>
              </MiniWindow>
            ) : (
              <MiniTerminal command={setup} />
            )}
          </VisualStep>
          <VisualStep
            hint={
              app === "pi"
                ? useManagedSetup
                  ? t(computersMessages.piConnectApiKeyHint)
                  : t(computersMessages.piLoginHint)
                : t(computersMessages.signInPageHint)
            }
            label={
              app === "pi" && useManagedSetup
                ? t(computersMessages.piConnectApiKeyStep)
                : t(computersMessages.signIn)
            }
            number={2}
            state={ready ? "done" : installed ? "current" : "todo"}
          >
            {useManagedSetup ? (
              <MiniWindow>
                <AppBrandIcon active={ready} app={app} size={14} />
                <span className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-foreground">
                  {app === "pi" ? <Icon icon={Key01Icon} size={11} /> : null}
                  {app === "pi"
                    ? t(computersMessages.piConnectApiKeyStep)
                    : t(computersMessages.signIn)}
                </span>
              </MiniWindow>
            ) : (
              <div className="grid w-full justify-items-center gap-2">
                <MiniTerminal command={login} />
                <MiniWindow>
                  <AppBrandIcon active={ready} app={app} size={14} />
                  <span className="rounded-md bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-foreground">
                    {t(computersMessages.signIn)}
                  </span>
                </MiniWindow>
              </div>
            )}
          </VisualStep>
          <VisualStep
            label={t(computersMessages.ready)}
            number={3}
            state={ready ? "done" : "todo"}
          >
            <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-card pr-2.5 pl-2 text-xs shadow-outline">
              <AppBrandIcon active={ready} app={app} size={14} />
              {name}
              {ready ? <StepTick /> : null}
            </span>
          </VisualStep>
        </ol>
        {useManagedSetup && tenantId ? (
          <ManagedSetupSection
            app={app}
            computer={computer}
            initiallyInstalled={status !== "not_installed" && !outdated}
            initiallyReady={status === "ready"}
            key={`${computer.computer_id}-${app}`}
            localModelsHref={localModelsHref}
            onClose={onClose}
            onStatusChange={setManagedStatus}
            onUnsupported={handleUnsupported}
            tenantId={tenantId}
          />
        ) : current ? (
          <div className="mt-4">
            {managedUnsupported ? (
              <p className="mb-2 text-xs text-muted-foreground">
                {t(computersMessages.setupUnsupportedComputer, {
                  computer: computer.display_name,
                })}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {current === "install"
                ? t(computersMessages.pasteIntoTerminal, {
                    computer: computer.display_name,
                  })
                : t(computersMessages.runThenSignIn)}
            </p>
            <CommandLine
              command={current === "install" ? setup : login}
              onCopy={() => setWaiting(true)}
            />
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function ManagedSetupSection({
  app,
  computer,
  initiallyInstalled,
  initiallyReady,
  localModelsHref,
  onClose,
  onStatusChange,
  onUnsupported,
  tenantId,
}: {
  app: ManagedSetupRuntime;
  computer: LocalComputer;
  initiallyInstalled: boolean;
  initiallyReady: boolean;
  localModelsHref?: string;
  onClose: () => void;
  onStatusChange: (status: RuntimeSetupStatus | null) => void;
  onUnsupported: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const name = appNames[app];
  const usesApiKeySetup = app === "pi";
  const [setup, setSetup] = useState<RuntimeSetupStatus | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const codeRef = useRef<HTMLElement>(null);
  const startedRef = useRef(false);
  const autoLoginTriggeredRef = useRef(false);

  const applyStatus = useCallback(
    (next: RuntimeSetupStatus) => {
      setSetup(next);
      setRequestError(null);
      onStatusChange(next);
      if (next.phase === "ready" || next.phase === "installed") {
        void queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(tenantId),
        });
      }
    },
    [onStatusChange, queryClient, tenantId],
  );

  const handleFailure = useCallback(
    (reason: unknown) => {
      if (
        reason instanceof TeamHubError &&
        reason.code === "RUNTIME_SETUP_UNSUPPORTED"
      ) {
        onUnsupported();
        return;
      }
      setRequestError(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    },
    [onUnsupported, t],
  );

  const runAction = useCallback(
    async (action: "install" | "login") => {
      setStarting(true);
      setRequestError(null);
      try {
        const next = await actOnLocalComputerRuntimeSetup(
          client,
          tenantId,
          computer.computer_id,
          app,
          action,
        );
        applyStatus(next);
      } catch (reason) {
        handleFailure(reason);
      } finally {
        setStarting(false);
      }
    },
    [app, applyStatus, client, computer.computer_id, handleFailure, tenantId],
  );

  useEffect(() => {
    if (startedRef.current || initiallyReady) return;
    startedRef.current = true;
    if (initiallyInstalled && usesApiKeySetup) return;
    const action = initiallyInstalled ? "login" : "install";
    if (action === "login") autoLoginTriggeredRef.current = true;
    void runAction(action);
  }, [initiallyInstalled, initiallyReady, runAction, usesApiKeySetup]);

  const phase = setup?.phase;
  const shouldPoll =
    phase === "installing" ||
    phase === "awaiting_oauth" ||
    phase === "completing";

  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    const timer = window.setInterval(() => {
      void getLocalComputerRuntimeSetup(
        client,
        tenantId,
        computer.computer_id,
        app,
      )
        .then((next) => {
          if (!active) return;
          applyStatus(next);
          if (
            next.phase === "installed" &&
            !usesApiKeySetup &&
            !autoLoginTriggeredRef.current
          ) {
            autoLoginTriggeredRef.current = true;
            void runAction("login");
          }
        })
        .catch(() => undefined);
    }, managedSetupPollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [
    app,
    applyStatus,
    client,
    computer.computer_id,
    runAction,
    shouldPoll,
    tenantId,
    usesApiKeySetup,
  ]);

  if (initiallyReady || phase === "ready") {
    return null;
  }

  const isInstalledForApiKey =
    usesApiKeySetup && (initiallyInstalled || phase === "installed");
  if (isInstalledForApiKey) {
    return (
      <PiApiKeySetupPanel
        app={app}
        computerId={computer.computer_id}
        localModelsHref={localModelsHref}
        onClose={onClose}
        onReady={applyStatus}
        onUnsupported={onUnsupported}
        tenantId={tenantId}
      />
    );
  }

  const errorMessage = setup?.error?.message ?? requestError;
  if (errorMessage) {
    return (
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-xs text-app-danger">{errorMessage}</p>
        <Button
          disabled={starting}
          onClick={() => {
            const action =
              !usesApiKeySetup &&
              (initiallyInstalled ||
                phase === "installed" ||
                phase === "awaiting_oauth")
                ? "login"
                : "install";
            if (action === "login") autoLoginTriggeredRef.current = true;
            void runAction(action);
          }}
          tone="primary"
        >
          {t(computersMessages.setupRetry)}
        </Button>
      </div>
    );
  }

  if (phase === "awaiting_oauth" && setup?.auth_url) {
    const authUrl = setup.auth_url;
    return (
      <div className="mt-4 space-y-3 rounded-xl bg-muted p-4">
        <p className="text-xs text-muted-foreground">
          {t(computersMessages.oneClickOAuthHint, { app: name })}
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            onClick={() => {
              window.open(authUrl, "_blank", "noopener,noreferrer");
            }}
            tone="primary"
          >
            <Icon icon={Link01Icon} size={14} />
            {t(computersMessages.openSignInPage, { app: name })}
          </Button>
          {setup.user_code ? (
            <div className="inline-flex items-center gap-2 rounded-lg bg-card px-3 py-1.5 shadow-sm">
              <span className="text-xs text-muted-foreground">
                {t(computersMessages.deviceCodeLabel)}:
              </span>
              <code
                className="font-mono text-xs font-semibold tracking-wider text-foreground"
                ref={codeRef}
              >
                {setup.user_code}
              </code>
              <CopyValueButton
                selectionTargetRef={codeRef}
                value={setup.user_code}
              />
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="mt-4 flex items-center gap-2.5 rounded-xl bg-muted px-4 py-3 text-xs text-muted-foreground">
      <Icon
        className="animate-spin motion-reduce:animate-none"
        icon={Loading03Icon}
        size={14}
      />
      <span>
        {phase === "installed" || initiallyInstalled
          ? t(computersMessages.preparingOAuth, { app: name })
          : t(computersMessages.autoInstallHint)}
      </span>
    </div>
  );
}

type PiProviderPresetId =
  | "deepseek"
  | "openai"
  | "anthropic"
  | "openrouter"
  | "siliconflow"
  | "custom";

interface PiProviderPreset {
  readonly id: PiProviderPresetId;
  readonly label?: string;
  readonly baseUrl: string;
  readonly protocol: ByokProtocol;
  readonly keyHelpUrl?: string;
}

const piProviderPresets: readonly PiProviderPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    protocol: "openai-chat",
    keyHelpUrl: "https://platform.deepseek.com/api_keys",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    protocol: "openai-responses",
    keyHelpUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    protocol: "anthropic",
    keyHelpUrl: "https://console.anthropic.com/settings/keys",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    protocol: "openai-chat",
    keyHelpUrl: "https://openrouter.ai/keys",
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    protocol: "openai-chat",
    keyHelpUrl: "https://cloud.siliconflow.cn/account/ak",
  },
  {
    id: "custom",
    baseUrl: "",
    protocol: "openai-chat",
  },
];

const piByokProtocolOptions = [
  {
    id: "openai-chat",
    label: computersMessages.piProtocolOpenAIChat,
    suffix: "/chat/completions",
  },
  {
    id: "openai-responses",
    label: computersMessages.piProtocolOpenAIResponses,
    suffix: "/responses",
  },
  {
    id: "anthropic",
    label: computersMessages.piProtocolAnthropic,
    suffix: "/messages",
  },
] as const satisfies readonly {
  id: ByokProtocol;
  label: Message<string>;
  suffix: string;
}[];

function PiApiKeySetupPanel({
  app,
  computerId,
  localModelsHref,
  onClose,
  onReady,
  onUnsupported,
  tenantId,
}: {
  app: ManagedSetupRuntime;
  computerId: string;
  localModelsHref?: string;
  onClose: () => void;
  onReady: (status: RuntimeSetupStatus) => void;
  onUnsupported: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [presetId, setPresetId] = useState<PiProviderPresetId>("deepseek");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [protocol, setProtocol] = useState<ByokProtocol>("openai-chat");
  const [protocolPinned, setProtocolPinned] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [modelId, setModelId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const apiKeyInputId = useId();
  const baseUrlInputId = useId();
  const modelIdInputId = useId();

  const activePreset =
    piProviderPresets.find((item) => item.id === presetId) ??
    piProviderPresets[0];
  const expanded = presetId === "custom" || showAdvanced;
  const activeProtocolOption =
    piByokProtocolOptions.find((item) => item.id === protocol) ??
    piByokProtocolOptions[0];
  const canSubmit = apiKey.trim().length > 0 && baseUrl.trim().length > 0;

  const selectPreset = (preset: PiProviderPreset) => {
    setPresetId(preset.id);
    setProtocol(preset.protocol);
    setProtocolPinned(false);
    setErrorMessage(null);
    if (preset.id === "custom") {
      if (piProviderPresets.some((item) => item.baseUrl === baseUrl)) {
        setBaseUrl("");
      }
      setShowAdvanced(true);
    } else {
      setBaseUrl(preset.baseUrl);
      setModelId("");
      setShowAdvanced(false);
    }
  };

  const handleBaseUrlChange = (nextUrl: string) => {
    setBaseUrl(nextUrl);
    if (protocolPinned) return;
    const detected = byokProtocolFor(nextUrl.trim().replace(/\/+$/u, ""), "pi");
    if (detected.fromUrl) {
      setProtocol(detected.protocol);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const next = await actOnLocalComputerRuntimeSetup(
        client,
        tenantId,
        computerId,
        app,
        "configure_api_key",
        {
          provider: protocol,
          apiKey: apiKey.trim(),
          baseUrl: baseUrl.trim(),
          ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
        },
      );
      onReady(next);
    } catch (reason) {
      if (
        reason instanceof TeamHubError &&
        reason.code === "RUNTIME_SETUP_UNSUPPORTED"
      ) {
        onUnsupported();
        return;
      }
      setErrorMessage(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      className="mt-4 space-y-3 rounded-xl bg-muted p-4"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div className="space-y-1">
        <p className="text-xs font-medium text-foreground">
          {t(computersMessages.piByokHeading)}
        </p>
        <p className="text-xs text-muted-foreground">
          {t(computersMessages.piByokHint)}
        </p>
      </div>

      <div className="grid gap-1.5">
        <span className="text-xs font-medium text-foreground">
          {t(computersMessages.piProviderLabel)}
        </span>
        <div
          aria-label={t(computersMessages.piProviderLabel)}
          className="inline-flex w-fit flex-wrap rounded-full bg-background/70 p-0.5"
          role="tablist"
        >
          {piProviderPresets.map((preset) => (
            <button
              aria-selected={presetId === preset.id}
              className={cn(
                "inline-flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors duration-150",
                presetId === preset.id
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              key={preset.id}
              onClick={() => selectPreset(preset)}
              role="tab"
              type="button"
            >
              {preset.label ?? t(computersMessages.piProviderCustom)}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-2.5">
        <div className="grid gap-1">
          <div className="flex items-center justify-between gap-2">
            <label
              className="text-xs font-medium text-foreground"
              htmlFor={apiKeyInputId}
            >
              {t(computersMessages.piApiKeyLabel)}
            </label>
            {activePreset?.keyHelpUrl ? (
              <a
                className="inline-flex items-center gap-1 text-xs text-muted-foreground underline decoration-border-hover underline-offset-2 transition-colors hover:text-foreground"
                href={activePreset.keyHelpUrl}
                rel="noopener noreferrer"
                target="_blank"
              >
                <Icon icon={Link01Icon} size={12} />
                {t(computersMessages.piGetApiKey)}
              </a>
            ) : null}
          </div>
          <input
            autoComplete="off"
            className="h-9 w-full rounded-lg border border-border bg-card px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            id={apiKeyInputId}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={t(computersMessages.piApiKeyPlaceholder)}
            required
            spellCheck={false}
            type="password"
            value={apiKey}
          />
        </div>

        {presetId !== "custom" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="truncate font-mono text-[11px]">
              {t(computersMessages.piEndpointSummary, {
                url: baseUrl,
                protocol: t(activeProtocolOption.label),
              })}
            </span>
            <button
              className="shrink-0 text-xs text-muted-foreground underline decoration-border-hover underline-offset-2 transition-colors hover:text-foreground"
              onClick={() => setShowAdvanced((value) => !value)}
              type="button"
            >
              {showAdvanced
                ? t(computersMessages.piHideEndpointSettings)
                : t(computersMessages.piCustomizeEndpoint)}
            </button>
          </div>
        ) : null}

        {expanded ? (
          <div className="grid gap-2.5 rounded-lg border border-border/60 bg-background/40 p-3">
            <div className="grid gap-1">
              <span className="text-xs font-medium text-foreground">
                {t(computersMessages.piProtocolLabel)}
              </span>
              <div
                aria-label={t(computersMessages.piProtocolLabel)}
                className="inline-flex w-fit flex-wrap rounded-full bg-background/80 p-0.5"
                role="tablist"
              >
                {piByokProtocolOptions.map((option) => (
                  <button
                    aria-selected={protocol === option.id}
                    className={cn(
                      "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors duration-150",
                      protocol === option.id
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    key={option.id}
                    onClick={() => {
                      setProtocol(option.id);
                      setProtocolPinned(true);
                      setErrorMessage(null);
                    }}
                    role="tab"
                    type="button"
                  >
                    <span>{t(option.label)}</span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {option.suffix}
                    </span>
                  </button>
                ))}
              </div>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="grid gap-1" htmlFor={baseUrlInputId}>
                <span className="text-xs font-medium text-foreground">
                  {t(computersMessages.piBaseUrlLabel)}
                </span>
                <input
                  className="h-9 w-full rounded-lg border border-border bg-card px-3 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={baseUrlInputId}
                  onChange={(event) => handleBaseUrlChange(event.target.value)}
                  placeholder={
                    protocol === "anthropic"
                      ? t(computersMessages.piBaseUrlPlaceholderAnthropic)
                      : t(computersMessages.piBaseUrlPlaceholderOpenAI)
                  }
                  required
                  type="url"
                  value={baseUrl}
                />
              </label>
              <label className="grid gap-1" htmlFor={modelIdInputId}>
                <span className="text-xs font-medium text-foreground">
                  {t(computersMessages.piModelIdLabel)}
                </span>
                <input
                  className="h-9 w-full rounded-lg border border-border bg-card px-3 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={modelIdInputId}
                  onChange={(event) => setModelId(event.target.value)}
                  placeholder={t(computersMessages.piModelIdPlaceholder)}
                  type="text"
                  value={modelId}
                />
              </label>
            </div>
          </div>
        ) : null}
      </div>

      {errorMessage ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
        <Button disabled={!canSubmit || submitting} tone="primary" type="submit">
          {submitting ? (
            <>
              <Icon
                className="animate-spin motion-reduce:animate-none"
                icon={Loading03Icon}
                size={14}
              />
              {t(computersMessages.piConnecting)}
            </>
          ) : (
            t(computersMessages.piConnectSubmit)
          )}
        </Button>
        {localModelsHref ? (
          <Link
            className="text-xs text-muted-foreground underline decoration-border-hover underline-offset-2 transition-colors hover:text-foreground"
            onClick={onClose}
            to={localModelsHref}
          >
            {t(computersMessages.piOrLocalModel)}
          </Link>
        ) : null}
      </div>
    </form>
  );
}

function VisualStep({
  children,
  hint,
  label,
  number,
  state,
}: {
  children: ReactNode;
  hint?: string;
  label: string;
  number: number;
  state: "current" | "done" | "todo";
}) {
  return (
    <li className="min-w-0">
      <div
        className={cn(
          "grid h-32 place-items-center overflow-hidden rounded-xl bg-muted px-3",
          state === "current" && "shadow-[inset_0_0_0_1.5px_var(--app-ink)]",
        )}
      >
        <div
          className={cn(
            "grid w-full justify-items-center",
            state === "done" && "opacity-45",
          )}
        >
          {children}
        </div>
      </div>
      <p
        className={cn(
          "mt-2.5 flex items-center gap-2 text-sm",
          state === "current" ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-semibold",
            state === "done"
              ? "bg-app-success text-white"
              : state === "current"
                ? "bg-primary text-primary-foreground"
                : "bg-muted text-muted-foreground",
          )}
        >
          {state === "done" ? <Icon icon={Tick02Icon} size={12} /> : number}
        </span>
        {label}
        {hint ? (
          <Hint focusable text={hint}>
            <span className="inline-flex text-muted-foreground/60">
              <Icon icon={InformationCircleIcon} size={14} />
            </span>
          </Hint>
        ) : null}
      </p>
    </li>
  );
}

function MiniTerminal({ command }: { command: string }) {
  return (
    <div className="w-full overflow-hidden rounded-lg bg-card shadow-sm">
      <WindowDots />
      <code className="block truncate px-2.5 pt-0.5 pb-2 text-[12px] text-foreground">
        <span className="text-muted-foreground">$ </span>
        {command}
      </code>
    </div>
  );
}

function MiniWindow({ children }: { children: ReactNode }) {
  return (
    <div className="w-3/4 overflow-hidden rounded-lg bg-card shadow-sm">
      <WindowDots />
      <div className="flex flex-col items-center gap-1.5 px-2 pt-0.5 pb-2.5">
        {children}
      </div>
    </div>
  );
}

function WindowDots() {
  return (
    <span aria-hidden className="flex h-4 items-center gap-1 px-2">
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
      <span className="size-1.5 rounded-full bg-border-hover" />
    </span>
  );
}

function StepTick() {
  return (
    <span className="flex size-3.5 items-center justify-center rounded-full bg-app-success text-white">
      <Icon icon={Tick02Icon} size={10} />
    </span>
  );
}

/** A command with its copy button; `onCopy` lets a step start waiting. */
export function CommandLine({
  command,
  onCopy,
}: {
  command: string;
  onCopy?: () => void;
}) {
  const commandRef = useRef<HTMLElement>(null);
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-2 rounded-lg bg-muted px-3 py-1.5"
      onClickCapture={onCopy}
    >
      <code
        className="workspace-scrollbar min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground"
        ref={commandRef}
      >
        {command}
      </code>
      <CopyValueButton selectionTargetRef={commandRef} value={command} />
    </div>
  );
}
