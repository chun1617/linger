import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";
import { rename } from "node:fs/promises";
import {
  atomicPrivate,
  composeProject,
  privateDirectory,
} from "@linger/local-installation/instance";

import { CredentialStore } from "./computer-credential.js";
import { EnrollmentModule } from "./enrollment.js";
import {
  LOCAL_INSTANCE,
  LOCAL_STEPS,
  LocalServerModule,
  MIN_MACOS,
  anotherMeMissing,
  changeOwnerPassword,
  checkLocation,
  computerNotOnline,
  followHttps,
  formatInstallJobFailure,
  hasNativePostgres,
  InstallerApi,
  installLocation,
  legacyMigrationResult,
  parseSetCookie,
  LocalServerUnverifiedError,
  PasswordChangeError,
  proveLocalServer,
  RUNTIME_LOOKUP_HINT_MS,
  RUNTIME_LOOKUP_LIMIT_MS,
  SignInRejectedError,
  signInFailure,
  signInWithPassword,
  type LocalServerIdentity,
  type LocalServerOptions,
} from "./local-server.js";
import type { SetupCommandRunner } from "./setup-sources.js";
import { localIdentityProof } from "@linger/local-installation/account";
import * as fsRetry from "@linger/local-installation/fs-retry";
import { ensureLocalmodelsTool } from "@linger/local-installation/localmodels-tool";
import * as nativeProcess from "@linger/local-installation/native-process";
import * as teamhubBinaries from "@linger/local-installation/teamhub-binaries";
import * as verifiedStamps from "@linger/local-installation/verified-stamps";
import * as windowsPrivate from "@linger/local-installation/windows-private";
import type { DesktopConfig } from "./config.js";
import { EventBus, type ModuleContext } from "./modules.js";
import {
  fixtureNode,
  silentLog,
  stubModule,
  tempDirectory,
  testHost,
  waitForInstaller,
} from "./test-support.js";

// These tests unpack source archives with real tar and run the installer stub
// in real subprocesses, which can exceed 1s under CI load on any host (and
// take longer on Windows).
const isWindowsHost = process.platform === "win32";
vi.setConfig({ testTimeout: isWindowsHost ? 20_000 : 15_000 });

// Fake timers that still advance with real time, for the installer stub's
// subprocess; AbortSignal.timeout runs on them too, since the native one
// uses a timer outside Vitest's fake clock.
const fakeClock = () => {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: ["setTimeout", "clearTimeout", "Date"],
  });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  return () => {
    timeout.mockRestore();
    vi.useRealTimers();
  };
};

// Prints what the real installer prints and writes its private launcher.
const FAKE_INSTALLER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = args[args.indexOf("--home") + 1];
if (args.includes("--user-keys")) {
  const changes = JSON.parse(fs.readFileSync(0, "utf8"));
  fs.writeFileSync(path.join(home, "keys-args.json"), JSON.stringify(args));
  // As the installer reports a folder the ACL program refused.
  if (Object.values(changes).includes("refused")) {
    process.stdout.write(JSON.stringify({ error: "Windows private path validation failed", refusal: { code: "WINDOWS_PRIVATE_PATH_UNSAFE", reason: "UNSAFE_PARENT_ACCESS" } }) + "\n");
    process.exit(1);
  }
  if (Object.values(changes).includes("bad")) {
    process.stdout.write(JSON.stringify({ error: "COMPOSIO_API_KEY is not a valid key" }) + "\n");
    process.exit(1);
  }
  const directory = path.join(home, "instances", "desktop");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "user.env");
  const saved = { ...(fs.existsSync(file) ? require("node:util").parseEnv(fs.readFileSync(file, "utf8")) : {}), ...changes };
  const names = Object.keys(saved).filter((name) => saved[name]);
  fs.writeFileSync(file, names.map((name) => name + "=" + saved[name] + "\n").join(""));
  process.stdout.write(JSON.stringify({ saved: names }) + "\n");
  process.exit(0);
}
if (args.includes("--stop-local-models")) {
  // The quit's stop of the local models; its output goes to a log file.
  fs.writeFileSync(path.join(home, "stop-local-models.json"), JSON.stringify({ args, runAsNode: process.env.ELECTRON_RUN_AS_NODE }));
  process.stdout.write(JSON.stringify({ failed: [] }) + "\n");
  process.exit(0);
}
if (args.includes("--migrate")) {
  // Converts every legacy instance record, except a "desktop" that
  // migrate-skips holds back.
  const holds = fs.existsSync(path.join(home, "migrate-skips"));
  const instances = path.join(home, "instances");
  for (const name of fs.existsSync(instances) ? fs.readdirSync(instances) : []) {
    if (holds && name === "desktop") continue;
    const file = path.join(instances, name, "instance.json");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...record, project: record.project.replace(/^simplex-/, "linger-") }));
  }
  const skipped = holds ? [{ instance: "desktop", reason: "Its Computer is running 1 task(s)." }] : [];
  process.stdout.write(JSON.stringify({ skipped }) + "\n");
  process.exit(0);
}
if (args.includes("--check-byok")) {
  const byok = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (byok.modelId === "unreachable") {
    process.stdout.write(JSON.stringify({ ok: false, code: "BYOK_UNREACHABLE", message: "Could not reach https://byok.example/v1/responses (URLError)." }) + "\n");
    process.exit(1);
  }
  fs.mkdirSync(path.join(home, "installer"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "installer", "byok-env.json"),
    JSON.stringify({
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
    }),
  );
  process.stdout.write(JSON.stringify({ ok: true, protocol: "openai-responses", url: "https://byok.example/v1/responses", modelId: "m" }) + "\n");
  process.exit(0);
}
if (args.includes("--inspect")) {
  const target = args.includes("--inspect-target") ? args[args.indexOf("--inspect-target") + 1] : home;
  fs.mkdirSync(path.join(home, "runtime", "localmodels", "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "runtime", "inspect-args.json"), JSON.stringify(args));
  fs.writeFileSync(
    path.join(home, "runtime", "inspect-env.json"),
    JSON.stringify({
      PATH: process.env.PATH,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
    }),
  );
  const hardware = { totalMemoryBytes: 64 * 1024 ** 3, diskFreeBytes: 200 * 1024 ** 3, gpus: [{ name: "RTX 4090" }] };
  const eligible = !fs.existsSync(path.join(target, "small-computer"));
  const modelFile = path.join(target, "inspect-model");
  const modelName = fs.existsSync(path.join(target, "unnamed-model"))
    ? ""
    : fs.existsSync(modelFile)
      ? fs.readFileSync(modelFile, "utf8").trim()
      : "qwen3-8b";
  const estimate = eligible
    ? { model: modelName, downloadBytes: 6 * 1024 ** 3, diskBytes: 8 * 1024 ** 3, memoryBytes: 12 * 1024 ** 3 }
    : { model: "", downloadBytes: null, diskBytes: null, memoryBytes: null };
  if (fs.existsSync(path.join(home, "tool-download"))) {
    // The first check downloads the localmodels tool, counted before the report.
    process.stdout.write(JSON.stringify({ event: "download", completed: 5, total: 10 }) + "\n");
    while (!fs.existsSync(path.join(home, "tool-ready")))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (fs.existsSync(path.join(target, "check-fails"))) {
    // A failed check names its cause on stderr and prints null.
    process.stderr.write("The check failed: Unsupported or changed Codex provider configuration\n");
    process.stdout.write("null\n");
    process.exit(1);
  }
  process.stderr.write("Checked this computer in 1.5s.\n");
  const portBlocked = fs.existsSync(path.join(target, "port-in-use"));
  const oldDriver = !portBlocked && fs.existsSync(path.join(target, "old-driver"));
  const lowMemory = eligible && !portBlocked && !oldDriver && fs.existsSync(path.join(target, "low-memory"));
  const reasons = portBlocked
    ? [{ code: "gateway-port-in-use", message: "Gateway port 8080 is held by another process." }]
    : oldDriver
    ? [
        {
          code: "cuda-driver-update-required",
          message: "Driver 535.98 supports CUDA 12.1; requires CUDA >= 12.4.",
          detectedCudaVersion: "12.1",
          requiredCudaVersion: "12.4",
          driverVersion: "535.98",
        },
        {
          code: "cuda-driver-version-unknown",
          message: "Could not read driver CUDA version.",
          detectedCudaVersion: "invalid prose",
          requiredCudaVersion: "12.4",
          driverVersion: "[N/A]",
        },
      ]
    : eligible
    ? lowMemory
      ? [{ code: "free-memory-required", message: "Close other programs before installing.", freeBytes: 2899102924, requiredBytes: 13689304433 }]
      : []
    : [{ code: "facts-unavailable", message: "nvidia-smi was not found" }];
  // With the plan priced on capacity or temporarily blocked, the installer recommends a runtime.
  const recommendation = eligible && !lowMemory && !oldDriver && !portBlocked ? "local-models" : "codex";
  const local = {
    eligible: eligible && !lowMemory && !oldDriver && !portBlocked,
    state: portBlocked || oldDriver || lowMemory ? "blocked-now" : eligible ? "ready" : "unavailable",
    ...(lowMemory ? { basis: "capacity", memory: { ramAvailableBytes: 2899102924, ramRequiredBytes: 13689304433 } } : {}),
  };
  const finalEstimate = oldDriver || portBlocked ? { model: "", downloadBytes: null, diskBytes: null, memoryBytes: null } : estimate;
  // The model library's name for the plan, when a test asks for one.
  const libraryFile = path.join(target, "library-model");
  const libraryModel = fs.existsSync(libraryFile) ? fs.readFileSync(libraryFile, "utf8").trim() : undefined;
  process.stdout.write(JSON.stringify({ hardware, localModels: { ...local, reasons, estimate: finalEstimate, ...(libraryModel ? { libraryModel } : {}) }, recommendation }) + "\n");
  process.exit(0);
}
fs.mkdirSync(path.join(home, "installer"), { recursive: true });
fs.writeFileSync(path.join(home, "installer", "args.json"), JSON.stringify(args));
if (args.includes("--resume")) {
  fs.writeFileSync(
    path.join(home, "installer", "resume-env.json"),
    JSON.stringify({
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      PGHOST: process.env.PGHOST,
      LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
    }),
  );
  const code = fs.existsSync(path.join(home, "resume-fails")) ? 1 : 0;
  const runtimeFile = path.join(home, "resume-runtime.json");
  const runtime = fs.existsSync(runtimeFile) ? JSON.parse(fs.readFileSync(runtimeFile, "utf8")) : undefined;
  // The folder the services serve from: the one asked for, unless they
  // were left running on another (resume-serving names it).
  const repo = args[args.indexOf("--source-repo") + 1];
  const servingFile = path.join(home, "resume-serving");
  const source = fs.existsSync(servingFile) ? fs.readFileSync(servingFile, "utf8") : fs.existsSync(repo) ? fs.realpathSync(repo) : repo;
  // resume-fails may hold the failed outcome's message and details.
  const failure = code ? fs.readFileSync(path.join(home, "resume-fails"), "utf8").trim() : "";
  // resume-origin names the origin the installer moved the services to.
  const originFile = path.join(home, "resume-origin");
  const origin = fs.existsSync(originFile) ? fs.readFileSync(originFile, "utf8") : "http://localhost:3000";
  const outcome = failure ? JSON.parse(failure) : { message: code ? "Native teamhub stopped" : "ok", details: { source, origin } };
  // resume-timings.json holds the outcome's runtimeLookupTimings.
  const timingsFile = path.join(home, "resume-timings.json");
  const runtimeLookupTimings = fs.existsSync(timingsFile) ? JSON.parse(fs.readFileSync(timingsFile, "utf8")) : undefined;
  process.stdout.write("noise\n" + JSON.stringify({ code, ...outcome, ...(runtime ? { runtime } : {}), ...(runtimeLookupTimings ? { runtimeLookupTimings } : {}) }) + "\n");
  process.exit(code);
}
if (fs.existsSync(path.join(home, "start-refused"))) {
  // As the installer stops when the ACL program refuses its home.
  process.stdout.write(JSON.stringify({ startFailure: { code: "WINDOWS_PRIVATE_PATH_UNSAFE", reason: "UNSAFE_OWNER" } }) + "\n");
  process.stderr.write("Installer could not start (WINDOWS_PRIVATE_PATH_UNSAFE): Windows private path validation failed\n");
  process.exit(1);
}
// serve-stderr holds what the serving installer writes to stderr.
fs.writeFileSync(
  path.join(home, "installer", "server-env.json"),
  JSON.stringify({
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    XAI_API_KEY: process.env.XAI_API_KEY,
    NODE_OPTIONS: process.env.NODE_OPTIONS,
    PGHOST: process.env.PGHOST,
    LINGER_COMPUTER_DAEMON: process.env.LINGER_COMPUTER_DAEMON,
  }),
);
const serveStderr = path.join(home, "serve-stderr");
if (fs.existsSync(serveStderr)) process.stderr.write(fs.readFileSync(serveStderr, "utf8"));
const origin = "http://127.0.0.1:4321";
fs.writeFileSync(
  path.join(home, "installer", "launch.html"),
  '<meta http-equiv="refresh" content="0;url=' + origin + '/#token=abc&amp;x">',
);
process.stdout.write("Installer is running at " + origin + "\n");
`;

const sourceArchive = (root: string, variant?: string) => {
  const tree = path.join(root, "tree", "linger-1.0.0", "scripts");
  mkdirSync(tree, { recursive: true });
  writeFileSync(path.join(tree, "source-native.mjs"), "");
  writeFileSync(
    path.join(path.dirname(tree), "package.json"),
    JSON.stringify(
      variant ? { name: "linger", version: variant } : { name: "linger" },
    ),
  );
  const file = path.join(root, "linger.tar.gz");
  execFileSync("tar", [
    "-czf",
    file,
    "-C",
    path.join(root, "tree"),
    "linger-1.0.0",
  ]);
  const bytes = readFileSync(file);
  return {
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

// A source package an earlier app unpacked into `directory`, named `name`.
const unpackedSource = (directory: string, name = "linger") => {
  mkdirSync(path.join(directory, "scripts"), { recursive: true });
  writeFileSync(path.join(directory, "scripts/source-native.mjs"), "");
  writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name }));
};

// An instance record an earlier Simplex app wrote under `home`.
const legacyInstance = (home: string, name = "desktop") => {
  mkdirSync(path.join(home, "instances", name), { recursive: true });
  writeFileSync(
    path.join(home, "instances", name, "instance.json"),
    JSON.stringify({ mode: "source-native", project: `simplex-${name}-1` }),
  );
};
const instanceProject = (home: string, name = "desktop") =>
  (
    JSON.parse(
      readFileSync(path.join(home, "instances", name, "instance.json"), "utf8"),
    ) as { project: string }
  ).project;

const DONE = {
  state: "waiting_user",
  errorCode: "RUNTIME_AUTH_REQUIRED",
  origin: "http://localhost:3000",
};

// The installer's local API: a session, then one job that runs to the end;
// a retried job runs to DONE.
const installerApi = (
  jobs: Record<string, unknown>[] = [],
  finish: Record<string, unknown> | Record<string, unknown>[] = DONE,
  setup: Response = Response.json({ recommendation: "local-models" }),
  running: Record<string, unknown> | Record<string, unknown>[] = {
    state: "running",
    stage: "images",
  },
  // Whether the instance's login exists before a job is created.
  installed = true,
) => {
  const finishes = Array.isArray(finish) ? finish : [finish];
  const updates = [running].flat();
  const created: unknown[] = [];
  const retried: unknown[] = [];
  const canceled: string[] = [];
  // The runtime the installation set up and its sign-in; tests change them.
  // The installer answers runtime lookups once `lookup` settles, as its
  // one lookup per instance ends; `asked` counts the requests.
  const runtime: {
    setupChoice: string;
    environment: Record<string, string>;
    login: Record<string, unknown>;
    logins: unknown[];
    lookup: Promise<void>;
    asked: number;
  } = {
    setupChoice: "claude",
    environment: {
      LINGER_CLAUDE_PATH: "/home/me/.linger/runtime/claude/claude",
      CLAUDE_CONFIG_DIR: "/home/me/.claude",
    },
    login: { state: "ready" },
    logins: [],
    lookup: Promise.resolve(),
    asked: 0,
  };
  let polls = 0;
  const job = (fields: Record<string, unknown>) => ({
    id: "job",
    instance: LOCAL_INSTANCE,
    createdAt: "2026-11-03T00:00:00Z",
    stages: [
      { id: "images", state: "running", progress: { completed: 1, total: 2 } },
    ],
    ...fields,
  });
  const handle = async (url: URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (headers.get("origin") !== url.origin)
      return Response.json({ message: "origin" }, { status: 403 });
    if (url.pathname === "/api/session") {
      expect(JSON.parse(String(init.body))).toEqual({ token: "abc" });
      return new Response("{}", {
        headers: {
          "set-cookie": "linger_installer_session=s1; Path=/api; HttpOnly",
        },
      });
    }
    if (headers.get("cookie") !== "linger_installer_session=s1")
      return Response.json({ message: "session" }, { status: 401 });
    if (url.pathname === "/api/setup") return setup.clone();
    if (url.pathname === "/api/jobs" && init.method === "POST") {
      created.push(JSON.parse(String(init.body)));
      return Response.json(job({ state: "queued" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs") return Response.json({ items: jobs });
    if (url.pathname === "/api/jobs/job/cancel" && init.method === "POST") {
      canceled.push("job");
      return Response.json(job({ state: "canceled" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs/job/retry" && init.method === "POST") {
      retried.push(JSON.parse(String(init.body)));
      polls = 0;
      return Response.json(job({ state: "queued" }), { status: 202 });
    }
    if (url.pathname === "/api/jobs/job")
      return Response.json(
        job(
          ++polls <= updates.length
            ? updates[polls - 1]!
            : (finishes[retried.length] ?? DONE),
        ),
      );
    if (url.pathname === `/api/instances/${LOCAL_INSTANCE}/login`)
      return !installed && created.length === 0
        ? Response.json(
            {
              code: "INSTANCE_NOT_FOUND",
              message: "Instance or login information not found.",
            },
            { status: 404 },
          )
        : Response.json({
            email: "owner@linger.local",
            password: "pw",
            origin: "http://localhost:3000",
          });
    if (url.pathname === `/api/instances/${LOCAL_INSTANCE}/runtime`) {
      runtime.asked++;
      const { signal } = init;
      await new Promise<void>((resolve, reject) => {
        const stop = () => reject(signal!.reason);
        if (signal?.aborted) stop();
        signal?.addEventListener("abort", stop, { once: true });
        void runtime.lookup.then(resolve);
      });
      return Response.json({
        setupChoice: runtime.setupChoice,
        environment: runtime.environment,
      });
    }
    if (url.pathname === "/api/runtime-login" && init.method === "DELETE") {
      runtime.logins.push("cancel");
      runtime.login = { state: "idle" };
      return Response.json(runtime.login);
    }
    if (url.pathname === "/api/runtime-login" && init.method === "POST") {
      runtime.logins.push(JSON.parse(String(init.body)));
      return Response.json(runtime.login);
    }
    if (url.pathname === "/api/runtime-login") {
      expect(url.searchParams.get("instance")).toBe(LOCAL_INSTANCE);
      return Response.json(runtime.login);
    }
    return new Response(null, { status: 404 });
  };
  return { handle, created, retried, canceled, runtime };
};

const TEAMHUB = "http://127.0.0.1:4100";
const APP_VERSION = "0.17.0";
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const server = (origin: string): LocalServerIdentity => ({
  origin,
  teamhub: TEAMHUB,
  key: KEY,
});

const fixture = (
  overrides:
    | Partial<LocalServerOptions>
    | ((home: string) => Partial<LocalServerOptions>) = {},
  config: Partial<DesktopConfig> = {},
  prepare: (home: string) => void = () => {},
  api = installerApi(),
  root = tempDirectory(),
) => {
  const home = path.join(root, "home");
  const installerDirectory = path.join(root, "installer");
  mkdirSync(installerDirectory);
  // The module runs installer.js as CommonJS-compatible script.
  writeFileSync(path.join(installerDirectory, "installer.js"), FAKE_INSTALLER);
  writeFileSync(
    path.join(installerDirectory, "package.json"),
    '{"type":"commonjs"}',
  );
  // The publisher's PostgreSQL for this computer, which Native needs.
  const target = typeof overrides === "function" ? {} : overrides;
  const platform = target.platform ?? "linux";
  const arch = target.arch ?? "x64";
  writeFileSync(
    path.join(installerDirectory, "distribution.json"),
    JSON.stringify({
      platform,
      arch,
      nativeSources: [{ target: `${platform}-${arch}` }],
    }),
  );
  const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
  mkdirSync(path.join(node, "bin"), { recursive: true });
  fixtureNode(path.join(node, "bin", "node"));
  prepare(home);
  const setServer = vi.fn(() => true);
  const showUpdating = vi.fn();
  const bus = new EventBus();
  const showStarting = vi.fn();
  const showStartFailed = vi.fn();
  const loadServer = vi.fn();
  const enroll = vi.fn(async () => {});
  const unenroll = vi.fn(async () => {});
  const syncLocalGatewayUrl = vi.fn(() => false);
  let context: ModuleContext | undefined;
  const signIn = vi.fn(async () => {});
  // The installed server proves itself unless a test says otherwise.
  const proveServer = vi.fn(async (_server: LocalServerIdentity) => {});
  const options = typeof overrides === "function" ? overrides(home) : overrides;
  const download = options.fetch;
  const fetcher = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === "http://127.0.0.1:4321"
      ? api.handle(url, init)
      : download!(input, init);
  }) as typeof fetch;
  const module = new LocalServerModule({
    home,
    version: APP_VERSION,
    installerDirectory,
    platform: "linux",
    arch: "x64",
    pollMs: 10,
    freeBytes: 1,
    signIn,
    serverIdentity: async (_home, origin) => ({
      origin,
      teamhub: TEAMHUB,
      key: KEY,
    }),
    proveServer,
    ...options,
    fetch: fetcher,
  });
  const host = testHost(
    [
      {
        ...stubModule("WindowManager"),
        setServer,
        showUpdating,
        showStarting,
        showStartFailed,
        loadServer,
        prewarmAssets: vi.fn(async () => {}),
        preloadAuthenticated: vi.fn(),
      } as never,
      {
        ...stubModule("Enrollment"),
        enroll,
        unenroll,
        syncLocalGatewayUrl,
        start: async (ctx: ModuleContext) => {
          context = ctx;
        },
      } as never,
      module,
    ],
    config,
    bus,
  );
  return {
    root,
    home,
    module,
    host,
    setServer,
    showUpdating,
    showStarting,
    showStartFailed,
    loadServer,
    bus,
    enroll,
    unenroll,
    syncLocalGatewayUrl,
    config: () => context!.config.get(),
    signIn,
    proveServer,
    api,
  };
};

const installerArgs = (home: string) =>
  JSON.parse(
    readFileSync(path.join(home, "installer", "args.json"), "utf8"),
  ) as string[];

const inspectArgs = (home: string) =>
  JSON.parse(
    readFileSync(path.join(home, "runtime", "inspect-args.json"), "utf8"),
  ) as string[];

// A developer's linger checkout (LINGER_CHECKOUT) in the home folder.
const withCheckout = (home: string) => ({ checkout: path.join(home, "src") });
const checkout = (home: string) => {
  mkdirSync(path.join(home, "src", "scripts"), { recursive: true });
  writeFileSync(path.join(home, "src", "scripts/source-native.mjs"), "");
};

// A Mac checkout install; the fixture's distribution is for Linux.
const macCheckout = (home: string) => {
  checkout(home);
  writeFileSync(
    path.join(path.dirname(home), "installer", "distribution.json"),
    JSON.stringify({
      platform: "darwin",
      arch: "arm64",
      nativeSources: [{ target: "darwin-arm64" }],
    }),
  );
};

describe("LocalServerModule", () => {
  it("is offered only where native source mode runs", () => {
    const { module } = fixture({
      platform: "win32",
      arch: "arm64",
      checkout: "/src",
    });
    expect(module.status()).toMatchObject({
      available: false,
      phase: "idle",
    });
    expect(fixture({ checkout: "/src" }).module.status().available).toBe(true);
    expect(
      fixture({
        platform: "win32",
        arch: "x64",
        checkout: "/src",
      }).module.status().available,
    ).toBe(true);
    // Without the source package or a checkout there is nothing to install.
    expect(fixture().module.status().available).toBe(false);
  });

  it("offers Native only with PostgreSQL for this computer", async () => {
    const directory = tempDirectory();
    const write = (value: unknown) =>
      writeFileSync(
        path.join(directory, "distribution.json"),
        JSON.stringify(value),
      );
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(false);
    write({ platform: "linux", arch: "x64", nativeSources: [] });
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(false);
    write({
      platform: "linux",
      arch: "x64",
      nativeSources: [{ target: "linux-x64" }],
    });
    expect(hasNativePostgres(directory, "linux-x64", {})).toBe(true);
    // A distribution for another computer does not count.
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(false);
    // A developer's own sources replace the distribution's.
    expect(
      hasNativePostgres(directory, "linux-x64", {
        LINGER_NATIVE_DEPENDENCIES_JSON: "[]",
      }),
    ).toBe(false);
    expect(
      hasNativePostgres(directory, "win32-x64", {
        LINGER_NATIVE_DEPENDENCIES_JSON: '[{"target":"win32-x64"}]',
      }),
    ).toBe(true);
    // Windows gets Native as soon as its distribution pins PostgreSQL.
    write({
      platform: "win32",
      arch: "x64",
      nativeSources: [{ target: "win32-x64" }],
    });
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(true);
    // The Windows build bundles it beside the installer; it must be there.
    const bundled = { target: "win32-x64", file: "native/postgres.tar.gz" };
    write({ platform: "win32", arch: "x64", nativeSources: [bundled] });
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(false);
    mkdirSync(path.join(directory, "native"));
    writeFileSync(path.join(directory, bundled.file), "archive");
    expect(hasNativePostgres(directory, "win32-x64", {})).toBe(true);
    expect(fixture(withCheckout, {}, checkout).module.status().available).toBe(
      true,
    );
  });

  it("is not offered where the build has no PostgreSQL for this computer", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      writeFileSync(
        path.join(path.dirname(home), "installer", "distribution.json"),
        JSON.stringify({ platform: "linux", arch: "x64", nativeSources: [] }),
      );
    });
    await f.host.start();
    expect(f.module.status().available).toBe(false);
    await expect(f.module.begin()).rejects.toThrow(/not supported/);
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });

  it("refuses an older macOS before it runs the installer", async () => {
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "darwin",
        arch: "arm64",
        macosVersion: () => "13.2",
      }),
      {},
      macCheckout,
    );
    await f.host.start();
    expect(f.module.status().available).toBe(true);
    await expect(f.module.begin()).rejects.toThrow(
      "Linger needs macOS 14.0 or later. This Mac runs macOS 13.2. Update macOS in System Settings > General > Software Update, then try again.",
    );
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      step: "prepare",
    });
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
    // From the minimum on, the installer runs.
    const current = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "darwin",
        arch: "arm64",
        macosVersion: () => "14.0",
      }),
      {},
      macCheckout,
    );
    await current.host.start();
    await current.module.begin().catch(() => undefined);
    expect(existsSync(path.join(current.home, "installer", "args.json"))).toBe(
      true,
    );
    await current.host.stop("quit");
    // macOS refuses to open the app on an older system too.
    const packaging = readFileSync(
      path.join(import.meta.dirname, "../../packaging/mac/package.py"),
      "utf8",
    );
    expect(packaging).toContain(`MINIMUM_MACOS = "${MIN_MACOS}"`);
    expect(packaging).toContain("LSMinimumSystemVersion=MINIMUM_MACOS");
  });

  it("uses the runtime returned by the completed install without another lookup", async () => {
    const runtime = {
      setupChoice: "pi",
      environment: { LINGER_PI_PATH: "/managed/pi" },
    };
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      runtime,
    });
    const lookup = vi.spyOn(InstallerApi.prototype, "runtime");
    try {
      const f = fixture(withCheckout, {}, checkout, api);
      await f.host.start();
      await f.module.begin();
      expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
        runtime.environment,
      );
      expect(lookup).not.toHaveBeenCalled();
      await f.host.stop("quit");
    } finally {
      lookup.mockRestore();
    }
  });

  it("installs from the pinned source, signs in and connects this computer", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://github.com/linger.tar.gz")
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/linger.tar.gz" },
        });
      return new Response(archive.bytes);
    });
    const f = fixture({
      sourceArchive: {
        url: "https://github.com/linger.tar.gz",
        sha256: archive.sha256,
      },
      fetch: fetcher as typeof fetch,
    });
    await f.host.start();
    const progress: number[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      progress.push(f.module.status().progress),
    );
    await f.module.begin();
    // The source comes over the network, so downloading shows as a step;
    // the runtime is signed in already, so signing in does not.
    expect(f.module.status().steps).toEqual(
      LOCAL_STEPS.filter((step) => step !== "signin"),
    );
    expect(f.module.status().signIn).toBeUndefined();
    expect(f.api.runtime.logins).toEqual([]);
    // The Computer daemon runs the runtime the installer set up.
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
      f.api.runtime.environment,
    );

    const args = installerArgs(f.home);
    const repo = args[args.indexOf("--source-repo") + 1]!;
    expect(repo.startsWith(path.join(f.home, "desktop", "source"))).toBe(true);
    expect(readFileSync(path.join(repo, "scripts/source-native.mjs"))).toEqual(
      Buffer.alloc(0),
    );
    expect(args).toEqual(
      expect.arrayContaining(["--external-computer", "--no-open"]),
    );
    expect(args[args.indexOf("--instance") + 1]).toBe(LOCAL_INSTANCE);
    expect(f.api.created).toEqual([
      {
        instance: LOCAL_INSTANCE,
        setupChoice: "pi",
      },
    ]);
    expect(f.signIn).toHaveBeenCalledWith(
      server("http://localhost:3000"),
      "owner@linger.local",
      "pw",
    );
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      undefined,
      { reason: "local_ready" },
    );
    expect(f.enroll).toHaveBeenCalled();
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      progress: 1,
      origin: "http://localhost:3000",
    });
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await f.host.stop("quit");
  });

  it("asks for the runtime sign-in when there is none and goes on once signed in", async () => {
    // The desktop connects the Computer itself, so the job succeeds and
    // only its runtime stage waits for the sign-in.
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "codex",
      origin: "http://localhost:3000",
      stages: [
        { id: "runtime", state: "waiting_user" },
        { id: "computer", state: "skipped" },
      ],
    });
    const requests = vi.spyOn(api, "handle");
    const lookups = () =>
      requests.mock.calls.filter(([url]) => url.pathname.endsWith("/runtime"));
    api.runtime.setupChoice = "codex";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async () => {});
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() => expect(f.module.status().step).toBe("signin"));
    expect(lookups()).toHaveLength(0);
    expect(f.module.status()).toMatchObject({
      phase: "installing",
      message: "Sign in to Codex",
      signIn: { runtime: "codex", state: "required" },
    });
    expect(f.module.status().steps).toContain("signin");
    expect(f.enroll).not.toHaveBeenCalled();

    // The runtime's own login runs in the installer. On Linux, Codex's
    // browser login leaves its page to this app, which opens it once.
    const oauth =
      "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=x";
    api.runtime.login = { state: "waiting_user", url: oauth };
    await f.module.startSignIn();
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE, method: "browser" },
    ]);
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "waiting_user",
      url: oauth,
    });
    await waitForInstaller(() => expect(openExternal).toHaveBeenCalledTimes(1));
    expect(openExternal).toHaveBeenCalledWith(oauth);

    // A code for another device instead; its page opens too.
    api.runtime.login = {
      state: "waiting_user",
      url: "https://auth.openai.com/codex/device",
      deviceCode: "ABCD-1234",
    };
    await f.module.startSignIn(undefined, true);
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "waiting_user",
      url: "https://auth.openai.com/codex/device",
      deviceCode: "ABCD-1234",
    });
    await waitForInstaller(() => expect(openExternal).toHaveBeenCalledTimes(2));
    expect(openExternal).toHaveBeenLastCalledWith(
      "https://auth.openai.com/codex/device",
    );

    // Claude Code's page shows a code to paste back.
    await f.module.startSignIn("pasted-code");
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE, method: "browser" },
      { instance: LOCAL_INSTANCE, method: "device" },
      { instance: LOCAL_INSTANCE, code: "pasted-code" },
    ]);

    // Signing in finishes in the browser; the next check sees it.
    api.runtime.login = { state: "ready" };
    await done;
    expect(lookups()).toHaveLength(1);
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      signIn: { runtime: "codex", state: "signed_in" },
    });
    expect(f.module.status().steps).toContain("signin");
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(f.enroll).toHaveBeenCalled();
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(
      api.runtime.environment,
    );
    await f.host.stop("quit");
  });

  it("leaves the browser to the runtime, and cancels and retries its login", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      stages: [{ id: "runtime", state: "waiting_user" }],
    });
    api.runtime.setupChoice = "claude";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async () => {});
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "claude",
        state: "required",
      }),
    );

    // Claude Code opens the browser on its own callback page; the link it
    // prints is the paste-code fallback, so nothing opens it here.
    const fallback = {
      state: "waiting_user" as const,
      url: "https://claude.com/cai/oauth/authorize?state=x",
      acceptsCode: true,
    };
    api.runtime.login = fallback;
    await f.module.startSignIn();
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      ...fallback,
    });
    expect(openExternal).not.toHaveBeenCalled();
    // "Open browser again" opens it on request.
    await f.module.openSignInPage();
    expect(openExternal).toHaveBeenCalledWith(fallback.url);

    await f.module.cancelSignIn();
    expect(api.runtime.logins).toEqual([
      { instance: LOCAL_INSTANCE },
      "cancel",
    ]);
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      state: "required",
    });

    // The login ends without a sign-in: the failure stays until a retry.
    api.runtime.login = {
      state: "failed",
      message: "Sign-in was not completed.",
    };
    await f.module.startSignIn();
    api.runtime.login = { state: "idle" };
    await delay(30);
    expect(f.module.status().signIn).toEqual({
      runtime: "claude",
      state: "failed",
      message: "Sign-in was not completed.",
    });

    api.runtime.login = fallback;
    await f.module.startSignIn();
    expect(f.module.status().signIn?.state).toBe("waiting_user");
    api.runtime.login = { state: "ready" };
    await done;
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      signIn: { runtime: "claude", state: "signed_in" },
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    await f.host.stop("quit");
  });

  it("says when no browser opens, and why a sign-in ended", async () => {
    const api = installerApi([], {
      state: "succeeded",
      origin: "http://localhost:3000",
      stages: [{ id: "runtime", state: "waiting_user" }],
    });
    api.runtime.setupChoice = "codex";
    api.runtime.login = { state: "idle" };
    const openExternal = vi.fn(async (_url: string): Promise<void> => {
      throw new Error("xdg-open exited with 3");
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), openExternal, signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn?.state).toBe("required"),
    );
    const login = {
      state: "waiting_user" as const,
      url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=x",
    };
    api.runtime.login = login;
    await f.module.startSignIn();
    // No browser opened: the step says so, and the next checks keep it.
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "codex",
        ...login,
        browserFailed: true,
      }),
    );
    await delay(30);
    expect(f.module.status().signIn?.browserFailed).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(1);
    // Opening it by hand works now.
    openExternal.mockResolvedValueOnce(undefined);
    await f.module.openSignInPage();
    expect(f.module.status().signIn).toEqual({ runtime: "codex", ...login });

    // The installer says why it ended; the step keeps the reason.
    api.runtime.login = {
      state: "failed",
      reason: "timed_out",
      message: "Sign-in timed out. Retry or sign in later.",
    };
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "codex",
        state: "failed",
        reason: "timed_out",
        message: "Sign-in timed out. Retry or sign in later.",
      }),
    );
    api.runtime.login = { state: "idle" };
    await delay(30);
    expect(f.module.status().signIn?.reason).toBe("timed_out");

    api.runtime.login = { state: "ready" };
    await done;
    expect(f.module.status().signIn).toEqual({
      runtime: "codex",
      state: "signed_in",
    });
    await f.host.stop("quit");
  });

  it("names the runtime Auto chose, and installs another one instead", async () => {
    // Auto resolves to the local model, which runs on Pi.
    const api = installerApi();
    api.runtime.setupChoice = "local-models";
    api.runtime.login = {
      state: "failed",
      message: "Native browser sign-in is unavailable for this runtime.",
    };
    const f = fixture(
      (home) => ({ ...withCheckout(home), signInPollMs: 5 }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    const done = f.module.begin();
    await waitForInstaller(() =>
      expect(f.module.status().signIn).toEqual({
        runtime: "pi",
        state: "failed",
        message: "Native browser sign-in is unavailable for this runtime.",
      }),
    );
    expect(f.module.status().message).toBe("Sign in to Pi");

    api.runtime.setupChoice = "codex";
    api.runtime.environment = { LINGER_CODEX_PATH: "/opt/codex/codex" };
    api.runtime.login = { state: "ready" };
    f.module.switchRuntime("codex");
    await done;
    expect(f.api.created).toEqual([
      { instance: LOCAL_INSTANCE, setupChoice: "pi" },
      { instance: LOCAL_INSTANCE, setupChoice: "codex" },
    ]);
    expect(f.module.status().phase).toBe("ready");
    // Signed in already, so the step went away with the old runtime.
    expect(f.module.status().signIn).toBeUndefined();
    expect(f.module.status().steps).not.toContain("signin");
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual({
      LINGER_CODEX_PATH: "/opt/codex/codex",
    });
    expect(f.host.ctx.config.get().preferredRuntime).toBe("codex");
    await f.host.stop("quit");
  });

  it("unpacks the published dependency store into the source, or goes on without it", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const store = path.join(root, "deps", "pnpm-store", "v11");
    mkdirSync(store, { recursive: true });
    writeFileSync(path.join(store, "index"), "packages");
    const bundleFile = path.join(root, "deps.tar.gz");
    execFileSync("tar", [
      "-czf",
      bundleFile,
      "-C",
      path.join(root, "deps"),
      "pnpm-store",
    ]);
    const bundle = readFileSync(bundleFile);
    for (const available of [true, false]) {
      const fetcher = vi.fn(async (input: string | URL | Request) =>
        String(input).endsWith("/deps.tar.gz")
          ? available
            ? new Response(bundle)
            : new Response("missing", { status: 404 })
          : new Response(archive.bytes),
      );
      const f = fixture({
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        sourceDependencies: {
          url: "https://cdn.example/deps.tar.gz",
          sha256: createHash("sha256").update(bundle).digest("hex"),
        },
        fetch: fetcher as typeof fetch,
      });
      await f.host.start();
      await f.module.begin();
      const args = installerArgs(f.home);
      const repo = args[args.indexOf("--source-repo") + 1]!;
      const index = path.join(repo, ".linger-runtime/pnpm-store/v11/index");
      expect(existsSync(index)).toBe(available);
      if (available) expect(readFileSync(index, "utf8")).toBe("packages");
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("downloads the source package from a mirror when its host fails", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const hosts: string[] = [];
    const f = fixture({
      sourceArchive: {
        url: "https://github.com/linger.tar.gz",
        mirrors: ["https://mirror.example/linger.tar.gz"],
        sha256: archive.sha256,
      },
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        hosts.push(url.host);
        return url.host === "github.com"
          ? new Response("unavailable", { status: 503 })
          : new Response(archive.bytes);
      }) as typeof fetch,
    });
    await f.host.start();
    await f.module.begin();
    expect(hosts[0]).toBe("github.com");
    expect(hosts.at(-1)).toBe("mirror.example");
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("keeps only the running version's source and then the new one's", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    let during: string[] = [];
    const f = fixture({
      sourceArchive: {
        url: "https://cdn.example/linger.tar.gz",
        sha256: archive.sha256,
      },
      fetch: (async () => {
        during = readdirSync(sources);
        return new Response(archive.bytes);
      }) as typeof fetch,
    });
    const sources = path.join(f.home, "desktop", "source");
    for (const old of ["older", "running"])
      mkdirSync(path.join(sources, old, "node_modules"), { recursive: true });
    writeFileSync(
      path.join(f.home, "desktop", "local-server.json"),
      JSON.stringify({
        home: f.home,
        repo: path.join(sources, "running"),
        origin: "http://localhost:3000",
      }),
    );
    await f.host.start();
    await f.module.begin();
    const current = archive.sha256.slice(0, 16);
    // The download comes after the older version is gone.
    expect(during).toEqual(["running"]);
    expect(readdirSync(sources)).toEqual([current]);
    await f.host.stop("quit");
  });

  it("opens the app once the Another Me and the starter agents are there", async () => {
    const polls = { anotherMe: 0, rooms: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        // The server answers {} until it has created the Another Me.
        return Response.json(
          ++polls.anotherMe < 3 ? {} : { agent_actor_id: "actor_anotherme_1" },
        );
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({
          items: ++polls.rooms < 2 ? [] : [{ name: "Getting Started" }],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
      }),
      {},
      checkout,
    );
    await f.host.start();
    const seen: { step: string; message: string }[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      const { step, message } = f.module.status();
      seen.push({ step, message });
    });
    await f.module.begin();
    expect(seen).toContainEqual({
      step: "agents",
      message: "Preparing your Another Me…",
    });
    expect(polls).toEqual({ anotherMe: 4, rooms: 2 });
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("says what the server is missing when the Another Me never comes", async () => {
    const server = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({});
      if (url.pathname === "/v0/tenants/t1/local-computers")
        return Response.json({
          items: [
            {
              computer_id: "cmp_1",
              status: "online",
              workspace_grants: [{ mode: "workspace-write" }],
              runtimes: [
                { type: "claude", status: "not_installed", models: [] },
                { type: "codex", status: "authentication_required" },
              ],
            },
          ],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        agentsTimeoutMs: 0,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow(
      "No signed-in AI runtime is reported by this computer. It found Claude Code: not found on this computer; Codex: not signed in.",
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("stops waiting once the Computer service cannot start", async () => {
    const polls = { anotherMe: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls.anotherMe += 1;
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const setup = f.module.begin();
    await waitForInstaller(() => expect(polls.anotherMe).toBeGreaterThan(0));
    f.host.ctx.bus.emit(
      "computer.failed",
      "read Computer config: private path grants access to another user (S-1-5-11)",
    );
    await expect(setup).rejects.toThrow(
      "The Computer service on this computer cannot start: read Computer config: private path grants access to another user (S-1-5-11). computer-daemon.log in the logs has details.",
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("stops waiting immediately when the Computer daemon reports an identity conflict", async () => {
    const polls = { anotherMe: 0 };
    const server = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me") {
        polls.anotherMe += 1;
        return Response.json({});
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const setup = f.module.begin();
    await waitForInstaller(() => expect(polls.anotherMe).toBeGreaterThan(0));
    f.host.ctx.bus.emit("computer.connection", "identity_conflict");
    await expect(setup).rejects.toThrow(
      /already connected to another Computer registration/,
    );
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("waits for the enrolled Computer to report online before finishing setup", async () => {
    let computerPolls = 0;
    const server = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers") {
        computerPolls += 1;
        return Response.json({
          items: [
            {
              computer_id: "cmp_1",
              status: computerPolls < 3 ? "offline" : "online",
            },
          ],
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: server,
        sessionCookie: async () => "session=s",
        pollMs: 1,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await f.host.start();
    const messages: string[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      messages.push(f.module.status().message);
    });
    await f.module.begin();
    expect(computerPolls).toBe(3);
    expect(messages).toContain("Connecting this computer…");
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");

    // On timeout while offline, it reports the Computer is offline instead
    // of claiming Another Me is missing.
    const offlineServer = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/v0/me")
        return Response.json({ actors: [{ kind: "human", tenant_id: "t1" }] });
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers")
        return Response.json({
          items: [{ computer_id: "cmp_1", status: "offline" }],
        });
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const offline = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: offlineServer,
        sessionCookie: async () => "session=s",
        agentsTimeoutMs: 0,
      }),
      { computerId: "cmp_1" },
      checkout,
    );
    await offline.host.start();
    await expect(offline.module.begin()).rejects.toThrow(
      computerNotOnline({ status: "offline" }),
    );
    await offline.host.stop("quit");
  });

  it("rejects a source package with the wrong digest", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture({
      sourceArchive: {
        url: "https://example.com/linger.tar.gz",
        sha256: "0".repeat(64),
      },
      fetch: (async () => new Response(archive.bytes)) as typeof fetch,
    });
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow();
    // The failure stays on the step it happened in.
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      step: "download",
    });
    expect(f.signIn).not.toHaveBeenCalled();
  });

  it("installs from the source package bundled in the app", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const bundled = (sha256: string) =>
      new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        sourceArchive: { file: "source/linger.tar.gz", sha256 },
        signIn: f.signIn,
      });
    const damaged = bundled("0".repeat(64));
    await expect(damaged.begin()).rejects.toThrow(
      "The bundled linger.tar.gz is damaged",
    );
    // The installer stops after the source is in place; only the source matters.
    await bundled(archive.sha256)
      .begin()
      .catch(() => undefined);
    const args = installerArgs(f.home);
    const repo = args[args.indexOf("--source-repo") + 1]!;
    expect(existsSync(path.join(repo, "scripts/source-native.mjs"))).toBe(true);
  });

  it("hands Native the TeamHub binaries built from its source package", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const binaries = path.join(
      f.root,
      "installer",
      "native",
      "teamhub-linux-x64",
    );
    mkdirSync(binaries, { recursive: true });
    const manifest = (sourceArchiveSha256: string) =>
      writeFileSync(
        path.join(binaries, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256,
          goVersion: "1.26.5",
          binaries: Object.fromEntries(
            ["teamhub", "migrate", "account"].map((command) => {
              writeFileSync(path.join(binaries, command), command);
              return [
                command,
                {
                  file: command,
                  sha256: createHash("sha256").update(command).digest("hex"),
                  bytes: command.length,
                },
              ];
            }),
          ),
        }),
      );
    const install = async () => {
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const args = installerArgs(f.home);
      return path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/prebuilt",
      );
    };
    // Binaries of another source package stay out; Native compiles.
    manifest("0".repeat(64));
    const prebuilt = await install();
    expect(existsSync(prebuilt)).toBe(false);
    manifest(archive.sha256);
    await install();
    expect(readFileSync(path.join(prebuilt, "migrate"), "utf8")).toBe(
      "migrate",
    );
    expect(existsSync(path.join(prebuilt, "manifest.json"))).toBe(true);
  });

  it("unpacks the services built from its source package into the source", async () => {
    const f = fixture();
    const archive = sourceArchive(f.root);
    mkdirSync(path.join(f.root, "installer", "source"));
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archive.bytes,
    );
    const bundle = path.join(
      f.root,
      "installer",
      "native",
      "runtime-linux-x64",
    );
    const tree = path.join(f.root, "runtime-tree", "runtime");
    mkdirSync(tree, { recursive: true });
    writeFileSync(
      path.join(tree, "files.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archive.sha256,
        files: {},
      }),
    );
    mkdirSync(bundle, { recursive: true });
    writeFileSync(
      path.join(bundle, "runtime.tar.zst"),
      zstdCompressSync(
        execFileSync("tar", ["-cf", "-", "-C", path.dirname(tree), "runtime"]),
      ),
    );
    const runtimeSha256 = createHash("sha256")
      .update(readFileSync(path.join(bundle, "runtime.tar.zst")))
      .digest("hex");
    const manifest = (sourceArchiveSha256: string, sha256 = runtimeSha256) =>
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256,
          archive: { file: "runtime.tar.zst", sha256, bytes: 1 },
        }),
      );
    const install = async (glibcVersion = "2.35") => {
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        glibcVersion,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const args = installerArgs(f.home);
      return path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/offline",
      );
    };
    // Services of another source package, or a damaged archive, stay out;
    // Native installs the source's packages instead.
    manifest("0".repeat(64));
    const offline = await install();
    expect(existsSync(offline)).toBe(false);
    manifest(archive.sha256, "0".repeat(64));
    await install();
    expect(existsSync(offline)).toBe(false);
    manifest(archive.sha256);
    // Their native packages need glibc 2.35, like the PostgreSQL build.
    await install("2.31");
    expect(existsSync(offline)).toBe(false);
    await install();
    expect(
      JSON.parse(readFileSync(path.join(offline, "files.json"), "utf8")),
    ).toMatchObject({
      target: "linux-x64",
      sourceArchiveSha256: archive.sha256,
    });
    // The installer checks an unpacked runtime by size, not by hashing it.
    expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
    // It unpacks in place, with no folder to rename after.
    expect(existsSync(`${offline}.partial`)).toBe(false);
    // An unpacking that stopped partway has no record and is done again.
    rmSync(path.join(offline, "verified.json"));
    writeFileSync(path.join(offline, "leftover"), "");
    await install();
    expect(existsSync(path.join(offline, "leftover"))).toBe(false);
    expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
  });

  it("fails explicitly instead of falling back to source builds for a minimal 8-file offline skeleton", async () => {
    const f = fixture();
    const skeletonRoot = path.join(f.root, "skeleton-tree", "linger-1.0.0");
    mkdirSync(path.join(skeletonRoot, "apps", "teamhub"), { recursive: true });
    mkdirSync(path.join(skeletonRoot, "scripts"), { recursive: true });
    writeFileSync(path.join(skeletonRoot, ".env.example"), "");
    writeFileSync(
      path.join(skeletonRoot, "apps", "teamhub", "go.mod"),
      "module example.com/teamhub\n",
    );
    writeFileSync(
      path.join(skeletonRoot, "package.json"),
      JSON.stringify({ name: "linger" }),
    );
    writeFileSync(
      path.join(skeletonRoot, "scripts", "env-inventory.json"),
      JSON.stringify({ variables: [] }),
    );
    writeFileSync(path.join(skeletonRoot, "scripts", "local-defaults.env"), "");
    writeFileSync(
      path.join(skeletonRoot, "scripts", "replace-process.mjs"),
      "",
    );
    writeFileSync(path.join(skeletonRoot, "scripts", "source-native.mjs"), "");
    writeFileSync(path.join(skeletonRoot, "scripts", "with-local-env.mjs"), "");

    const archiveFile = path.join(f.root, "skeleton-linger.tar.gz");
    execFileSync("tar", [
      "-czf",
      archiveFile,
      "-C",
      path.join(f.root, "skeleton-tree"),
      "linger-1.0.0",
    ]);
    const archiveBytes = readFileSync(archiveFile);
    const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

    mkdirSync(path.join(f.root, "installer", "source"), { recursive: true });
    writeFileSync(
      path.join(f.root, "installer", "source", "linger.tar.gz"),
      archiveBytes,
    );

    const runtimeBundle = path.join(
      f.root,
      "installer",
      "native",
      "runtime-linux-x64",
    );
    const runtimeTree = path.join(f.root, "skeleton-runtime-tree", "runtime");
    mkdirSync(runtimeTree, { recursive: true });
    writeFileSync(
      path.join(runtimeTree, "files.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archiveSha,
        files: {},
      }),
    );
    mkdirSync(runtimeBundle, { recursive: true });
    writeFileSync(
      path.join(runtimeBundle, "runtime.tar.zst"),
      zstdCompressSync(
        execFileSync("tar", [
          "-cf",
          "-",
          "-C",
          path.dirname(runtimeTree),
          "runtime",
        ]),
      ),
    );
    const runtimeSha = createHash("sha256")
      .update(readFileSync(path.join(runtimeBundle, "runtime.tar.zst")))
      .digest("hex");
    const writeRuntimeManifest = (sha256 = runtimeSha) =>
      writeFileSync(
        path.join(runtimeBundle, "manifest.json"),
        JSON.stringify({
          target: "linux-x64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: archiveSha,
          archive: { file: "runtime.tar.zst", sha256, bytes: 1 },
        }),
      );

    const runInstall = (glibcVersion = "2.35") =>
      new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: path.join(f.root, "installer"),
        platform: "linux",
        arch: "x64",
        glibcVersion,
        sourceArchive: { file: "source/linger.tar.gz", sha256: archiveSha },
        signIn: f.signIn,
      }).begin();

    // 1. Linux glibc older than 2.35 fails explicitly instead of skipping silently.
    writeRuntimeManifest();
    await expect(runInstall("2.31")).rejects.toThrow(
      "Linger requires Linux with glibc 2.35 or later (detected 2.31) because this release uses prebuilt offline services.",
    );

    // 2. Damaged offline runtime archive fails explicitly instead of falling back.
    writeRuntimeManifest("0".repeat(64));
    await expect(runInstall("2.35")).rejects.toThrow(
      /The bundled offline Linger services could not be unpacked or verified \(.*\)\. Reinstall Linger to restore them\./,
    );

    // 3. Damaged TeamHub binaries fail explicitly instead of falling back to Go compilation.
    const teamhubBundle = path.join(
      f.root,
      "installer",
      "native",
      "teamhub-linux-x64",
    );
    mkdirSync(teamhubBundle, { recursive: true });
    writeFileSync(
      path.join(teamhubBundle, "manifest.json"),
      JSON.stringify({
        target: "linux-x64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: "0".repeat(64),
        goVersion: "1.26.5",
        binaries: {},
      }),
    );
    await expect(runInstall("2.35")).rejects.toThrow(
      /The bundled TeamHub binaries could not be verified \(.*\)\. Reinstall Linger to restore them\./,
    );
  });

  it(
    "copies the services and Node.js a Mac build bundles as folders",
    async () => {
      const node = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(node(home), { recursive: true, force: true }),
      );
      const installer = path.join(f.root, "installer");
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(path.join(bundle, "runtime", "web"), { recursive: true });
      mkdirSync(path.join(bundle, "node", "bin"), { recursive: true });
      const files = JSON.stringify({
        target: "darwin-arm64",
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: archive.sha256,
        files: {},
      });
      writeFileSync(path.join(bundle, "runtime", "files.json"), files);
      writeFileSync(path.join(bundle, "runtime", "web", "static-host.mjs"), "");
      // The signed binary; here the Node.js running the tests.
      fixtureNode(path.join(bundle, "node", "bin", "node"));
      const sha256 = (data: string | Buffer) =>
        createHash("sha256").update(data).digest("hex");
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: archive.sha256,
          layout: "directory",
          directory: { file: "runtime/files.json", sha256: sha256(files) },
          node: {
            version: NODE_RUNTIME_VERSION,
            file: "node/bin/node",
            sha256: sha256(readFileSync(process.execPath)),
          },
        }),
      );
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      expect(sha256(readFileSync(path.join(node(f.home), "bin", "node")))).toBe(
        sha256(readFileSync(process.execPath)),
      );
      const args = installerArgs(f.home);
      const offline = path.join(
        args[args.indexOf("--source-repo") + 1]!,
        ".simplexai-runtime/offline",
      );
      expect(readFileSync(path.join(offline, "files.json"), "utf8")).toBe(
        files,
      );
      expect(existsSync(path.join(offline, "web", "static-host.mjs"))).toBe(
        true,
      );
      expect(existsSync(`${offline}.partial`)).toBe(false);
    },
    isWindowsHost ? 40_000 : 15_000,
  );

  it("reuses the shared Computer tools Node.js on Windows and macOS without network downloads", async () => {
    const sha256 = (data: string | Buffer) =>
      createHash("sha256").update(data).digest("hex");

    // Windows: copies resources/runtime/bin/node.exe into <home>/desktop/node/v<version>/node.exe.
    {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(f.root, "resources");
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(path.join(installer, "installer.js"), "process.exit(0);\n");
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node.exe");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      const nodeBytes = Buffer.from("MZ-fake-windows-node-binary");
      writeFileSync(sharedNode, nodeBytes);

      const bundle = path.join(installer, "native", "runtime-win32-x64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "win32-x64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "archive",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node.exe",
            sha256: sha256(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      const fetchMock = vi.fn(async () => {
        throw new Error("unexpected network download");
      }) as unknown as typeof fetch;

      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        bundledNodePath: sharedNode,
        platform: "win32",
        arch: "x64",
        freeBytes: 1,
        checkPrivateLocation: async () => {},
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
        fetch: fetchMock,
      })
        .begin()
        .catch(() => undefined);

      const copied = path.join(nodeDir(f.home), "node.exe");
      expect(existsSync(copied)).toBe(true);
      expect(readFileSync(copied)).toEqual(nodeBytes);
      expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    }

    // macOS: resolves fallback <resources>/runtime/bin/node when bundledNodePath is omitted.
    {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(
        f.root,
        "Linger.app",
        "Contents",
        "Resources",
      );
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(
        path.join(installer, "installer.js"),
        readFileSync(path.join(f.root, "installer", "installer.js")),
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      fixtureNode(sharedNode);
      const nodeBytes = readFileSync(sharedNode);

      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "directory",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node",
            sha256: sha256(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      const fetchedUrls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        fetchedUrls.push(String(input));
        throw new Error("unexpected network download");
      }) as unknown as typeof fetch;

      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
        fetch: fetchMock,
      })
        .begin()
        .catch(() => undefined);

      const copied = path.join(nodeDir(f.home), "bin", "node");
      expect(existsSync(copied)).toBe(true);
      expect(sha256(readFileSync(copied))).toBe(sha256(nodeBytes));
      expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
      expect(fetchedUrls.some((url) => url.includes("node-v"))).toBe(false);
    }
  });

  it("falls back to downloading Node.js when the shared binary is missing or fails checksum", async () => {
    for (const mode of ["missing", "tampered"] as const) {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const warn = vi.spyOn(silentLog, "warn");
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const installer = path.join(f.root, "installer");
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
      const sharedNode = path.join(f.root, "shared", "node.exe");
      if (mode === "tampered") {
        mkdirSync(path.dirname(sharedNode), { recursive: true });
        writeFileSync(sharedNode, "corrupted-bytes");
      }
      const bundle = path.join(installer, "native", "runtime-win32-x64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "win32-x64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "archive",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node.exe",
            sha256: "f".repeat(64),
            bytes: 123,
          },
        }),
      );
      const fetchedUrls: string[] = [];
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        fetchedUrls.push(String(input));
        return new Response("missing", { status: 404 });
      }) as unknown as typeof fetch;

      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"));
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );

      const module = new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        bundledNodePath: sharedNode,
        platform: "win32",
        arch: "x64",
        freeBytes: 1,
        checkPrivateLocation: async () => {},
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
        fetch: fetchMock,
      });
      const host = testHost([
        stubModule("WindowManager"),
        stubModule("Enrollment"),
        module,
      ]);
      await host.start();
      await expect(module.begin()).rejects.toThrow();
      await host.stop("quit");

      expect(fetchedUrls.some((url) => url.includes("node-v"))).toBe(true);
      expect(existsSync(path.join(nodeDir(f.home), "node.exe"))).toBe(false);
      expect(existsSync(`${nodeDir(f.home)}.partial`)).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        mode === "missing"
          ? "local_server.shared_node_missing"
          : "local_server.shared_node_failed",
        expect.any(Object),
      );
      warn.mockRestore();
    }
  });

  it("checks once whether this computer can serve a local model", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = fixture({ checkout: "/src" });
    // The app's own Node runs the check; the Node runtime is not needed.
    rmSync(path.join(f.home, "desktop", "node"), {
      recursive: true,
      force: true,
    });
    await f.host.start();
    expect(f.module.status().localModels).toEqual({ state: "unchecked" });
    f.module.inspect();
    expect(f.module.status().localModels).toEqual({ state: "checking" });
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toEqual({
        state: "checked",
        eligible: true,
        memoryBytes: 64 * 1024 ** 3,
        diskFreeBytes: 200 * 1024 ** 3,
        gpu: "RTX 4090",
        model: {
          name: "qwen3-8b",
          downloadBytes: 6 * 1024 ** 3,
          diskBytes: 8 * 1024 ** 3,
          memoryBytes: 12 * 1024 ** 3,
        },
        recommendation: "local-models",
      }),
    );
    expect(inspectArgs(f.home)).toEqual([
      "--home",
      f.home,
      "--inspect",
      "--inspect-target",
      f.home,
    ]);
    // How long the check took, as the installer reported it.
    expect(info).toHaveBeenCalledWith("local_server.inspect_log", {
      line: "Checked this computer in 1.5s.",
    });
    info.mockRestore();
  });

  it("reports a failed check with its cause instead of a crash", async () => {
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "check-fails"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toEqual({ state: "unavailable" }),
    );
    expect(warn).toHaveBeenCalledWith(
      "local_server.inspect_failed",
      expect.objectContaining({
        error: "The installer could not check this computer",
      }),
    );
    expect(info).toHaveBeenCalledWith("local_server.inspect_log", {
      line: "The check failed: Unsupported or changed Codex provider configuration",
    });
    info.mockRestore();
    warn.mockRestore();
  });

  it("counts the localmodels tool download while checking", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "tool-download"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toEqual({
        state: "checking",
        download: { completed: 5, total: 10 },
      }),
    );
    writeFileSync(path.join(f.home, "tool-ready"), "");
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        recommendation: "local-models",
      }),
    );
  });

  it("does not recommend a local model it cannot name", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "unnamed-model"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("recommendation");
  });

  it("reports a computer too small for a local model", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "small-computer"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        reasons: [{ code: "facts-unavailable" }],
        recommendation: "codex",
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("model");
    // The page gets the code only; the tool's words go to the log.
    expect(JSON.stringify(f.module.status())).not.toContain("nvidia-smi");
    expect(info).toHaveBeenCalledWith(
      "local_server.inspected",
      expect.objectContaining({
        eligible: false,
        reasons: ["facts-unavailable: nvidia-smi was not found"],
      }),
    );
    info.mockRestore();
  });

  it("passes the resolved login-shell environment only to setup inspection and keeps it out of BYOK, setup server, and resume", async () => {
    const daemonPath = "/app/resources/computer/linger-computer-daemon";
    const shellOnlyEnv = {
      ...(process.env as Record<string, string>),
      PATH: `/custom/nvm/bin${path.delimiter}/usr/bin${path.delimiter}/bin`,
      ANTHROPIC_BASE_URL: "https://shell-profile.example",
      XAI_API_KEY: "shell-xai-secret",
      NODE_OPTIONS: "--max-old-space-size=9999",
      PGHOST: "shell-pg.invalid",
    };

    // 1. --inspect receives inspectEnv + LINGER_COMPUTER_DAEMON;
    //    --check-byok and setup server receive only process.env + LINGER_COMPUTER_DAEMON.
    const installFixture = fixture(
      (home) => ({
        ...withCheckout(home),
        daemonExecutable: daemonPath,
        inspectEnv: Promise.resolve(shellOnlyEnv),
      }),
      {},
      checkout,
      installerApi(),
    );
    await installFixture.host.start();
    installFixture.module.inspect();
    await waitForInstaller(() =>
      expect(installFixture.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
      }),
    );
    const seenInspect = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "runtime", "inspect-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenInspect.PATH).toContain("/custom/nvm/bin");
    expect(seenInspect.ANTHROPIC_BASE_URL).toBe(
      "https://shell-profile.example",
    );
    expect(seenInspect.LINGER_COMPUTER_DAEMON).toBe(daemonPath);

    await installFixture.module.checkByok({
      runtime: "codex",
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/responses",
      apiKey: "test-key",
      modelId: "m",
      protocol: "openai-responses",
    });
    const seenByok = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "installer", "byok-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenByok.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenByok.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenByok.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenByok.PGHOST).not.toBe("shell-pg.invalid");
    expect(seenByok.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    // A failed check keeps its code for the page's short line.
    await installFixture.module.checkByok({
      runtime: "codex",
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/responses",
      modelId: "unreachable",
      protocol: "openai-responses",
    });
    expect(installFixture.module.status().byokCheck).toEqual({
      state: "failed",
      code: "BYOK_UNREACHABLE",
      message: "Could not reach https://byok.example/v1/responses (URLError).",
    });

    await installFixture.module.begin();
    const seenServer = JSON.parse(
      readFileSync(
        path.join(installFixture.home, "installer", "server-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenServer.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenServer.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenServer.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenServer.PGHOST).not.toBe("shell-pg.invalid");
    expect(seenServer.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    await installFixture.host.stop("quit");

    // 2. --resume receives only process.env + LINGER_COMPUTER_DAEMON, never inspectEnv.
    const resumeFixture = fixture(
      {
        daemonExecutable: daemonPath,
        inspectEnv: Promise.resolve(shellOnlyEnv),
      },
      {
        serverUrl: "http://localhost:3000",
        computerId: "cmp_1",
      },
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({ repo: "/source", origin: "http://localhost:3000" }),
        );
      },
    );
    await resumeFixture.host.start();
    await waitForInstaller(() =>
      expect(resumeFixture.module.status().phase).toBe("ready"),
    );
    const seenResume = JSON.parse(
      readFileSync(
        path.join(resumeFixture.home, "installer", "resume-env.json"),
        "utf8",
      ),
    ) as Record<string, string | undefined>;
    expect(seenResume.LINGER_COMPUTER_DAEMON).toBe(daemonPath);
    expect(seenResume.XAI_API_KEY).not.toBe("shell-xai-secret");
    expect(seenResume.NODE_OPTIONS).not.toBe("--max-old-space-size=9999");
    expect(seenResume.PGHOST).not.toBe("shell-pg.invalid");
    expect(seenResume.ANTHROPIC_BASE_URL).not.toBe(
      "https://shell-profile.example",
    );
    await resumeFixture.host.stop("quit");
  });

  it("forwards validated CUDA driver versions without leaking tool prose", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "old-driver"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        reasons: [
          {
            code: "cuda-driver-update-required",
            detectedCudaVersion: "12.1",
            requiredCudaVersion: "12.4",
            driverVersion: "535.98",
          },
          {
            code: "cuda-driver-version-unknown",
            requiredCudaVersion: "12.4",
          },
        ],
        recommendation: "codex",
      }),
    );
    const serialized = JSON.stringify(f.module.status());
    expect(serialized).not.toContain("invalid prose");
    expect(serialized).not.toContain("Driver 535.98 supports CUDA 12.1");
    expect(info).toHaveBeenCalledWith(
      "local_server.inspected",
      expect.objectContaining({
        eligible: false,
        reasons: [
          "cuda-driver-update-required: Driver 535.98 supports CUDA 12.1; requires CUDA >= 12.4.",
          "cuda-driver-version-unknown: Could not read driver CUDA version.",
        ],
      }),
    );
    info.mockRestore();
  });

  it("holds a local model that needs free memory until a check finds it", async () => {
    const info = vi.spyOn(silentLog, "info");
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "low-memory"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        blockedNow: true,
        freeMemory: {
          ramAvailableBytes: 2899102924,
          ramRequiredBytes: 13689304433,
        },
        model: { name: "qwen3-8b" },
        reasons: [
          {
            code: "free-memory-required",
            freeBytes: 2899102924,
            requiredBytes: 13689304433,
          },
        ],
        recommendation: "codex",
      }),
    );
    expect(info).toHaveBeenCalledWith(
      "local_server.inspected",
      expect.objectContaining({ eligible: false, blocked_now: true }),
    );
    // The person closed other programs and checks again.
    rmSync(path.join(f.home, "low-memory"));
    f.module.recheck();
    expect(f.module.status().localModels).toEqual({ state: "checking" });
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: true,
        recommendation: "local-models",
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("blockedNow");
    expect(f.module.status().localModels).not.toHaveProperty("freeMemory");
    info.mockRestore();
  });

  it("marks localModels blockedNow even when plan is null (such as gateway-port-in-use)", async () => {
    const f = fixture({ checkout: "/src" }, {}, (home) => {
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "port-in-use"), "");
    });
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        eligible: false,
        blockedNow: true,
        reasons: [{ code: "gateway-port-in-use" }],
        recommendation: "codex",
      }),
    );
    expect(f.module.status().localModels).not.toHaveProperty("model");
    await f.host.stop("quit");
  });

  it("approves the deployment of the chosen local model", async () => {
    const api = installerApi([], {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
      localModelsPlan: { planId: "a".repeat(64) },
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(withCheckout, {}, checkout, api);
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.created).toEqual([
      expect.objectContaining({
        setupChoice: "local-models",
      }),
    ]);
    expect(f.api.retried).toEqual([{ localModelsApproval: "a".repeat(64) }]);
    expect(f.module.status().phase).toBe("ready");
    // The local model runs on Pi, so the Computer prefers Pi.
    expect(f.host.ctx.config.get().preferredRuntime).toBe("pi");
    await f.host.stop("quit");
  });

  it("waits out a slow runtime lookup, says what it waits on and finishes", async () => {
    const restore = fakeClock();
    try {
      const api = installerApi([], {
        state: "succeeded",
        origin: "http://localhost:3000",
      });
      let finish!: () => void;
      api.runtime.lookup = new Promise((resolve) => {
        finish = resolve;
      });
      const f = fixture(withCheckout, {}, checkout, api);
      // As the desktop's enrollment does once signed in.
      f.enroll.mockImplementation(async () => {
        f.host.ctx.config.update({ computerId: "computer-1" });
      });
      await f.host.start();
      const done = f.module.begin();
      await waitForInstaller(() => expect(api.runtime.asked).toBe(1));
      expect(f.module.status()).toMatchObject({ phase: "installing" });
      expect(f.module.status().waiting).toBeUndefined();
      await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_HINT_MS);
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        waiting: "runtime",
      });
      // The lookup took 104 s on a reporter's Windows computer (#549),
      // past the 60 s the desktop once allowed it (#385).
      await vi.advanceTimersByTimeAsync(104_000 - RUNTIME_LOOKUP_HINT_MS);
      finish();
      await done;
      expect(f.module.status().phase).toBe("ready");
      expect(f.module.status().waiting).toBeUndefined();
      expect(api.runtime.asked).toBe(1);
      expect(f.host.ctx.config.get()).toMatchObject({
        runtimeEnvironment: api.runtime.environment,
        computerId: "computer-1",
      });
      await f.host.stop("quit");
    } finally {
      restore();
    }
  });

  it("names a runtime lookup that never ends, and Try Again picks up its late answer", async () => {
    const restore = fakeClock();
    try {
      const api = installerApi([], {
        state: "succeeded",
        origin: "http://localhost:3000",
      });
      let finish!: () => void;
      api.runtime.lookup = new Promise((resolve) => {
        finish = resolve;
      });
      const f = fixture(withCheckout, {}, checkout, api);
      f.enroll.mockImplementation(async () => {
        f.host.ctx.config.update({ computerId: "computer-1" });
      });
      await f.host.start();
      const first = f.module.begin().catch((error: unknown) => error);
      await waitForInstaller(() => expect(api.runtime.asked).toBe(1));
      await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_LIMIT_MS);
      expect(await first).toMatchObject({ code: "runtime_lookup_timed_out" });
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        failure: "runtime_lookup_timed_out",
      });
      expect(f.module.status().waiting).toBeUndefined();
      expect(f.enroll).not.toHaveBeenCalled();
      expect(f.host.ctx.config.get().computerId).toBeFalsy();
      // The installer's lookup ends after the desktop stopped waiting and
      // keeps its answer; Try Again (or the next launch) gets it at once.
      finish();
      await f.module.begin();
      expect(api.runtime.asked).toBe(2);
      expect(f.module.status()).toMatchObject({ phase: "ready" });
      expect(f.module.status().failure).toBeUndefined();
      expect(f.host.ctx.config.get().computerId).toBe("computer-1");
      await f.host.stop("quit");
    } finally {
      restore();
    }
  });

  it("asks for a new local model plan after a stopped deployment", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      }),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([{ localModelsReplan: true }]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("does not replan on binding-unavailable and reports the structured reason", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
        errorReasons: ["binding-unavailable"],
        message:
          "The upstream tool could not verify the local stack binding: Restore the existing install and try again.",
      }),
    );
    await f.host.start();
    await expect(f.module.begin({ runtime: "local" })).rejects.toThrow(
      "The local model stack couldn't be checked. Local model setup couldn't finish or verify this computer's local model state and Pi configuration. Check folder permissions or repair the existing installation and try again, or choose another AI runtime.",
    );
    expect(f.api.retried).toEqual([]);
    await f.host.stop("quit");
  });

  it("reports a repairable setup or verification error without double periods for LOCAL_MODELS_RECOVERY_REQUIRED", () => {
    const formatted = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message:
        "The upstream tool could not verify the local stack binding: Pi's configuration or this computer's state cannot be read safely. Restore the existing install and try again.. Existing resources were preserved.",
    });
    expect(formatted).not.toContain("can't run the local model");
    expect(formatted).toContain(
      "couldn't finish or verify this computer's local model state and Pi configuration",
    );
    expect(formatted).toContain("Check folder permissions or repair");
    expect(formatted).not.toContain("..");
    expect(formatted).toContain(
      "Restore the existing install and try again. Existing resources were preserved.",
    );

    const withReason = formatInstallJobFailure({
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message: "The upstream tool could not verify the local stack binding.",
      errorReasons: ["binding-unavailable"],
    });
    expect(withReason).toBe(
      "The local model stack couldn't be checked. Local model setup couldn't finish or verify this computer's local model state and Pi configuration. Check folder permissions or repair the existing installation and try again, or choose another AI runtime.",
    );
  });

  it("asks to free memory only when no local model fits", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
      }),
    );
    await f.host.start();
    await expect(f.module.begin({ runtime: "local" })).rejects.toThrow(
      "Close other programs to free memory",
    );
    await f.host.stop("quit");
  });

  it("reports Hub reachability and disk failures accurately without blaming memory", async () => {
    for (const [causeCode, expected, forbidden] of [
      [
        "HUB_UNREACHABLE",
        "Couldn't reach the model download service",
        "free memory",
      ],
      ["DISK_INSUFFICIENT", "enough free disk space", "free memory"],
      [
        "GPU_CONFLICT",
        "Choose another AI runtime and try again.",
        "free memory",
      ],
      [
        "STACK_PLAN_FAILED",
        "Choose another AI runtime and try again.",
        "free memory",
      ],
      ["MEMORY_INSUFFICIENT", "Close other programs to free memory", "disk"],
    ] as const) {
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi([], {
          state: "waiting_user",
          errorCode: "LOCAL_MODELS_UNAVAILABLE",
          errorCauseCode: causeCode,
          message: `upstream cause ${causeCode}`,
        }),
      );
      await f.host.start();
      const failure = f.module.begin({ runtime: "local" });
      await expect(failure).rejects.toThrow(expected);
      await expect(failure).rejects.not.toThrow(forbidden);
      await f.host.stop("quit");
    }
  });

  it("retries the approved plan once on interrupted download instead of blind replanning", async () => {
    const planId = "a".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId },
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          DONE,
        ],
      ),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([
      { localModelsApproval: planId },
      { localModelsApproval: planId },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("stops without blind replanning when retrying the approved plan fails again with STACK_COMPONENT_FAILED", async () => {
    const planId = "a".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId },
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
        ],
      ),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "local" });
    await expect(failure).rejects.toThrow(
      "Local model download or setup was interrupted",
    );
    await expect(failure).rejects.not.toThrow("free memory");
    expect(f.api.retried).toEqual([
      { localModelsApproval: planId },
      { localModelsApproval: planId },
    ]);
    await f.host.stop("quit");
  });

  it("still replans once when an approved plan fails with a non-retryable recovery cause", async () => {
    for (const causeCode of ["STACK_PLAN_CHANGED", "SEARCH_UNAVAILABLE"]) {
      const firstPlan = "a".repeat(64);
      const secondPlan = "b".repeat(64);
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi(
          [],
          [
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
              localModelsPlan: { planId: firstPlan },
            },
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
              errorCauseCode: causeCode,
            },
            {
              state: "waiting_user",
              errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
              localModelsPlan: { planId: secondPlan },
            },
            DONE,
          ],
        ),
      );
      await f.host.start();
      await f.module.begin({ runtime: "local" });
      expect(f.api.retried).toEqual([
        { localModelsApproval: firstPlan },
        { localModelsReplan: true },
        { localModelsApproval: secondPlan },
      ]);
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("replans once when STACK_COMPONENT_FAILED arrives without a prior approval in this run", async () => {
    const replannedPlan = "c".repeat(64);
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        [
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
            errorCauseCode: "STACK_COMPONENT_FAILED",
            message: "Local model setup failed at: llm.",
          },
          {
            state: "waiting_user",
            errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
            localModelsPlan: { planId: replannedPlan },
          },
          DONE,
        ],
      ),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([
      { localModelsReplan: true },
      { localModelsApproval: replannedPlan },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("emits local-server.busy while installing and releases it on both success and failure", async () => {
    const events: boolean[] = [];
    const ok = fixture(withCheckout, {}, checkout, installerApi());
    ok.bus.on("local-server.busy", (busy) => events.push(busy));
    await ok.host.start();
    await ok.module.begin({ runtime: "local" });
    expect(events).toEqual([true, false]);
    await ok.host.stop("quit");

    events.length = 0;
    const failed = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_UNAVAILABLE",
        errorCauseCode: "HUB_UNREACHABLE",
      }),
    );
    failed.bus.on("local-server.busy", (busy) => events.push(busy));
    await failed.host.start();
    await expect(failed.module.begin({ runtime: "local" })).rejects.toThrow(
      "model download service",
    );
    expect(events).toEqual([true, false]);
    await failed.host.stop("quit");
  });

  it("starts again past an attempt that stopped waiting for the person", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          createdAt: "2026-11-03T00:00:00Z",
          state: "waiting_user",
          errorCode: "LOCAL_MODELS_UNAVAILABLE",
        },
      ]),
    );
    await f.host.start();
    await f.module.begin({ runtime: "local" });
    // The stopped attempt is closed first, or the installer hands it back.
    expect(f.api.canceled).toEqual(["job"]);
    expect(f.api.created).toEqual([
      { instance: LOCAL_INSTANCE, setupChoice: "local-models" },
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("approves no local model the person did not choose", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], {
        state: "waiting_user",
        errorCode: "LOCAL_MODELS_APPROVAL_REQUIRED",
        localModelsPlan: { planId: "a".repeat(64) },
        message: "Review the plan before installing.",
      }),
    );
    await f.host.start();
    const failure = f.module.begin({ runtime: "pi" });
    await expect(failure).rejects.toThrow("can't run the local model");
    await expect(failure).rejects.not.toThrow("free memory");
    // The installer's own reason follows the advice.
    await expect(failure).rejects.toThrow(
      "Choose another AI runtime and try again. (Review the plan before installing.)",
    );
    expect(f.api.retried).toEqual([]);
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("installs LINGER_CHECKOUT only when it is a Linger source", async () => {
    const f = fixture(withCheckout, {}, (home) =>
      mkdirSync(path.join(home, "src"), { recursive: true }),
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow(/not a Linger checkout/);
    checkout(f.home);
    await f.module.begin({ runtime: "claude" });
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(
      realpathSync(path.join(f.home, "src")),
    );
    expect(f.api.created).toEqual([
      expect.objectContaining({
        setupChoice: "claude",
      }),
    ]);
    expect(f.module.status()).toMatchObject({
      phase: "ready",
    });
    // A checkout downloads nothing.
    expect(f.module.status().steps).not.toContain("download");
    await f.host.stop("quit");
  });

  it("logs the serving installer's timing events at info and other stderr at warn", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      writeFileSync(
        path.join(home, "serve-stderr"),
        `${JSON.stringify({
          event: "installer.runtime_lookup_timings",
          instance: "desktop",
          timings: {
            config: 1,
            runtime: 2,
            localModels: 3,
            tool: 4,
            total: 10,
          },
        })}\nSomething else\n`,
      );
    });
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    await f.module.begin({ runtime: "claude" });
    await waitForInstaller(() =>
      expect(warn).toHaveBeenCalledWith("local_server.installer_stderr", {
        line: "Something else",
      }),
    );
    expect(info).toHaveBeenCalledWith(
      "local_server.installer_runtime_timings",
      {
        instance: "desktop",
        config_ms: 1,
        runtime_ms: 2,
        local_models_ms: 3,
        tool_ms: 4,
        total_ms: 10,
      },
    );
    expect(warn).not.toHaveBeenCalledWith(
      "local_server.installer_stderr",
      expect.objectContaining({
        line: expect.stringContaining("runtime_lookup_timings"),
      }),
    );
    info.mockRestore();
    warn.mockRestore();
    await f.host.stop("quit");
  });

  it("enrolls this computer again, once, after the installer set the earlier Simplex data aside", async () => {
    const backup = (home: string) =>
      path.join(
        home,
        "instances",
        LOCAL_INSTANCE,
        "simplex-backup-2026-11-17T03-04-05-678Z",
      );
    const prepare = (home: string) => {
      checkout(home);
      mkdirSync(backup(home), { recursive: true });
    };
    const f = fixture(withCheckout, {}, prepare);
    await f.host.start();
    await f.module.begin();
    expect(f.unenroll).toHaveBeenCalledOnce();
    expect(f.unenroll.mock.invocationCallOrder[0]).toBeLessThan(
      f.enroll.mock.invocationCallOrder[0]!,
    );
    expect(f.config().legacyBackup).toBe(backup(f.home));
    expect(f.module.status()).toMatchObject({
      phase: "ready",
      legacyBackup: backup(f.home),
    });
    await f.host.stop("quit");

    // Told about already: the enrollment of the fresh database stays.
    const again = fixture(withCheckout, {}, prepare);
    again.host.ctx.config.update({ legacyBackup: backup(again.home) });
    await again.host.start();
    await again.module.begin();
    expect(again.unenroll).not.toHaveBeenCalled();
    expect(again.enroll).toHaveBeenCalled();
    expect(again.module.status().legacyBackup).toBeUndefined();
    await again.host.stop("quit");
  });

  it("shows no download step when nothing is downloaded", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    const seen: { step: string; progress: number }[] = [];
    f.host.ctx.bus.on("local-server.changed", () => {
      const { step, progress } = f.module.status();
      seen.push({ step, progress });
    });
    await f.module.begin();
    expect(f.module.status().steps).toEqual([
      "prepare",
      "services",
      "workspace",
      "connect",
      "agents",
    ]);
    expect(seen.map(({ step }) => step)).not.toContain("download");
    // The installer's download stages finish preparing, within its share.
    expect(
      seen.filter(({ step }) => step === "prepare").at(-1)!.progress,
    ).toBeLessThanOrEqual(1 / 5);
    const progress = seen.map(({ progress }) => progress);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    await f.host.stop("quit");
  });

  it("falls back to Codex when the installer cannot inspect this computer", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [],
        undefined,
        Response.json({ message: "invalid" }, { status: 400 }),
      ),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toEqual([
      expect.objectContaining({ setupChoice: "codex" }),
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("moves the bar while native services come up", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, {
        state: "running",
        stage: "services",
        message: "Waiting for native compilation and readiness (2/4 ready).",
        stages: [{ id: "services", state: "running" }],
      }),
    );
    await f.host.start();
    const seen: number[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      seen.push(f.module.status().progress),
    );
    await f.module.begin();
    // Services are the second of five steps without a download; half ready
    // is 1/5 + 0.625/5.
    expect(seen).toContain(0.325);
    await f.host.stop("quit");
  });

  it("shows the local model download the installer counts", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, {
        state: "running",
        stage: "runtime",
        message: "Downloading the local model…",
        stages: [
          {
            id: "runtime",
            state: "running",
            progress: {
              completed: 4,
              total: 10,
              unit: "bytes",
              bytesPerSecond: 2,
              partial: true,
            },
          },
        ],
      }),
    );
    await f.host.start();
    const seen: unknown[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      seen.push(f.module.status().transfer),
    );
    await f.module.begin();
    expect(seen).toContainEqual({
      label: "Downloading the local model…",
      completed: 4,
      total: 10,
      bytesPerSecond: 2,
      partial: true,
    });
    // Done, nothing downloads.
    expect(f.module.status().transfer).toBeUndefined();
    await f.host.stop("quit");
  });

  it("never steps back while the runtime prepares beside the checkout", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], undefined, undefined, [
        {
          state: "running",
          stage: "runtime",
          stages: [{ id: "runtime", state: "running" }],
        },
        { state: "running", stage: "images" },
      ]),
    );
    await f.host.start();
    const steps: string[] = [];
    f.host.ctx.bus.on("local-server.changed", () =>
      steps.push(f.module.status().step),
    );
    await f.module.begin();
    // The runtime reports from its own task while dependencies install.
    expect(steps).toContain("services");
    expect(steps.slice(steps.indexOf("services"))).not.toContain("prepare");
    await f.host.stop("quit");
  });

  it("follows the installation already running", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "other",
          instance: "default",
          state: "running",
          createdAt: "2026-11-04T00:00:00Z",
          stages: [],
        },
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          state: "running",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ]),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toEqual([]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it.each([
    ["a subscription runtime", { runtime: "codex" } as const, "codex"],
    // The subscription on a computer whose pick is the local model.
    ["the installer's pick", { runtime: "recommended" } as const, "pi"],
  ])(
    "does not follow the local model download after %s is chosen instead",
    async (_name, plan, setupChoice) => {
      // The person chose the local model, quit part way through its
      // download, and chose again; the installer kept that job running.
      const f = fixture(
        withCheckout,
        {},
        checkout,
        installerApi([
          {
            id: "download",
            instance: LOCAL_INSTANCE,
            setupChoice: "local-models",
            state: "running",
            stage: "runtime",
            message: "Downloading the local model…",
            createdAt: "2026-11-03T00:00:00Z",
            stages: [{ id: "runtime", state: "running" }],
          },
        ]),
      );
      await f.host.start();
      const messages: string[] = [];
      f.host.ctx.bus.on("local-server.changed", () =>
        messages.push(f.module.status().message),
      );
      await f.module.begin(plan);
      expect(f.api.created).toEqual([
        { instance: LOCAL_INSTANCE, setupChoice },
      ]);
      expect(messages).not.toContain("Downloading the local model…");
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    },
  );

  it("installs the local model chosen after a subscription setup", async () => {
    const subscription = {
      id: "old",
      instance: LOCAL_INSTANCE,
      setupChoice: "codex",
      state: "succeeded",
      origin: "http://localhost:3000",
      createdAt: "2026-11-03T00:00:00Z",
      stages: [],
    };
    // Its services still answer, so the same choice would follow it.
    const answering = (home: string) => ({
      ...withCheckout(home),
      fetch: (async () => new Response(null)) as typeof fetch,
    });
    const same = fixture(answering, {}, checkout, installerApi([subscription]));
    await same.host.start();
    await same.module.begin({ runtime: "codex" });
    expect(same.api.created).toEqual([]);
    await same.host.stop("quit");
    for (const state of ["succeeded", "running"]) {
      const f = fixture(
        answering,
        {},
        checkout,
        installerApi(
          [{ ...subscription, state }],
          DONE,
          undefined,
          // The new job stays queued until the running one has stopped,
          // which takes until the end of a step such as starting services.
          state === "running"
            ? [
                { state: "queued" },
                { state: "queued" },
                { state: "queued" },
                { state: "running", stage: "images" },
              ]
            : undefined,
        ),
      );
      await f.host.start();
      await f.module.begin({ runtime: "local" });
      expect(f.api.created).toEqual([
        { instance: LOCAL_INSTANCE, setupChoice: "local-models" },
      ]);
      expect(f.module.status().phase).toBe("ready");
      await f.host.stop("quit");
    }
  });

  it("installs again when a finished installation's data is gone", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi(
        [
          {
            id: "old",
            instance: LOCAL_INSTANCE,
            state: "succeeded",
            origin: "http://localhost:3000",
            createdAt: "2026-11-03T00:00:00Z",
            stages: [],
          },
        ],
        DONE,
        undefined,
        undefined,
        false,
      ),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toHaveLength(1);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("installs again when a finished installation's services are not running", async () => {
    // The app or the computer stopped after the installation finished and
    // before this computer connected; nothing answers at its origin.
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([
        {
          id: "old",
          instance: LOCAL_INSTANCE,
          state: "succeeded",
          origin: "http://localhost:3000",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ]),
    );
    await f.host.start();
    await f.module.begin();
    expect(f.api.created).toHaveLength(1);
    expect(f.enroll).toHaveBeenCalledOnce();
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("follows an installation that moved to another origin as the same server", async () => {
    const f = fixture(withCheckout, {}, (home) => {
      checkout(home);
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home,
          repo: path.join(home, "src"),
          origin: "http://localhost:2999",
        }),
      );
    });
    await f.host.start();
    await f.module.begin();
    expect(f.module.status().phase).toBe("ready");
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:2999",
      { reason: "local_ready" },
    );
    expect(f.unenroll).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("saves provider keys in user.env before the installation runs again with them", async () => {
    const finishedJob = {
      id: "old",
      instance: LOCAL_INSTANCE,
      state: "succeeded",
      origin: "http://localhost:3000",
      createdAt: "2026-11-03T00:00:00Z",
      stages: [],
    };
    const f = fixture(withCheckout, {}, checkout, installerApi([finishedJob]));
    await f.host.start();
    expect(f.module.status().keys).toEqual({ composio: false });
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    await f.module.begin({
      runtime: "claude",
      keys: { composio: "composio-1" },
    });
    // The keys go over stdin, never in the arguments.
    const keysArgs = readFileSync(path.join(f.home, "keys-args.json"), "utf8");
    expect(JSON.parse(keysArgs)).toEqual([
      "--home",
      f.home,
      "--instance",
      LOCAL_INSTANCE,
      "--user-keys",
    ]);
    expect(
      readFileSync(
        path.join(f.home, "instances", LOCAL_INSTANCE, "user.env"),
        "utf8",
      ),
    ).toBe("COMPOSIO_API_KEY=composio-1\n");
    expect(f.module.status().keys).toEqual({ composio: true });
    // The finished installation does not carry them, so a new one runs.
    expect(f.api.created).toHaveLength(1);
    expect(f.module.status().phase).toBe("ready");
    expect(info).toHaveBeenCalledWith("local_server.keys_saved", {
      saved: ["COMPOSIO_API_KEY"],
    });
    const logged = JSON.stringify([info.mock.calls, warn.mock.calls]);
    expect(logged).not.toContain("composio-1");
    info.mockRestore();
    warn.mockRestore();
    await f.host.stop("quit");

    // Removing the Composio key keeps the voice keys a person put in
    // user.env by hand; without changes the finished
    // installation is followed as before.
    const again = fixture(
      withCheckout,
      {},
      (home) => {
        checkout(home);
        mkdirSync(path.join(home, "instances", LOCAL_INSTANCE), {
          recursive: true,
        });
        writeFileSync(
          path.join(home, "instances", LOCAL_INSTANCE, "user.env"),
          "COMPOSIO_API_KEY=composio-1\nSONIOX_API_KEY=soniox-1\n",
        );
      },
      installerApi([finishedJob]),
    );
    await again.host.start();
    await again.module.begin({
      runtime: "claude",
      keys: { composio: "" },
    });
    expect(again.module.status().keys).toEqual({ composio: false });
    expect(
      readFileSync(
        path.join(again.home, "instances", LOCAL_INSTANCE, "user.env"),
        "utf8",
      ),
    ).toBe("SONIOX_API_KEY=soniox-1\n");
    await again.host.stop("quit");
    // Its services still answer.
    const plain = fixture(
      (home) => ({
        ...withCheckout(home),
        fetch: (async () => new Response(null)) as typeof fetch,
      }),
      {},
      checkout,
      installerApi([finishedJob]),
    );
    await plain.host.start();
    await plain.module.begin({ runtime: "claude" });
    expect(existsSync(path.join(plain.home, "keys-args.json"))).toBe(false);
    expect(plain.api.created).toEqual([]);
    await plain.host.stop("quit");
  });

  it("stops before installing when the keys cannot be saved", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    await expect(
      f.module.begin({
        runtime: "claude",
        keys: { composio: "bad" },
      }),
    ).rejects.toThrow(
      "Keys could not be saved: COMPOSIO_API_KEY is not a valid key",
    );
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    expect(f.module.status().phase).toBe("failed");
    await f.host.stop("quit");
  });

  it("reports a failed installation", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], { state: "failed", message: "Port 3000 is in use" }),
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow("Port 3000 is in use");
    expect(f.module.status()).toMatchObject({
      phase: "failed",
      message: "Port 3000 is in use",
    });
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("keeps the installer's refusal of a folder with the failure it caused", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    try {
      writeFileSync(path.join(f.home, "start-refused"), "");
      await expect(f.module.begin()).rejects.toThrow(
        "The installer stopped while starting. Installer could not start (WINDOWS_PRIVATE_PATH_UNSAFE): Windows private path validation failed",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        refusal: {
          code: "WINDOWS_PRIVATE_PATH_UNSAFE",
          reason: "UNSAFE_OWNER",
        },
      });
      rmSync(path.join(f.home, "start-refused"));
      await expect(
        f.module.begin({ runtime: "claude", keys: { composio: "refused" } }),
      ).rejects.toThrow("Keys could not be saved");
      expect(f.module.status().refusal).toEqual({
        code: "WINDOWS_PRIVATE_PATH_UNSAFE",
        reason: "UNSAFE_PARENT_ACCESS",
      });
      // Another failure does not carry it on.
      await expect(
        f.module.begin({ runtime: "claude", keys: { composio: "bad" } }),
      ).rejects.toThrow("COMPOSIO_API_KEY is not a valid key");
      expect(f.module.status().phase).toBe("failed");
      expect(f.module.status().refusal).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("pre-checks both the install home and Computer daemon directory on Windows before unpacking", async () => {
    const checked: string[] = [];
    const daemonDir = "C:\\Users\\me\\AppData\\Roaming\\Linger\\computer";
    const winCheckout = (home: string) => {
      checkout(home);
      writeFileSync(
        path.join(path.dirname(home), "installer", "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
    };
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "win32",
        arch: "x64",
        daemonDirectory: daemonDir,
        checkPrivateLocation: async (directory) => {
          checked.push(directory);
          if (directory === daemonDir) {
            throw Object.assign(
              new Error(
                `Windows private path validation failed: ${daemonDir} is inside a folder other accounts on this computer can rename or replace (ancestor: C:\\Users\\me\\AppData\\Roaming, sid: S-1-5-21-1-2-3-1007).`,
              ),
              {
                code: "WINDOWS_PRIVATE_PATH_UNSAFE",
                reason: "UNSAFE_PARENT_ACCESS",
              },
            );
          }
        },
      }),
      {},
      winCheckout,
    );
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(
        `Desktop Computer directory validation failed: Windows private path validation failed: ${daemonDir}`,
      );
      expect(checked).toEqual([f.home, daemonDir]);
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "prepare",
      });
      // Daemon directory refusal must not masquerade as an install-location refusal.
      expect(f.module.status().refusal).toBeUndefined();
      // Installer never launched because preflight stopped in prepare.
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("preserves the Windows private-path refusal when home preflight fails", async () => {
    const winCheckout = (home: string) => {
      checkout(home);
      writeFileSync(
        path.join(path.dirname(home), "installer", "distribution.json"),
        JSON.stringify({
          platform: "win32",
          arch: "x64",
          nativeSources: [{ target: "win32-x64" }],
        }),
      );
    };
    const f = fixture(
      (home) => ({
        ...withCheckout(home),
        platform: "win32",
        arch: "x64",
        daemonDirectory: "C:\\Users\\me\\AppData\\Roaming\\Linger\\computer",
        checkPrivateLocation: async () => {
          throw Object.assign(
            new Error(
              "Windows private path validation failed: home is inside a folder other accounts on this computer can rename or replace (ancestor: C:\\Users\\me, sid: S-1-5-21-1-2-3-1007).",
            ),
            {
              code: "WINDOWS_PRIVATE_PATH_UNSAFE",
              reason: "UNSAFE_PARENT_ACCESS",
            },
          );
        },
      }),
      {},
      winCheckout,
    );
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(
        "Windows private path validation failed",
      );
      expect(f.module.status()).toMatchObject({
        phase: "failed",
        step: "prepare",
        refusal: {
          code: "WINDOWS_PRIVATE_PATH_UNSAFE",
          reason: "UNSAFE_PARENT_ACCESS",
        },
      });
    } finally {
      await f.host.stop("quit");
    }
  });
});

describe("LocalServerModule install location", () => {
  it.each(["empty", "missing", "nonempty"])(
    "leaves the %s candidate untouched when selecting, resetting and selecting it again",
    async (kind) => {
      const f = fixture({ checkout: "/src" });
      const picked = path.join(f.root, "data");
      if (kind !== "missing") mkdirSync(picked);
      if (kind === "nonempty")
        writeFileSync(path.join(picked, "notes.txt"), "keep");
      const target = kind === "nonempty" ? path.join(picked, "Linger") : picked;
      await f.host.start();
      try {
        f.module.inspect();
        await waitForInstaller(() =>
          expect(f.module.status().localModels.state).toBe("checked"),
        );
        for (let attempt = 0; attempt < 2; attempt++) {
          await f.module.chooseLocation(picked);
          await waitForInstaller(() =>
            expect(f.module.status().localModels.state).toBe("checked"),
          );
          expect(f.module.status().location.path).toBe(target);
          expect(
            kind === "missing" ? existsSync(picked) : readdirSync(picked),
          ).toEqual(
            kind === "missing" ? false : kind === "empty" ? [] : ["notes.txt"],
          );
          if (kind === "nonempty") expect(existsSync(target)).toBe(false);
          await f.module.chooseLocation(null);
          await waitForInstaller(() =>
            expect(f.module.status().localModels.state).toBe("checked"),
          );
        }
      } finally {
        await f.host.stop("quit");
      }
    },
  );

  it("rechecks a new location and allows manual checks after installation fails", async () => {
    const f = fixture(
      withCheckout,
      {},
      checkout,
      installerApi([], { state: "failed", message: "Disk full" }),
    );
    const picked = path.join(f.root, "models");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
      await expect(f.module.begin()).rejects.toThrow("Disk full");
      expect(f.module.status().phase).toBe("failed");
      mkdirSync(path.join(picked, "instances"), { recursive: true });
      writeFileSync(path.join(picked, "small-computer"), "");
      await f.module.chooseLocation(picked);
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: false,
        }),
      );
      expect(inspectArgs(f.home)).toContain(picked);
      rmSync(path.join(picked, "small-computer"));
      f.module.recheck();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("checks the folder selected before the first model check", async () => {
    const f = fixture({ checkout: "/src" });
    const picked = path.join(f.root, "models");
    await f.host.start();
    try {
      await f.module.chooseLocation(picked);
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels.state).toBe("checked"),
      );
      expect(inspectArgs(f.home)).toEqual([
        "--home",
        f.home,
        "--inspect",
        "--inspect-target",
        picked,
      ]);
      expect(existsSync(picked)).toBe(false);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it.each([false, true])(
    "rechecks the selected folder when an earlier check finishes (failed: %s)",
    async (failed) => {
      const f = fixture({ checkout: "/src" });
      const picked = path.join(f.root, "models");
      writeFileSync(path.join(f.home, "tool-download"), "");
      if (failed) writeFileSync(path.join(f.home, "check-fails"), "");
      await f.host.start();
      try {
        f.module.inspect();
        await waitForInstaller(() =>
          expect(inspectArgs(f.home)).toContain("--inspect"),
        );
        await f.module.chooseLocation(picked);
        writeFileSync(path.join(f.home, "tool-ready"), "");
        await waitForInstaller(() =>
          expect(inspectArgs(f.home)).toEqual([
            "--home",
            f.home,
            "--inspect",
            "--inspect-target",
            picked,
          ]),
        );
        await waitForInstaller(() =>
          expect(f.module.status().localModels).toMatchObject({
            state: "checked",
            eligible: true,
          }),
        );
        rmSync(path.join(f.home, "check-fails"), { force: true });
        writeFileSync(path.join(f.home, "small-computer"), "");
        await f.module.chooseLocation(null);
        await waitForInstaller(() =>
          expect(f.module.status().localModels).toMatchObject({
            state: "checked",
            eligible: false,
          }),
        );
      } finally {
        writeFileSync(path.join(f.home, "tool-ready"), "");
        await f.host.stop("quit");
      }
    },
  );

  it("aborts an in-flight inspection without warning when installing into a custom location", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    const f = fixture(withCheckout, {}, checkout);
    const picked = path.join(f.root, "custom-home");
    writeFileSync(path.join(f.home, "tool-download"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({
          state: "checking",
          download: { completed: 5, total: 10 },
        }),
      );
      await f.module.chooseLocation(picked);
      await f.module.begin({
        runtime: "codex",
        byok: {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-5.4",
          runtime: "codex",
        },
      });
      // tool-ready was never created: the check only settled because install aborted it.
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({ state: "unchecked" }),
      );
      expect(warn).not.toHaveBeenCalledWith(
        "local_server.inspect_failed",
        expect.anything(),
      );
      expect(f.module.status().phase).toBe("ready");
      expect(installerArgs(picked)).toContain(picked);
    } finally {
      warn.mockRestore();
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await f.host.stop("quit");
    }
  });

  it("keeps an in-flight inspection running when installing BYOK into the default location", async () => {
    const f = fixture(withCheckout, {}, checkout);
    writeFileSync(path.join(f.home, "tool-download"), "");
    await f.host.start();
    try {
      f.module.inspect();
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toEqual({
          state: "checking",
          download: { completed: 5, total: 10 },
        }),
      );
      await f.module.begin({
        runtime: "codex",
        byok: {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-5.4",
          runtime: "codex",
        },
      });
      // Default-location install succeeds while inspection stays in flight.
      expect(f.module.status().phase).toBe("ready");
      expect(f.module.status().localModels.state).toBe("checking");
      // Releasing the tool download lets the same un-aborted inspection finish cleanly.
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await waitForInstaller(() =>
        expect(f.module.status().localModels).toMatchObject({
          state: "checked",
          eligible: true,
        }),
      );
    } finally {
      writeFileSync(path.join(f.home, "tool-ready"), "");
      await f.host.stop("quit");
    }
  });

  it("installs into the folder picked on the setup page", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const f = fixture({ sourceArchive: { file, sha256: archive.sha256 } });
    await f.host.start();
    expect(f.module.status().location).toEqual({
      path: f.home,
      custom: false,
    });
    const picked = path.join(f.root, "Data");
    mkdirSync(picked);
    writeFileSync(path.join(picked, "notes.txt"), "");
    await f.module.chooseLocation(picked);
    const home = path.join(picked, "Linger");
    expect(f.module.status().location).toEqual({ path: home, custom: true });

    await f.module.begin();
    const args = installerArgs(home);
    expect(args[args.indexOf("--home") + 1]).toBe(home);
    expect(
      args[args.indexOf("--source-repo") + 1]!.startsWith(
        path.join(home, "desktop", "source"),
      ),
    ).toBe(true);
    // The desktop's record stays in the default home and points there.
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ home });
    expect(existsSync(path.join(f.home, "installer"))).toBe(false);
    expect(f.module.status().location).toEqual({ path: home, custom: false });
    await f.host.stop("quit");
  });

  it("creates the picked folder and can restore the default", async () => {
    const f = fixture({ checkout: "/src" });
    await f.host.start();
    await f.module.chooseLocation(path.join(f.root, "missing", "deeper"));
    // A folder that does not exist yet is made in the nearest one that does.
    expect(f.module.status().location).toEqual({
      path: path.join(f.root, "missing", "deeper"),
      custom: true,
    });
    await f.module.chooseLocation(null);
    expect(f.module.status().location).toEqual({
      path: f.home,
      custom: false,
    });
    await f.host.stop("quit");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects a folder without POSIX write permission",
    async () => {
      const f = fixture({ checkout: "/src" });
      const locked = path.join(f.root, "locked");
      mkdirSync(locked, { mode: 0o500 });
      await f.host.start();
      try {
        await f.module.chooseLocation(locked);
        expect(f.module.status().location).toEqual({
          path: f.home,
          custom: false,
          error: "Linger can't write to this folder. Choose another one.",
        });
      } finally {
        chmodSync(locked, 0o700);
        await f.host.stop("quit");
      }
    },
  );

  it("installs into an empty folder or one that holds Linger", async () => {
    const root = tempDirectory();
    expect(await installLocation(root)).toBe(root);
    writeFileSync(path.join(root, ".DS_Store"), "");
    expect(await installLocation(root)).toBe(root);
    mkdirSync(path.join(root, "instances"));
    writeFileSync(path.join(root, "notes.txt"), "");
    expect(await installLocation(root)).toBe(root);
    const other = tempDirectory();
    writeFileSync(path.join(other, "notes.txt"), "");
    expect(await installLocation(other)).toBe(path.join(other, "Linger"));
  });

  it("asks for free space on the folder's disk", async () => {
    const root = tempDirectory();
    expect(await checkLocation(root, 1)).toBeUndefined();
    expect(await checkLocation(root, Number.MAX_SAFE_INTEGER)).toMatch(
      /^Needs \d+ GB free; this disk has \d+ GB\.$/,
    );
    expect(await checkLocation("relative", 1)).toBe(
      "Choose a folder on this computer.",
    );
  });

  it("checks the default Windows data folder before launching the installer", async () => {
    const f = fixture({
      checkout: "/src",
      platform: "win32",
      freeBytes: Number.MAX_SAFE_INTEGER,
    });
    await f.host.start();
    try {
      await expect(f.module.begin()).rejects.toThrow(/Needs \d+ GB free/);
      expect(f.module.status().message).toContain(f.home);
      expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(
        false,
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("reports an unsafe Windows folder without selecting it", async () => {
    const f = fixture({
      platform: "win32",
      checkPrivateLocation: async () => {
        throw new Error("This folder has shared access.");
      },
    });
    const picked = path.join(f.root, "shared");
    await f.module.chooseLocation(picked);
    expect(f.module.status().location).toEqual({
      path: f.home,
      custom: false,
      error: "This folder has shared access.",
    });
  });
});

describe("LocalServerModule after a restart", () => {
  // This computer connected to the installed server, so setup finished.
  const enrolled = {
    serverUrl: "http://localhost:3000",
    computerId: "cmp_1",
  };
  const record = (home: string) => {
    mkdirSync(path.join(home, "desktop"), { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({ repo: "/source", origin: "http://localhost:3000" }),
    );
  };

  it("starts the installed services again for the local server", async () => {
    const f = fixture({}, enrolled, record);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    // The services were down, so the window waited on the starting page.
    expect(f.showStarting).toHaveBeenCalledOnce();
    expect(f.showStartFailed).not.toHaveBeenCalled();
    const args = JSON.parse(
      readFileSync(path.join(f.home, "installer", "args.json"), "utf8"),
    ) as string[];
    expect(args).toEqual(
      expect.arrayContaining(["--resume", "--source-repo", "/source"]),
    );
    expect(args[args.indexOf("--instance") + 1]).toBe(LOCAL_INSTANCE);
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("logs the runtime lookup timings a resume outcome carries", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-timings.json"),
        JSON.stringify({
          config: 1,
          runtime: 2,
          localModels: 3,
          tool: 4,
          total: 10,
        }),
      );
    });
    const info = vi.spyOn(silentLog, "info");
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(info).toHaveBeenCalledWith(
      "local_server.installer_runtime_timings",
      {
        instance: LOCAL_INSTANCE,
        config_ms: 1,
        runtime_ms: 2,
        local_models_ms: 3,
        tool_ms: 4,
        total_ms: 10,
      },
    );
    info.mockRestore();
    await f.host.stop("quit");
  });

  it("ignores malformed runtime lookup timings in a resume outcome", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-timings.json"),
        JSON.stringify({
          config: "1",
          runtime: 2,
          localModels: 3,
          tool: 4,
          total: 10,
        }),
      );
    });
    const info = vi.spyOn(silentLog, "info");
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(info).not.toHaveBeenCalledWith(
      "local_server.installer_runtime_timings",
      expect.anything(),
    );
    info.mockRestore();
    await f.host.stop("quit");
  });

  it("follows the origin the installer moved the services to", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-origin"), "http://localhost:3001");
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    // The same server at a new origin: the window follows it as a move,
    // which keeps this computer's enrollment.
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3001",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    expect(f.unenroll).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: "/source", origin: "http://localhost:3001" });
    expect(f.module.status()).toMatchObject({
      origin: "http://localhost:3001",
    });
    await f.host.stop("quit");
  });

  it("syncs the local Runner Gateway URL when node-services moved to a new port on resume", async () => {
    // Owner-only, as loadInstance requires; plain writes on Windows inherit
    // the folder's shared DACL.
    const writeDesktopInstance = async (
      home: string,
      webPort: number,
      nodeServicesPort: number,
    ) => {
      const instanceRoot = path.join(home, "instances", LOCAL_INSTANCE);
      await privateDirectory(instanceRoot);
      await atomicPrivate(
        path.join(instanceRoot, "instance.json"),
        JSON.stringify({
          schemaVersion: 1,
          name: LOCAL_INSTANCE,
          mode: "source-native",
          root: instanceRoot,
          project: composeProject(instanceRoot, LOCAL_INSTANCE),
          origin: `http://localhost:${webPort}`,
          port: webPort,
          releaseDir: "/source",
          computerConfig: path.join(instanceRoot, "computer", "config.json"),
          computerExecutable: "/source/computer/linger-computer",
          source: {
            repo: "/source",
            ports: {
              web: webPort,
              teamhub: 59891,
              nodeServices: nodeServicesPort,
              document: 59903,
              postgres: 62622,
            },
          },
        }),
      );
    };
    const f = fixture({}, enrolled, record);
    await writeDesktopInstance(f.home, 3000, 59894);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.syncLocalGatewayUrl).toHaveBeenCalledWith(
      "ws://127.0.0.1:59894/v1/runner-gateway",
    );
    await f.host.stop("quit");
  });

  it("reports ownsWindow true before resume finishes and false for a remote server", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    // Even while resume fails/prepares and servesWindow() is false, ownsWindow()
    // identifies this window as pointing at the installed local server.
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(await f.module.servesWindow()).toBe(false);
    expect(await f.module.ownsWindow()).toBe(true);
    f.host.ctx.config.update({ serverUrl: "https://remote.example.com" });
    expect(await f.module.ownsWindow()).toBe(false);
    await f.host.stop("quit");
  });

  it("stops the local models when the person quits, without waiting for them", async () => {
    const stopped = (home: string) => path.join(home, "stop-local-models.json");
    const f = fixture({}, enrolled, record);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await f.host.stop("quit");
    // It runs on after the app is gone; its outcome goes to the log.
    await waitForInstaller(() =>
      expect(
        readFileSync(
          path.join(f.home, "installer", "local-models-stop.log"),
          "utf8",
        ),
      ).toBe('{"failed":[]}\n'),
    );
    expect(JSON.parse(readFileSync(stopped(f.home), "utf8"))).toEqual({
      args: ["--home", f.home, "--stop-local-models"],
      runAsNode: "1",
    });
  });

  it("leaves the local models running for an update, and stops none without an installation", async () => {
    const update = fixture({}, enrolled, record);
    await update.host.start();
    await waitForInstaller(() =>
      expect(update.module.status().phase).toBe("ready"),
    );
    await update.host.stop("update");
    const none = fixture();
    await none.host.start();
    await none.host.stop("quit");
    await delay(300);
    for (const home of [update.home, none.home])
      expect(existsSync(path.join(home, "stop-local-models.json"))).toBe(false);
  });

  it("moves the keys of the unpacked source's .env into the instance's user.env once", async () => {
    // Windows refuses to store credentials under shared ancestors such as Temp.
    const parent = realpathSync(homedir());
    const root = isWindowsHost
      ? mkdtempSync(path.join(parent, "desktop-acl-test-"))
      : tempDirectory();
    const f = fixture(
      {},
      enrolled,
      (home) => {
        const source = path.join(home, "desktop", "source", "previous");
        mkdirSync(source, { recursive: true });
        writeFileSync(
          path.join(source, ".env"),
          "SONIOX_API_KEY=soniox\nTEAMHUB_SECRET_ENCRYPTION_KEY=other\n",
        );
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: source,
            origin: "http://localhost:3000",
          }),
        );
      },
      undefined,
      root,
    );
    try {
      await f.host.start();
      await waitForInstaller(() => {
        const status = f.module.status();
        expect(status.phase, status.message).toBe("ready");
      });
      const source = path.join(f.home, "desktop", "source", "previous");
      expect(existsSync(path.join(source, ".env"))).toBe(false);
      const user = readFileSync(
        path.join(f.home, "instances", LOCAL_INSTANCE, "user.env"),
        "utf8",
      );
      expect(user).toContain("SONIOX_API_KEY='soniox'");
      expect(user).not.toContain("TEAMHUB_SECRET_ENCRYPTION_KEY");
    } finally {
      await f.host.stop("quit");
      if (isWindowsHost && path.dirname(realpathSync(root)) === parent)
        rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  it("leaves a developer checkout's .env alone", async () => {
    const f = fixture(withCheckout, enrolled, (home) => {
      checkout(home);
      writeFileSync(path.join(home, "src", ".env"), "XAI_API_KEY=xai\n");
      mkdirSync(path.join(home, "desktop", "source", "src"), {
        recursive: true,
      });
      writeFileSync(
        path.join(home, "desktop", "source", "src", ".env"),
        "XAI_API_KEY=xai\n",
      );
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home,
          repo: path.join(home, "src"),
          origin: "http://localhost:3000",
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(existsSync(path.join(f.home, "src", ".env"))).toBe(true);
    expect(
      existsSync(path.join(f.home, "instances", LOCAL_INSTANCE, "user.env")),
    ).toBe(false);
    await f.host.stop("quit");
  });

  it("takes the runtime and localmodels paths a resume reports, restarting the Computer once", async () => {
    const tool = {
      LINGER_LOCALMODELS_PYTHON:
        "/home/u/.linger/tools/localmodels/kit/python3",
      LINGER_LOCALMODELS_MODULE_DIR: "/home/u/.linger/tools/localmodels/kit",
      LINGER_LOCALMODELS_STATE: "/home/u/.linger/runtime/localmodels/state",
      LINGER_LOCALMODELS_BASE_DIR: "/home/u/.linger/runtime/localmodels/models",
    };
    const environment = { LINGER_PI_PATH: "/home/u/.linger/pi", ...tool };
    const f = fixture(
      {},
      {
        ...enrolled,
        runtimeEnvironment: { LINGER_PI_PATH: "/home/u/.linger/pi" },
      },
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: "/source",
            origin: "http://localhost:3000",
          }),
        );
        writeFileSync(
          path.join(home, "resume-runtime.json"),
          JSON.stringify({ setupChoice: "local-models", environment }),
        );
      },
    );
    const restarts = vi.fn();
    f.bus.on("computer.runtime", restarts);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.host.ctx.config.get().runtimeEnvironment).toEqual(environment);
    expect(restarts).toHaveBeenCalledTimes(1);
    await f.host.stop("quit");
  });

  it("starts the services again in the folder they were installed in", async () => {
    const elsewhere = path.join(tempDirectory(), "Linger");
    const f = fixture({}, enrolled, (home) => {
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home: elsewhere,
          repo: "/source",
          origin: "http://localhost:3000",
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(elsewhere);
    expect(args[args.indexOf("--home") + 1]).toBe(elsewhere);
    expect(args).toContain("--resume");
    expect(f.module.status().location).toEqual({
      path: elsewhere,
      custom: false,
    });
    await f.host.stop("quit");
  });

  // The services an app installed over this one unpacked: the record names
  // their source folder and the app that unpacked it.
  const installedBy = (archive: ReturnType<typeof sourceArchive>) =>
    fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        // The services still answer, as when only the app was replaced.
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
          }),
        );
      },
    );

  it("moves the services to the source package of an app installed over an older one", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    const args = installerArgs(f.home);
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    // The window leaves the older interface while they restart.
    expect(f.showUpdating).toHaveBeenCalledOnce();
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await vi.waitFor(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("keeps an older source folder a running process still starts from", async () => {
    const info = vi.spyOn(silentLog, "info");
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const previous = path.join(sources, "previous");
    // A service the move did not reach still runs from the older folder.
    const service = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)", path.join(previous, "server.mjs")],
      { stdio: "ignore" },
    );
    try {
      await new Promise((resolve) => service.once("spawn", resolve));
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith("local_server.source_in_use", {
          source: "previous",
        }),
      );
      expect(readdirSync(sources).sort()).toEqual(
        [archive.sha256.slice(0, 16), "previous"].sort(),
      );
      await f.host.stop("quit");
    } finally {
      info.mockRestore();
      service.kill("SIGKILL");
    }
  });

  it("shows the start failure when moving to the newer source package fails", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    writeFileSync(path.join(f.home, "resume-fails"), "");
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith("Native teamhub stopped");
    // Try Again moves them once more.
    rmSync(path.join(f.home, "resume-fails"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(
      path.join(f.home, "desktop", "source", archive.sha256.slice(0, 16)),
    );
    await f.host.stop("quit");
  });

  it("keeps the older source until the services serve from the newer one", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const previous = path.join(sources, "previous");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    // The move stopped before the restart (the local model was not ready).
    writeFileSync(path.join(f.home, "resume-fails"), "");
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    // Try Again: the installer answers but the services still run from the
    // older folder.
    rmSync(path.join(f.home, "resume-fails"));
    writeFileSync(path.join(f.home, "resume-serving"), previous);
    f.bus.emit("local-server.retry");
    await waitForInstaller(() =>
      expect(f.showStartFailed).toHaveBeenCalledTimes(2),
    );
    expect(f.module.status().phase).toBe("failed");
    expect(f.setServer).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: previous });
    expect(readdirSync(sources).sort()).toEqual(
      [path.basename(current), "previous"].sort(),
    );
    // Once they restart on the newer folder, it is recorded and the older
    // one goes.
    rmSync(path.join(f.home, "resume-serving"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current });
    await vi.waitFor(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("uses Starting instead of Updating for a same-version source bundle refresh and updates local-server.json", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    expect(f.showStarting).toHaveBeenCalledOnce();
    expect(f.showUpdating).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await vi.waitFor(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");

    // A second launch with the updated local-server.json does not re-trigger
    // a source update or download.
    const download = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(null, { status: 200 }),
    );
    const second = fixture(
      {
        home: f.home,
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: download as typeof fetch,
      },
      enrolled,
    );
    await second.host.start();
    await waitForInstaller(() =>
      expect(second.module.status().phase).toBe("ready"),
    );
    expect(second.showUpdating).not.toHaveBeenCalled();
    expect(second.showStarting).not.toHaveBeenCalled();
    expect(
      download.mock.calls.some(([url]) =>
        String(url).startsWith("https://cdn.example/"),
      ),
    ).toBe(false);
    await second.host.stop("quit");
  });

  it("shows Updating when moving services to a newer version's source package", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: "0.16.0",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showUpdating).toHaveBeenCalledOnce();
    expect(f.showStarting).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("normalizes trailing slashes and symlinks in serving.source so moved records do not stay stale", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const current = path.join(
      f.home,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    let reported = `${current}${path.sep}`;
    if (!isWindowsHost) {
      const link = path.join(f.root, "home-link");
      symlinkSync(f.home, link);
      reported = `${path.join(link, "desktop", "source", archive.sha256.slice(0, 16))}${path.sep}`;
    }
    writeFileSync(path.join(f.home, "resume-serving"), reported);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showStartFailed).not.toHaveBeenCalled();
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current, version: APP_VERSION });
    await f.host.stop("quit");
  });

  it("starts the services on their own source package when it is this app's", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const download = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(null, { status: 503 }),
    );
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: download as typeof fetch,
      },
      enrolled,
      (home) => {
        unpackedSource(repo(home));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(f.showUpdating).not.toHaveBeenCalled();
    expect(
      download.mock.calls.some(([url]) =>
        String(url).startsWith("https://cdn.example/"),
      ),
    ).toBe(false);
    await f.host.stop("quit");
  });

  it("leaves services a newer app unpacked on their source package", async () => {
    const warn = vi.spyOn(silentLog, "warn");
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "newer"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "newer"),
            origin: "http://localhost:3000",
            version: "0.18.0",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const newer = path.join(f.home, "desktop", "source", "newer");
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(newer);
    expect(f.showUpdating).not.toHaveBeenCalled();
    expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([
      "newer",
    ]);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: newer, version: "0.18.0" });
    expect(warn).toHaveBeenCalledWith("local_server.source_newer_than_app", {
      installed: "0.18.0",
      app: APP_VERSION,
    });
    warn.mockRestore();
    await f.host.stop("quit");
  });

  it("reports a failed restart", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.module.status().message).toBe("Native teamhub stopped");
    expect(f.setServer).not.toHaveBeenCalled();
    expect(f.showStartFailed).toHaveBeenCalledWith("Native teamhub stopped");
    await f.host.stop("quit");
  });

  it.each([
    [
      "LOCAL_MODELS_RECOVERY_REQUIRED",
      "Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    ],
    [
      "LOCAL_MODELS_APPROVAL_REQUIRED",
      "Set Up Again to review the local model plan or choose another AI runtime.",
    ],
  ])(
    "names the action that works when the local model stops a restart (%s)",
    async (code, action) => {
      const f = fixture({}, enrolled, (home) => {
        record(home);
        writeFileSync(
          path.join(home, "resume-fails"),
          JSON.stringify({
            message: "The local model stack is not ready.",
            details: { code },
          }),
        );
      });
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      expect(f.showStartFailed).toHaveBeenCalledWith(
        `The local model stack is not ready. ${action}`,
      );
      await f.host.stop("quit");
    },
  );

  it("says why the local model stack is not ready, from its reason code", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-fails"),
        JSON.stringify({
          message:
            "The upstream tool could not verify the local stack binding.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            reasons: ["pi-extensions-unavailable", "gateway-unavailable"],
          },
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      "The local model's Pi can't load extensions, which every Linger run needs. The upstream tool could not verify the local stack binding. Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    );
    await f.host.stop("quit");
  });

  it.each([
    "STACK_REPLAN_FAILED",
    "STACK_PLAN_CHANGED",
    "STACK_APPROVAL_MISMATCH",
    "STACK_PLAN_INVALID",
  ])(
    "guides to Set Up Again when an upgraded client cannot re-apply the saved plan (%s)",
    async (causeCode) => {
      const root = tempDirectory();
      const archive = sourceArchive(root);
      const f = installedBy(archive);
      const previous = path.join(f.home, "desktop", "source", "previous");
      writeFileSync(
        path.join(f.home, "resume-fails"),
        JSON.stringify({
          message:
            "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            causeCode,
            reasons: ["deployment-unavailable"],
          },
        }),
      );
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      expect(f.showStartFailed).toHaveBeenCalledWith(
        "The local model service isn't running. Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved. Set Up Again to review a new plan or choose another AI runtime.",
      );
      // The older source record stays in place until the upgrade succeeds.
      expect(
        JSON.parse(
          readFileSync(
            path.join(f.home, "desktop", "local-server.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ repo: previous });
      await f.host.stop("quit");
    },
  );

  it("still offers Try Again when a local model resume failure is transient (STACK_APPLY_LOCKED)", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(
        path.join(home, "resume-fails"),
        JSON.stringify({
          message:
            "Local model installation or verification did not finish: Another local model operation is already running. Existing resources were preserved.",
          details: {
            code: "LOCAL_MODELS_RECOVERY_REQUIRED",
            causeCode: "STACK_APPLY_LOCKED",
            reasons: ["deployment-unavailable"],
          },
        }),
      );
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      "The local model service isn't running. Local model installation or verification did not finish: Another local model operation is already running. Existing resources were preserved. Try Again to apply the approved local model plan again, or Set Up Again to review a new plan or choose another AI runtime.",
    );
    await f.host.stop("quit");
  });

  it("recovers from an upgrade replan failure through Set Up Again by replanning automatically", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const api = installerApi([], {
      state: "waiting_user",
      errorCode: "LOCAL_MODELS_RECOVERY_REQUIRED",
      message: "The saved local model plan no longer fits.",
    });
    api.runtime.setupChoice = "local-models";
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async (url: string | URL | Request) => {
          if (String(url).startsWith("https://cdn.example/"))
            return new Response(archive.bytes);
          return new Response(null, { status: 200 });
        }) as typeof fetch,
      },
      enrolled,
      (home) => {
        const sources = path.join(home, "desktop", "source");
        unpackedSource(path.join(sources, "previous"));
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(sources, "previous"),
            origin: "http://localhost:3000",
            version: "0.1.4",
          }),
        );
        writeFileSync(
          path.join(home, "resume-fails"),
          JSON.stringify({
            message:
              "Local model installation or verification did not finish: The saved local model plan no longer fits this computer's current memory or model catalog. Existing resources were preserved.",
            details: {
              code: "LOCAL_MODELS_RECOVERY_REQUIRED",
              causeCode: "STACK_REPLAN_FAILED",
              reasons: ["deployment-unavailable"],
            },
          }),
        );
      },
      api,
    );
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(f.showStartFailed).toHaveBeenCalledWith(
      expect.stringContaining(
        "Set Up Again to review a new plan or choose another AI runtime.",
      ),
    );
    // Set Up Again forgets the stale local-server record and opens setup.
    const opened = vi.fn();
    f.bus.on("setup.open", opened);
    f.bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(existsSync(path.join(f.home, "desktop", "local-server.json"))).toBe(
      false,
    );
    // Re-installing with local models replans automatically and finishes on
    // the upgraded client's source package.
    await f.module.begin({ runtime: "local" });
    expect(f.api.retried).toEqual([{ localModelsReplan: true }]);
    expect(f.module.status().phase).toBe("ready");
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({
      repo: path.join(f.home, "desktop", "source", archive.sha256.slice(0, 16)),
      version: APP_VERSION,
    });
    await f.host.stop("quit");
  });

  it("starts the services again when the person tries again", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    rmSync(path.join(f.home, "resume-fails"));
    f.bus.emit("local-server.retry");
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.setServer).toHaveBeenCalledWith(
      "http://localhost:3000",
      "http://localhost:3000",
      { reason: "resume_ready" },
    );
    await f.host.stop("quit");
  });

  it("keeps the window on the server when the services still run", async () => {
    const f = fixture(
      {
        fetch: (async () =>
          new Response(null, { status: 200 })) as typeof fetch,
      },
      enrolled,
      record,
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(f.showStarting).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("shows setup instead of resuming a Quick Install that stopped before this computer connected", async () => {
    // The record is written once the server runs, before this computer
    // connects; the app quit or the computer went off in between.
    const f = fixture(
      withCheckout,
      { serverUrl: "http://localhost:3000" },
      (home) => {
        checkout(home);
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: path.join(home, "src"),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    expect(f.showStarting).not.toHaveBeenCalled();
    // Install on the setup page finishes it in the same place.
    await f.module.begin();
    expect(f.module.status().phase).toBe("ready");
    expect(installerArgs(f.home)).not.toContain("--resume");
    expect(f.signIn).toHaveBeenCalledOnce();
    expect(f.enroll).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("unpacks the source package again when its folder is gone", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(
      existsSync(path.join(repo(f.home), "scripts/source-native.mjs")),
    ).toBe(true);
    await f.host.stop("quit");
  });

  it("unpacks the source package again when its folder is damaged", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const repo = (home: string) =>
      path.join(home, "desktop", "source", archive.sha256.slice(0, 16));
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        // This app's own folder: the marker is there, package.json is gone.
        mkdirSync(path.join(repo(home), "scripts"), { recursive: true });
        writeFileSync(path.join(repo(home), "scripts/source-native.mjs"), "");
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: repo(home),
            origin: "http://localhost:3000",
            version: APP_VERSION,
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(repo(f.home));
    expect(
      JSON.parse(readFileSync(path.join(repo(f.home), "package.json"), "utf8")),
    ).toEqual({ name: "linger" });
    await f.host.stop("quit");
  });

  it("moves to the source package when the earlier Simplex app unpacked the one in use", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const legacy = (home: string) =>
      path.join(home, "desktop", "source", "simplex");
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        unpackedSource(legacy(home), "simplexai-coworkspace");
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo: legacy(home),
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    const args = installerArgs(f.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ repo: current });
    await vi.waitFor(() =>
      expect(readdirSync(sources)).toEqual([path.basename(current)]),
    );
    await f.host.stop("quit");
  });

  it("converts and resumes an earlier Simplex installation in a location the person chose", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const chosen = path.join(root, "chosen");
    const legacy = path.join(chosen, "desktop", "source", "simplex");
    const f = fixture(
      {
        sourceArchive: {
          url: "https://cdn.example/linger.tar.gz",
          sha256: archive.sha256,
        },
        fetch: (async () => new Response(archive.bytes)) as typeof fetch,
      },
      enrolled,
      (home) => {
        // The default home holds only the record and a setup that never
        // finished.
        legacyInstance(home);
        legacyInstance(chosen);
        unpackedSource(legacy, "simplexai-coworkspace");
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home: chosen,
            repo: legacy,
            origin: "http://localhost:3000",
          }),
        );
      },
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(instanceProject(f.home)).toBe("linger-desktop-1");
    expect(instanceProject(chosen)).toBe("linger-desktop-1");
    const current = path.join(
      chosen,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    const args = installerArgs(chosen);
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--home") + 1]).toBe(chosen);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(current);
    expect(existsSync(path.join(f.home, "desktop", "source"))).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: chosen,
      repo: current,
      origin: "http://localhost:3000",
      version: APP_VERSION,
    });
    await vi.waitFor(() =>
      expect(readdirSync(path.dirname(current))).toEqual([
        path.basename(current),
      ]),
    );
    await f.host.stop("quit");
  });

  it("holds the app back only for the instance in use when a conversion is skipped", async () => {
    const chosen = path.join(tempDirectory(), "chosen");
    const setup = (skips: string) => (home: string) => {
      legacyInstance(home);
      legacyInstance(chosen);
      writeFileSync(
        path.join(skips === "default" ? home : chosen, "migrate-skips"),
        "",
      );
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({
          home: chosen,
          repo: "/source",
          origin: "http://localhost:3000",
        }),
      );
    };
    const unused = fixture({}, enrolled, setup("default"));
    await unused.host.start();
    await waitForInstaller(() =>
      expect(unused.module.status().phase).toBe("ready"),
    );
    expect(instanceProject(unused.home)).toBe("simplex-desktop-1");
    await unused.host.stop("quit");

    rmSync(chosen, { recursive: true });
    const used = fixture({}, enrolled, setup("chosen"));
    await used.host.start();
    await waitForInstaller(() =>
      expect(used.module.status().phase).toBe("failed"),
    );
    expect(used.module.status().message).toMatch(
      /could not convert this computer's installation.*running 1 task/,
    );
    expect(used.showStartFailed).toHaveBeenCalledOnce();
    expect(existsSync(path.join(chosen, "installer", "args.json"))).toBe(false);
    await used.host.stop("quit");
  });

  it("prunes older sources in the background without blocking resume ready", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(root);
    const f = installedBy(archive);
    const sources = path.join(f.home, "desktop", "source");
    const current = path.join(sources, archive.sha256.slice(0, 16));
    let releasePrune!: (folders: Set<string>) => void;
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockImplementation(
        () =>
          new Promise<Set<string>>((resolve) => {
            releasePrune = resolve;
          }),
      );
    try {
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(f.setServer).toHaveBeenCalledWith(
        "http://localhost:3000",
        "http://localhost:3000",
        { reason: "resume_ready" },
      );
      // Old source stays until the background prune settles.
      expect(readdirSync(sources).sort()).toEqual(
        [path.basename(current), "previous"].sort(),
      );
      await vi.waitFor(() => expect(foldersSpy).toHaveBeenCalledOnce());
      releasePrune(new Set());
      await vi.waitFor(() =>
        expect(readdirSync(sources)).toEqual([path.basename(current)]),
      );
      await f.host.stop("quit");
    } finally {
      foldersSpy.mockRestore();
    }
  });

  const sha256Hex = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");

  const buildStagedUpdateBundle = (
    root: string,
    options: {
      target?: string;
      installerDir?: string;
      platform?: NodeJS.Platform;
      arch?: string;
      nativeSources?: readonly { readonly target: string }[];
      includeNode?: boolean;
      source?: ReturnType<typeof sourceArchive>;
      teamhubDigest?: string;
      runtimeDigest?: string;
      includeTool?: boolean;
      toolUrl?: string;
      toolBytes?: Buffer;
      toolSha256?: string;
      toolManifestSha256?: string;
      sourceFiles?: readonly string[];
    },
  ) => {
    const target = options.target ?? `${process.platform}-${process.arch}`;
    const staged = path.join(root, "Staged.app");
    const installerDir =
      options.installerDir ??
      path.join(staged, "Contents", "Resources", "app", "dist", "installer");
    mkdirSync(installerDir, { recursive: true });
    if (options.includeTool !== false || options.nativeSources !== undefined) {
      const distribution: Record<string, unknown> = {
        platform: options.platform ?? process.platform,
        arch: options.arch ?? process.arch,
      };
      if (options.nativeSources !== undefined) {
        distribution.nativeSources = options.nativeSources;
      }
      if (options.includeTool !== false) {
        distribution.localmodelsTool = {
          url: options.toolUrl ?? "https://cdn.example/localmodels.tgz",
          sha256: options.toolSha256 ?? sha256Hex(options.toolBytes ?? "tool"),
          bytes: options.toolBytes?.length ?? 4,
          sourceCommit: "a".repeat(40),
          manifestSha256: options.toolManifestSha256 ?? sha256Hex("manifest"),
        };
      }
      writeFileSync(
        path.join(installerDir, "distribution.json"),
        JSON.stringify(distribution),
      );
    }
    if (options.source) {
      const sourceDir = path.join(installerDir, "source");
      mkdirSync(sourceDir, { recursive: true });
      for (const name of options.sourceFiles ?? ["linger.tar.gz"])
        writeFileSync(path.join(sourceDir, name), options.source.bytes);
    }
    if (options.teamhubDigest) {
      const teamhubDir = path.join(installerDir, "native", `teamhub-${target}`);
      mkdirSync(teamhubDir, { recursive: true });
      const binaries = Object.fromEntries(
        ["teamhub", "migrate", "account"].map((command) => {
          writeFileSync(path.join(teamhubDir, command), command, {
            mode: 0o755,
          });
          return [
            command,
            {
              file: command,
              sha256: sha256Hex(command),
              bytes: command.length,
            },
          ];
        }),
      );
      writeFileSync(
        path.join(teamhubDir, "manifest.json"),
        JSON.stringify({
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: options.teamhubDigest,
          goVersion: "1.26.5",
          binaries,
        }),
      );
    }
    const runtimeDir = path.join(installerDir, "native", `runtime-${target}`);
    if (options.runtimeDigest) {
      mkdirSync(path.join(runtimeDir, "runtime", "web", "dist"), {
        recursive: true,
      });
      mkdirSync(path.join(runtimeDir, "runtime", "node-services", "dist"), {
        recursive: true,
      });
      const files: Record<string, string> = {
        "web/static-host.mjs": "console.log('ok');",
        "web/dist/index.html": "<html></html>",
        "node-services/dist/main.js": "console.log('main');",
        "node-services/dist/supervisor.js": "console.log('sup');",
      };
      const manifestFiles: Record<string, { bytes: number; sha256: string }> =
        {};
      for (const [rel, body] of Object.entries(files)) {
        writeFileSync(path.join(runtimeDir, "runtime", rel), body);
        manifestFiles[rel] = {
          bytes: Buffer.byteLength(body),
          sha256: sha256Hex(body),
        };
      }
      const filesJson = JSON.stringify({
        schema: 1,
        target,
        sourceCommit: "a".repeat(40),
        sourceArchiveSha256: options.runtimeDigest,
        files: manifestFiles,
      });
      writeFileSync(path.join(runtimeDir, "runtime", "files.json"), filesJson);
      let nodeManifest:
        | {
            readonly version: string;
            readonly file: string;
            readonly sha256: string;
          }
        | undefined;
      if (options.includeNode) {
        mkdirSync(path.join(runtimeDir, "node", "bin"), { recursive: true });
        fixtureNode(path.join(runtimeDir, "node", "bin", "node"));
        nodeManifest = {
          version: NODE_RUNTIME_VERSION,
          file: "node/bin/node",
          sha256: sha256Hex(readFileSync(process.execPath)),
        };
      }
      writeFileSync(
        path.join(runtimeDir, "manifest.json"),
        JSON.stringify({
          target,
          sourceCommit: "a".repeat(40),
          sourceArchiveSha256: options.runtimeDigest,
          layout: "directory",
          directory: {
            file: "runtime/files.json",
            sha256: sha256Hex(filesJson),
          },
          ...(nodeManifest ? { node: nodeManifest } : {}),
        }),
      );
    }
    return { staged, installerDir, runtimeDir };
  };

  const buildLocalmodelsArchive = (root: string) => {
    const pkg = path.join(root, "kit", "package");
    mkdirSync(path.join(pkg, "python"), { recursive: true });
    mkdirSync(path.join(pkg, "modules", "localmodels"), { recursive: true });
    writeFileSync(path.join(pkg, "python", "python"), "py", { mode: 0o755 });
    writeFileSync(
      path.join(pkg, "modules", "localmodels", "__init__.py"),
      "kit",
    );
    const manifestBody = JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      arch: process.arch,
      sourceCommit: "a".repeat(40),
      python: "python/python",
      moduleDir: "modules",
      assets: {
        "python/python": sha256Hex("py"),
        "modules/localmodels/__init__.py": sha256Hex("kit"),
      },
    });
    writeFileSync(path.join(pkg, "tool.json"), manifestBody);
    const tgz = path.join(root, "localmodels.tgz");
    execFileSync(
      process.platform === "win32" ? "tar.exe" : "tar",
      ["-czf", tgz, "-C", path.join(root, "kit"), "package"],
      { env: { ...process.env, COPYFILE_DISABLE: "1" } },
    );
    const bytes = readFileSync(tgz);
    return {
      bytes,
      sha256: sha256Hex(bytes),
      manifestSha256: sha256Hex(manifestBody),
    };
  };

  it.skipIf(process.platform !== "darwin")(
    "clears macOS quarantine from copied runtime files when present and handles clean bundles",
    async () => {
      for (const quarantined of [true, false]) {
        const f = fixture();
        const archive = sourceArchive(f.root);
        const installer = path.join(f.root, "installer");
        const { runtimeDir } = buildStagedUpdateBundle(f.root, {
          target: "darwin-arm64",
          installerDir: installer,
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
          source: archive,
          runtimeDigest: archive.sha256,
          includeTool: false,
          includeNode: true,
        });
        if (quarantined) {
          execFileSync("/usr/bin/xattr", [
            "-w",
            "com.apple.quarantine",
            "0081;66000000;Chrome;",
            path.join(runtimeDir, "runtime"),
          ]);
          execFileSync("/usr/bin/xattr", [
            "-w",
            "com.apple.quarantine",
            "0081;66000000;Chrome;",
            path.join(runtimeDir, "runtime", "web", "static-host.mjs"),
          ]);
        }
        await new LocalServerModule({
          home: f.home,
          version: APP_VERSION,
          installerDirectory: installer,
          platform: "darwin",
          arch: "arm64",
          sourceArchive: {
            file: "source/linger.tar.gz",
            sha256: archive.sha256,
          },
          signIn: f.signIn,
        })
          .begin()
          .catch(() => undefined);
        const offline = path.join(
          f.home,
          "desktop",
          "source",
          archive.sha256.slice(0, 16),
          ".simplexai-runtime",
          "offline",
        );
        const copiedScript = path.join(offline, "web", "static-host.mjs");
        expect(existsSync(copiedScript)).toBe(true);
        expect(existsSync(path.join(offline, "verified.json"))).toBe(true);
        expect(() =>
          execFileSync(
            "/usr/bin/xattr",
            ["-p", "com.apple.quarantine", copiedScript],
            { stdio: "pipe" },
          ),
        ).toThrow();
      }
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "clears macOS quarantine from a copied shared Node.js binary when present",
    async () => {
      const nodeDir = (home: string) =>
        path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
      const f = fixture({}, {}, (home) =>
        rmSync(nodeDir(home), { recursive: true, force: true }),
      );
      const resources = path.join(
        f.root,
        "Linger.app",
        "Contents",
        "Resources",
      );
      const installer = path.join(resources, "app", "dist", "installer");
      mkdirSync(installer, { recursive: true });
      writeFileSync(
        path.join(installer, "installer.js"),
        readFileSync(path.join(f.root, "installer", "installer.js")),
      );
      writeFileSync(
        path.join(installer, "distribution.json"),
        JSON.stringify({
          platform: "darwin",
          arch: "arm64",
          nativeSources: [{ target: "darwin-arm64" }],
        }),
      );
      const sharedNode = path.join(resources, "runtime", "bin", "node");
      mkdirSync(path.dirname(sharedNode), { recursive: true });
      const nodeBytes = Buffer.from("#!/bin/sh\nexit 1\n");
      writeFileSync(sharedNode, nodeBytes, { mode: 0o755 });
      execFileSync("/usr/bin/xattr", [
        "-w",
        "com.apple.quarantine",
        "0081;66000000;Chrome;",
        sharedNode,
      ]);
      const bundle = path.join(installer, "native", "runtime-darwin-arm64");
      mkdirSync(bundle, { recursive: true });
      writeFileSync(
        path.join(bundle, "manifest.json"),
        JSON.stringify({
          target: "darwin-arm64",
          sourceArchiveSha256: "a".repeat(64),
          layout: "directory",
          node: {
            version: NODE_RUNTIME_VERSION,
            shared: true,
            binary: "runtime/bin/node",
            sha256: sha256Hex(nodeBytes),
            bytes: nodeBytes.length,
          },
        }),
      );
      const archive = sourceArchive(f.root);
      mkdirSync(path.join(installer, "source"), { recursive: true });
      writeFileSync(
        path.join(installer, "source", "linger.tar.gz"),
        archive.bytes,
      );
      await new LocalServerModule({
        home: f.home,
        version: APP_VERSION,
        installerDirectory: installer,
        platform: "darwin",
        arch: "arm64",
        sourceArchive: { file: "source/linger.tar.gz", sha256: archive.sha256 },
        signIn: f.signIn,
      })
        .begin()
        .catch(() => undefined);
      const copied = path.join(nodeDir(f.home), "bin", "node");
      expect(existsSync(copied)).toBe(true);
      expect(() =>
        execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", copied], {
          stdio: "pipe",
        }),
      ).toThrow();
    },
  );

  it("pre-fetches localmodelsTool from a staged app bundle for locally enrolled installations", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const tool = buildLocalmodelsArchive(root);
      const { staged } = buildStagedUpdateBundle(root, {
        toolBytes: tool.bytes,
        toolSha256: tool.sha256,
        toolManifestSha256: tool.manifestSha256,
      });
      const toolSource = {
        url: "https://cdn.example/localmodels.tgz",
        sha256: tool.sha256,
        bytes: tool.bytes.length,
        sourceCommit: "a".repeat(40),
        manifestSha256: tool.manifestSha256,
      };

      let fetchCalls = 0;
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === toolSource.url) {
          fetchCalls += 1;
          return new Response(tool.bytes, {
            headers: { "content-length": String(tool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      // Without a local installation record, nothing is downloaded.
      const unconfigured = fixture({ fetch: fetcher }, {});
      await unconfigured.host.start();
      await unconfigured.module.prepareUpdateTool(
        staged,
        new AbortController().signal,
      );
      expect(fetchCalls).toBe(0);
      await unconfigured.host.stop("quit");

      // Enrolled local installation pre-fetches into its configured home.
      const customHome = path.join(tempDirectory(), "custom-home");
      mkdirSync(path.join(customHome, "tools", "localmodels"), {
        recursive: true,
      });
      writeFileSync(
        path.join(customHome, "region.json"),
        JSON.stringify({
          schema: 1,
          region: "global",
          resolved_at: new Date().toISOString(),
          method: "probe",
        }),
      );
      const f = fixture({ fetch: fetcher }, enrolled, (home) => {
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home: customHome,
            repo: "/source",
            origin: "http://localhost:3000",
          }),
        );
      });
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(fetchCalls).toBe(1);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_tool_prepared",
        expect.objectContaining({
          sha256: toolSource.sha256.slice(0, 12),
        }),
      );

      // Re-using the cached kit later (repeat prepare or ensureLocalmodelsTool) makes zero network requests.
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      const resolved = await ensureLocalmodelsTool(
        customHome,
        {},
        { source: toolSource },
      );
      expect(resolved.moduleDir).toBe(
        path.join(
          customHome,
          "tools",
          "localmodels",
          toolSource.sha256,
          "modules",
        ),
      );
      expect(fetchCalls).toBe(1);
      await f.host.stop("quit");
    } finally {
      info.mockRestore();
    }
  });

  const deferred = <T = void>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const okFetch = (async () => new Response("ok")) as typeof fetch;

  const startEnrolledLocalServer = async (options: {
    readonly root?: string;
    readonly currentArchive?: ReturnType<typeof sourceArchive>;
    readonly repoName?: string;
    readonly version?: string;
    readonly resumeFails?: boolean;
    readonly region?: boolean;
    readonly fetch?: typeof fetch;
    readonly rename?: LocalServerOptions["rename"];
    readonly setup?: (home: string, repo: string) => void;
  }) => {
    const repoName = options.repoName ?? "active";
    const f = fixture(
      {
        platform: process.platform,
        arch: process.arch,
        glibcVersion: "2.35",
        ...(options.currentArchive
          ? {
              sourceArchive: {
                file: "source/linger.tar.gz",
                sha256: options.currentArchive.sha256,
              },
            }
          : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.rename ? { rename: options.rename } : {}),
      },
      enrolled,
      (home) => {
        const repo = path.join(home, "desktop", "source", repoName);
        unpackedSource(repo);
        mkdirSync(path.join(home, "desktop"), { recursive: true });
        writeFileSync(
          path.join(home, "desktop", "local-server.json"),
          JSON.stringify({
            home,
            repo,
            origin: "http://localhost:3000",
            ...(options.version ? { version: options.version } : {}),
          }),
        );
        if (options.resumeFails) {
          writeFileSync(path.join(home, "resume-fails"), "");
        }
        if (options.region) {
          writeFileSync(
            path.join(home, "region.json"),
            JSON.stringify({
              schema: 1,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );
        }
        options.setup?.(home, repo);
      },
      installerApi(),
      options.root,
    );
    if (
      options.currentArchive &&
      repoName !== options.currentArchive.sha256.slice(0, 16)
    ) {
      mkdirSync(path.join(f.root, "installer", "source"), { recursive: true });
      writeFileSync(
        path.join(f.root, "installer", "source", "linger.tar.gz"),
        options.currentArchive.bytes,
      );
    }
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe(
        options.resumeFails ? "failed" : "ready",
      ),
    );
    return f;
  };

  it("pre-stages bundled source, teamhub, and runtime without changing status or getting pruned", async () => {
    const info = vi.spyOn(silentLog, "info");
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockResolvedValue(new Set());
    try {
      const root = tempDirectory();
      const tool = buildLocalmodelsArchive(root);
      const nextArchive = sourceArchive(path.join(root, "next-src"), "next");
      const currentArchive = sourceArchive(path.join(root, "curr-src"), "curr");
      const { staged } = buildStagedUpdateBundle(root, {
        source: nextArchive,
        teamhubDigest: nextArchive.sha256,
        runtimeDigest: nextArchive.sha256,
        toolBytes: tool.bytes,
        toolSha256: tool.sha256,
        toolManifestSha256: tool.manifestSha256,
      });

      let fetchCalls = 0;
      let failToolDownload = false;
      const fetcher = (async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === "https://cdn.example/localmodels.tgz") {
          fetchCalls += 1;
          if (failToolDownload) return new Response(null, { status: 404 });
          return new Response(tool.bytes, {
            headers: { "content-length": String(tool.bytes.length) },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      // Start with a failed resume so `record` still points to `previous`,
      // letting us verify both status-preservation after ready and prune protection.
      const f = await startEnrolledLocalServer({
        currentArchive,
        repoName: "previous",
        resumeFails: true,
        region: true,
        fetch: fetcher,
      });

      // Even if the online tool download fails offline, the bundled source +
      // teamhub + runtime still finish pre-staging before prepareUpdateTool throws.
      failToolDownload = true;
      await expect(
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ).rejects.toThrow();

      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(preStaged, ".simplexai-runtime/prebuilt/teamhub"),
          "utf8",
        ),
      ).toBe("teamhub");
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      expect(info).toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.objectContaining({
          source: path.basename(preStaged),
        }),
      );

      // Retry to reach ready, triggering #schedulePruneSources on `previous`.
      rmSync(path.join(f.home, "resume-fails"));
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(() =>
        expect(
          existsSync(path.join(f.home, "desktop", "source", "previous")),
        ).toBe(false),
      );
      expect(existsSync(preStaged)).toBe(true);

      // While ready, preparing concurrently must not mutate status or emit changed.
      failToolDownload = false;
      const beforeStatus = f.module.status();
      const changed = vi.fn();
      const offChanged = f.bus.on("local-server.changed", changed);
      await Promise.all([
        f.module.prepareUpdateTool(staged, new AbortController().signal),
        f.module.prepareUpdateTool(staged, new AbortController().signal),
      ]);
      offChanged();
      expect(changed).not.toHaveBeenCalled();
      expect(f.module.status()).toEqual(beforeStatus);
      const callsAfterPrepare = fetchCalls;
      expect(callsAfterPrepare).toBeGreaterThanOrEqual(2);
      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(fetchCalls).toBe(callsAfterPrepare);
      const resolved = await ensureLocalmodelsTool(
        f.home,
        {},
        {
          source: {
            url: "https://cdn.example/localmodels.tgz",
            sha256: tool.sha256,
            bytes: tool.bytes.length,
            sourceCommit: "a".repeat(40),
            manifestSha256: tool.manifestSha256,
          },
        },
      );
      expect(resolved.moduleDir).toBe(
        path.join(f.home, "tools", "localmodels", tool.sha256, "modules"),
      );
      await f.host.stop("quit");
    } finally {
      foldersSpy.mockRestore();
      info.mockRestore();
    }
  });

  it("reuses a pre-staged source checkout on update resume without re-extracting", async () => {
    const root = tempDirectory();
    const target = `${process.platform}-${process.arch}`;
    const prevArchive = sourceArchive(path.join(root, "prev"), "prev");
    const nextArchive = sourceArchive(path.join(root, "next"), "next");
    const { staged, installerDir: stagedInstallerDir } =
      buildStagedUpdateBundle(root, {
        target,
        source: nextArchive,
        teamhubDigest: nextArchive.sha256,
        runtimeDigest: nextArchive.sha256,
        includeTool: false,
      });

    const oldApp = await startEnrolledLocalServer({
      currentArchive: prevArchive,
      repoName: prevArchive.sha256.slice(0, 16),
      version: "0.16.0",
    });
    await oldApp.module.prepareUpdateTool(staged, new AbortController().signal);
    await oldApp.host.stop("quit");

    const preStaged = path.join(
      oldApp.home,
      "desktop",
      "source",
      nextArchive.sha256.slice(0, 16),
    );
    writeFileSync(path.join(preStaged, "pre-staged-marker"), "kept");
    const offlineVerifiedFile = path.join(
      preStaged,
      ".simplexai-runtime/offline/verified.json",
    );
    const offlineVerifiedBody = readFileSync(offlineVerifiedFile, "utf8");

    // Launch the updated version using the same home; omit the bundled tarball in
    // its installerDirectory so resume succeeds only if it reuses the pre-staged tree.
    const nextInstallerDir = path.join(root, "next-installer");
    mkdirSync(nextInstallerDir, { recursive: true });
    cpSync(
      path.join(stagedInstallerDir, "native"),
      path.join(nextInstallerDir, "native"),
      { recursive: true },
    );
    writeFileSync(path.join(nextInstallerDir, "installer.js"), FAKE_INSTALLER);
    writeFileSync(
      path.join(nextInstallerDir, "package.json"),
      '{"type":"commonjs"}',
    );
    writeFileSync(
      path.join(nextInstallerDir, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        nativeSources: [{ target }],
      }),
    );
    const nextApp = fixture(
      {
        home: oldApp.home,
        platform: process.platform,
        arch: process.arch,
        glibcVersion: "2.35",
        installerDirectory: nextInstallerDir,
        sourceArchive: {
          file: "source/linger.tar.gz",
          sha256: nextArchive.sha256,
        },
        fetch: okFetch,
      },
      enrolled,
    );
    await nextApp.host.start();
    await waitForInstaller(() =>
      expect(nextApp.module.status().phase).toBe("ready"),
    );
    const args = installerArgs(oldApp.home);
    expect(args[args.indexOf("--source-repo") + 1]).toBe(preStaged);
    expect(
      readFileSync(path.join(preStaged, "pre-staged-marker"), "utf8"),
    ).toBe("kept");
    expect(readFileSync(offlineVerifiedFile, "utf8")).toBe(offlineVerifiedBody);
    await nextApp.host.stop("quit");
  });

  it("cleans up partial staging and keeps records untouched on abort or invalid manifests", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const targetDirName = archive.sha256.slice(0, 16);

    // Missing manifests and disagreeing manifests skip pre-staging without error.
    const noManifestBundle = buildStagedUpdateBundle(
      path.join(root, "no-manifest"),
      { source: archive, includeTool: false },
    );
    const mismatchBundle = buildStagedUpdateBundle(
      path.join(root, "mismatch"),
      {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: "f".repeat(64),
        includeTool: false,
      },
    );
    const multiArchiveBundle = buildStagedUpdateBundle(
      path.join(root, "multi"),
      {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: archive.sha256,
        includeTool: false,
        sourceFiles: ["a.tar.gz", "b.tar.gz"],
      },
    );

    const controller = new AbortController();
    const runtimeController = new AbortController();
    let seenPartial: string | undefined;
    let seenRuntimePartial: string | undefined;
    let activeAbort = controller;
    const f = await startEnrolledLocalServer({
      repoName: "active",
      version: "0.16.0",
      rename: async (from, to) => {
        if (from.endsWith(".partial")) {
          if (activeAbort === controller) {
            seenPartial = from;
            expect(existsSync(from)).toBe(true);
            controller.abort();
            throw controller.signal.reason;
          }
          if (from.endsWith(path.join("offline.partial"))) {
            seenRuntimePartial = from;
            expect(existsSync(from)).toBe(true);
            runtimeController.abort();
            throw runtimeController.signal.reason;
          }
        }
        await rename(from, to);
      },
    });

    for (const bundle of [
      noManifestBundle.staged,
      mismatchBundle.staged,
      multiArchiveBundle.staged,
    ]) {
      await f.module.prepareUpdateTool(bundle, new AbortController().signal);
    }
    const preStaged = path.join(f.home, "desktop", "source", targetDirName);
    expect(existsSync(preStaged)).toBe(false);

    // Abort mid-extraction during publish: cleans up `.partial` and leaves record intact.
    const validBundle = buildStagedUpdateBundle(path.join(root, "valid"), {
      source: archive,
      teamhubDigest: archive.sha256,
      runtimeDigest: archive.sha256,
      includeTool: false,
    });
    await expect(
      f.module.prepareUpdateTool(validBundle.staged, controller.signal),
    ).rejects.toThrow();
    expect(seenPartial).toBe(`${preStaged}.partial`);
    expect(existsSync(`${preStaged}.partial`)).toBe(false);
    expect(existsSync(preStaged)).toBe(false);

    // Abort mid-runtime copy after source extraction succeeds: cleans up
    // offline.partial and leaves existing records untouched.
    activeAbort = runtimeController;
    await expect(
      f.module.prepareUpdateTool(validBundle.staged, runtimeController.signal),
    ).rejects.toThrow();
    const offline = path.join(preStaged, ".simplexai-runtime", "offline");
    expect(seenRuntimePartial).toBe(`${offline}.partial`);
    expect(existsSync(`${offline}.partial`)).toBe(false);
    expect(existsSync(offline)).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toEqual({
      home: f.home,
      repo: path.join(f.home, "desktop", "source", "active"),
      origin: "http://localhost:3000",
      version: "0.16.0",
    });
    await f.host.stop("quit");
  });

  it("keeps pre-staged source protection refcounted when one concurrent caller aborts before SOURCE_MARKER exists", async () => {
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockResolvedValue(new Set());
    try {
      const root = tempDirectory();
      const currArchive = sourceArchive(path.join(root, "curr"), "curr");
      const v2Archive = sourceArchive(path.join(root, "v2"), "v2");
      const v3Archive = sourceArchive(path.join(root, "v3"), "v3");
      const v2Bundle = buildStagedUpdateBundle(path.join(root, "s2"), {
        source: v2Archive,
        teamhubDigest: v2Archive.sha256,
        runtimeDigest: v2Archive.sha256,
        includeTool: false,
      });
      const v3Bundle = buildStagedUpdateBundle(path.join(root, "s3"), {
        source: v3Archive,
        teamhubDigest: v3Archive.sha256,
        runtimeDigest: v3Archive.sha256,
        includeTool: false,
      });

      const v2Dir = path.join(
        root,
        "home",
        "desktop",
        "source",
        v2Archive.sha256.slice(0, 16),
      );
      const v3Dir = path.join(
        root,
        "home",
        "desktop",
        "source",
        v3Archive.sha256.slice(0, 16),
      );

      let v2PublishCount = 0;
      const v2Reached = deferred();
      const allowV2Publish = deferred();
      const v3Reached = deferred();
      const allowV3Publish = deferred();

      const c1 = new AbortController();
      const c2 = new AbortController();
      const c3 = new AbortController();
      const c4 = new AbortController();

      const f = await startEnrolledLocalServer({
        root,
        currentArchive: currArchive,
        repoName: "previous",
        resumeFails: true,
        fetch: okFetch,
        rename: async (from, to) => {
          if (from === `${v2Dir}.partial`) {
            v2PublishCount += 1;
            if (v2PublishCount === 1) {
              v2Reached.resolve();
              await allowV2Publish.promise;
              if (c1.signal.aborted) throw c1.signal.reason;
            }
          } else if (from === `${v3Dir}.partial`) {
            v3Reached.resolve();
            await allowV3Publish.promise;
          }
          await rename(from, to);
        },
      });

      // Case 1: Active caller c1 aborts before SOURCE_MARKER exists while sibling c2 waits and succeeds.
      const p1 = f.module.prepareUpdateTool(v2Bundle.staged, c1.signal);
      await v2Reached.promise;
      const p2 = f.module.prepareUpdateTool(v2Bundle.staged, c2.signal);
      await delay(15);
      c1.abort();
      allowV2Publish.resolve();
      await expect(p1).rejects.toThrow();
      await p2;
      expect(existsSync(path.join(v2Dir, "scripts/source-native.mjs"))).toBe(
        true,
      );

      // Case 2: Second caller c4 aborts before SOURCE_MARKER exists while active caller c3 is still staging.
      const p3 = f.module.prepareUpdateTool(v3Bundle.staged, c3.signal);
      await v3Reached.promise;
      const p4 = f.module.prepareUpdateTool(v3Bundle.staged, c4.signal);
      await delay(15);
      c4.abort();
      await expect(p4).rejects.toThrow();
      allowV3Publish.resolve();
      await p3;
      expect(existsSync(path.join(v3Dir, "scripts/source-native.mjs"))).toBe(
        true,
      );

      // Trigger #schedulePruneSources via resume retry; previous is deleted while v2 & v3 remain.
      rmSync(path.join(f.home, "resume-fails"));
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await vi.waitFor(() =>
        expect(
          existsSync(path.join(f.home, "desktop", "source", "previous")),
        ).toBe(false),
      );
      expect(existsSync(v2Dir)).toBe(true);
      expect(existsSync(v3Dir)).toBe(true);
      await f.host.stop("quit");
    } finally {
      foldersSpy.mockRestore();
    }
  });

  it("blocks #stageDirectory until an active prune completes so concurrent staging finishes intact", async () => {
    const root = tempDirectory();
    const currArchive = sourceArchive(path.join(root, "curr"), "curr");
    const nextArchive = sourceArchive(path.join(root, "next"), "next");
    const { staged } = buildStagedUpdateBundle(path.join(root, "s2"), {
      source: nextArchive,
      teamhubDigest: nextArchive.sha256,
      runtimeDigest: nextArchive.sha256,
      includeTool: false,
    });

    const pruneStarted = deferred();
    const releasePrune = deferred<Set<string>>();
    const foldersSpy = vi
      .spyOn(nativeProcess, "foldersInUse")
      .mockImplementationOnce(() => {
        pruneStarted.resolve();
        return releasePrune.promise;
      })
      .mockResolvedValue(new Set());

    try {
      const f = await startEnrolledLocalServer({
        currentArchive: currArchive,
        repoName: "previous",
        fetch: okFetch,
        setup: (home) => {
          // Leftover damaged directory matching nextArchive hash that prune will inspect.
          const damaged = path.join(
            home,
            "desktop",
            "source",
            nextArchive.sha256.slice(0, 16),
          );
          mkdirSync(damaged, { recursive: true });
          writeFileSync(path.join(damaged, "junk.txt"), "damaged");
        },
      });
      await pruneStarted.promise;

      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        nextArchive.sha256.slice(0, 16),
      );
      const prep = f.module.prepareUpdateTool(
        staged,
        new AbortController().signal,
      );
      await delay(20);
      // Staging must wait until the in-flight prune settles before touching preStaged.
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(false);

      releasePrune.resolve(new Set());
      await prep;
      expect(
        existsSync(path.join(f.home, "desktop", "source", "previous")),
      ).toBe(false);
      expect(
        existsSync(path.join(preStaged, "scripts/source-native.mjs")),
      ).toBe(true);
      expect(
        readFileSync(
          path.join(preStaged, ".simplexai-runtime/prebuilt/teamhub"),
          "utf8",
        ),
      ).toBe("teamhub");
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      await f.host.stop("quit");
    } finally {
      foldersSpy.mockRestore();
    }
  });

  it("drains all asset cleanups in #ensureSourceAssets before allowing a waiting caller to retry", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
      source: archive,
      teamhubDigest: archive.sha256,
      runtimeDigest: archive.sha256,
      includeTool: false,
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    let offlineRenameCalls = 0;
    const cleanupStarted = deferred();
    const allowCleanupFinish = deferred();

    const realRemoveRetrying = fsRetry.removeRetrying;
    let holdFirstOfflinePartialCleanup = false;
    const removeSpy = vi
      .spyOn(fsRetry, "removeRetrying")
      .mockImplementation(async (targetPath) => {
        if (
          holdFirstOfflinePartialCleanup &&
          targetPath.endsWith(path.join("offline.partial"))
        ) {
          holdFirstOfflinePartialCleanup = false;
          cleanupStarted.resolve();
          await allowCleanupFinish.promise;
        }
        return realRemoveRetrying(targetPath);
      });

    try {
      const f = await startEnrolledLocalServer({
        repoName: "active",
        rename: async (from, to) => {
          if (from.endsWith(path.join("offline.partial"))) {
            offlineRenameCalls += 1;
            if (offlineRenameCalls === 1) {
              holdFirstOfflinePartialCleanup = true;
              c1.abort();
              throw c1.signal.reason;
            }
          }
          await rename(from, to);
        },
      });

      const p1 = f.module.prepareUpdateTool(staged, c1.signal);
      await cleanupStarted.promise;

      // Second caller enters while c1's offline.partial cleanup is still in flight.
      const p2 = f.module.prepareUpdateTool(staged, c2.signal);
      await delay(20);
      expect(offlineRenameCalls).toBe(1);

      allowCleanupFinish.resolve();
      await expect(p1).rejects.toThrow();
      await p2;
      expect(offlineRenameCalls).toBe(2);
      const preStaged = path.join(
        f.home,
        "desktop",
        "source",
        archive.sha256.slice(0, 16),
      );
      expect(
        existsSync(
          path.join(preStaged, ".simplexai-runtime/offline/verified.json"),
        ),
      ).toBe(true);
      expect(
        existsSync(path.join(preStaged, ".simplexai-runtime/offline.partial")),
      ).toBe(false);
      await f.host.stop("quit");
    } finally {
      removeSpy.mockRestore();
    }
  });

  it("skips pre-staging when the staged source hash matches the active record.repo", async () => {
    const info = vi.spyOn(silentLog, "info");
    try {
      const root = tempDirectory();
      const archive = sourceArchive(path.join(root, "src"));
      const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
        source: archive,
        teamhubDigest: archive.sha256,
        runtimeDigest: archive.sha256,
        includeTool: false,
      });

      const renameSpy = vi.fn(async (from: string, to: string) => {
        await rename(from, to);
      });
      const f = await startEnrolledLocalServer({
        currentArchive: archive,
        repoName: archive.sha256.slice(0, 16),
        rename: renameSpy,
        setup: (_home, active) => {
          writeFileSync(path.join(active, "live-sentinel.txt"), "live");
          mkdirSync(path.join(active, ".simplexai-runtime/prebuilt"), {
            recursive: true,
          });
          writeFileSync(
            path.join(active, ".simplexai-runtime/prebuilt/sentinel.txt"),
            "prebuilt",
          );
          mkdirSync(path.join(active, ".simplexai-runtime/offline"), {
            recursive: true,
          });
          // Intentionally omit verified.json so running #ensureNativeRuntime would have removed offline.
          writeFileSync(
            path.join(active, ".simplexai-runtime/offline/sentinel.txt"),
            "offline",
          );
        },
      });

      await f.module.prepareUpdateTool(staged, new AbortController().signal);
      expect(renameSpy).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalledWith(
        "local_server.update_source_prepared",
        expect.anything(),
      );
      const active = path.join(
        f.home,
        "desktop",
        "source",
        archive.sha256.slice(0, 16),
      );
      expect(readFileSync(path.join(active, "live-sentinel.txt"), "utf8")).toBe(
        "live",
      );
      expect(
        readFileSync(
          path.join(active, ".simplexai-runtime/prebuilt/sentinel.txt"),
          "utf8",
        ),
      ).toBe("prebuilt");
      expect(
        readFileSync(
          path.join(active, ".simplexai-runtime/offline/sentinel.txt"),
          "utf8",
        ),
      ).toBe("offline");
      await f.host.stop("quit");
    } finally {
      info.mockRestore();
    }
  });

  it("removes both prebuilt and prebuilt.verified.json when aborting during or right after TeamHub binary install", async () => {
    const root = tempDirectory();
    const archive = sourceArchive(path.join(root, "src"));
    const { staged } = buildStagedUpdateBundle(path.join(root, "s"), {
      source: archive,
      teamhubDigest: archive.sha256,
      includeTool: false,
    });

    const f = await startEnrolledLocalServer({ repoName: "active" });

    const preStaged = path.join(
      f.home,
      "desktop",
      "source",
      archive.sha256.slice(0, 16),
    );
    const binaryDir = path.join(preStaged, ".simplexai-runtime/prebuilt");
    const stampFile = teamhubBinaries.teamhubBinaryStampsFile(binaryDir);

    // Case 1: Abort during installTeamhubBinaries right as stamps are written.
    const realWriteStamps = verifiedStamps.writeSettledStamps;
    const c1 = new AbortController();
    const stampSpy = vi
      .spyOn(verifiedStamps, "writeSettledStamps")
      .mockImplementationOnce(async (file, digest, stamps) => {
        await realWriteStamps(file, digest, stamps);
        expect(existsSync(binaryDir)).toBe(true);
        expect(existsSync(stampFile)).toBe(true);
        c1.abort();
        throw c1.signal.reason;
      });
    try {
      await expect(
        f.module.prepareUpdateTool(staged, c1.signal),
      ).rejects.toThrow();
    } finally {
      stampSpy.mockRestore();
    }
    expect(existsSync(binaryDir)).toBe(false);
    expect(existsSync(stampFile)).toBe(false);

    // Case 2: Post-install abort right after installTeamhubBinaries returns "installed".
    const realInstallBinaries = teamhubBinaries.installTeamhubBinaries;
    const c2 = new AbortController();
    const installSpy = vi
      .spyOn(teamhubBinaries, "installTeamhubBinaries")
      .mockImplementationOnce(async (from, repo, expected) => {
        expect(expected.signal).toBeDefined();
        const state = await realInstallBinaries(from, repo, expected);
        expect(state).toBe("installed");
        expect(existsSync(binaryDir)).toBe(true);
        expect(existsSync(stampFile)).toBe(true);
        c2.abort();
        return state;
      });
    try {
      await expect(
        f.module.prepareUpdateTool(staged, c2.signal),
      ).rejects.toThrow();
    } finally {
      installSpy.mockRestore();
    }
    expect(existsSync(binaryDir)).toBe(false);
    expect(existsSync(stampFile)).toBe(false);
    await f.host.stop("quit");
  });

  it("forgets the installation and its enrollment when the person sets up again", async () => {
    const f = fixture({}, enrolled, (home) => {
      record(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    const opened = vi.fn();
    f.bus.on("setup.open", opened);
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    f.bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "desktop", "local-server.json"))).toBe(
      false,
    );
    expect(f.unenroll).toHaveBeenCalledOnce();
    expect(f.config().serverUrl).toBeUndefined();
    expect(f.loadServer).toHaveBeenCalledOnce();
    // Try Again has nothing left to start.
    rmSync(path.join(f.home, "installer", "args.json"));
    f.bus.emit("local-server.retry");
    await delay(50);
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });

  it("renews the same Computer ID across local-server reset and re-enrollment with retained daemon identity", async () => {
    const root = tempDirectory();
    const home = path.join(root, "home");
    const installerDirectory = path.join(root, "installer");
    mkdirSync(installerDirectory, { recursive: true });
    writeFileSync(
      path.join(installerDirectory, "installer.js"),
      FAKE_INSTALLER,
    );
    writeFileSync(
      path.join(installerDirectory, "package.json"),
      '{"type":"commonjs"}',
    );
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: "linux",
        arch: "x64",
        nativeSources: [{ target: "linux-x64" }],
      }),
    );
    const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
    mkdirSync(path.join(node, "bin"), { recursive: true });
    fixtureNode(path.join(node, "bin", "node"));
    checkout(home);

    const daemonIdentityFile = path.join(root, "state", "daemon-identity.json");
    mkdirSync(path.dirname(daemonIdentityFile), { recursive: true });
    const pubkey = Buffer.alloc(32, 5);
    writeFileSync(
      daemonIdentityFile,
      JSON.stringify({
        public_key: pubkey.toString("base64").replace(/=+$/, ""),
      }),
    );
    const expectedDaemonId = createHash("sha256")
      .update(pubkey)
      .digest("base64url");

    const computers: {
      readonly computer_id: string;
      readonly daemon_id: string | undefined;
      readonly owner_actor_id: string;
    }[] = [];
    const enrollmentBodies: Record<string, unknown>[] = [];
    let resetOccurred = false;
    let postResetPolls = 0;
    const api = installerApi();
    const teamhubToken = (computerId: string) =>
      `sr1.${Buffer.from(
        JSON.stringify({
          runner_id: computerId,
          tenant_owners: [{ tenant_id: "t1", owner_actor_id: "actor_ann" }],
        }),
      ).toString("base64url")}.${"s".repeat(43)}`;

    const fetcher = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "http://127.0.0.1:4321") return api.handle(url, init);
      if (url.pathname === "/v0/me")
        return Response.json({
          actors: [{ id: "actor_ann", kind: "human", tenant_id: "t1" }],
          server_capabilities: ["local_computer_enrollment_daemon_id"],
        });
      if (url.pathname === "/v0/tenants/t1/local-computer-enrollments") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        enrollmentBodies.push(body);
        const requestedId =
          typeof body.computer_id === "string" ? body.computer_id : undefined;
        const daemonId =
          typeof body.daemon_id === "string" ? body.daemon_id : undefined;
        const existing =
          computers.find((c) => c.computer_id === requestedId) ??
          (daemonId
            ? computers.find(
                (c) =>
                  c.daemon_id === daemonId && c.owner_actor_id === "actor_ann",
              )
            : undefined);
        const resolvedId =
          existing?.computer_id ?? `cmp_${String(computers.length + 1)}`;
        if (!existing) {
          computers.push({
            computer_id: resolvedId,
            daemon_id: daemonId,
            owner_actor_id: "actor_ann",
          });
        }
        return Response.json({
          enrollment_id: `enr_${resolvedId}`,
          computer_id: resolvedId,
          authorization_code: `code_${resolvedId}`,
          expires_at: "2026-11-18T00:00:00Z",
        });
      }
      if (url.pathname.startsWith("/v0/local-computer-enrollments/")) {
        const id = url.pathname.split("/")[3]!.replace(/^enr_/, "");
        return Response.json({
          computer_id: id,
          tenant_id: "t1",
          gateway_url: "wss://localhost:4319/v1/runner",
          gateway_token: teamhubToken(id),
          credential_expires_at: "2026-12-18T00:00:00Z",
        });
      }
      if (url.pathname === "/v0/tenants/t1/another-me")
        return Response.json({ agent_actor_id: "actor_anotherme_1" });
      if (url.pathname === "/v0/tenants/t1/rooms")
        return Response.json({ items: [{ name: "Getting Started" }] });
      if (url.pathname === "/v0/tenants/t1/local-computers") {
        const online = !resetOccurred || ++postResetPolls >= 2;
        return Response.json({
          items: computers.map((c) => ({
            computer_id: c.computer_id,
            status: online ? "online" : "offline",
          })),
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const bus = new EventBus();
    const initialGrant = {
      grantId: "grant_1",
      path: path.join(root, "workspace"),
      label: "Workspace",
      access: "read_write" as const,
      createdAt: "2026-11-01T00:00:00Z",
    };
    const enrollment = new EnrollmentModule({
      sessionCookie: async () => "session=s",
      defaultDisplayName: "Studio Mac",
      credentials: new CredentialStore(path.join(root, "credential.json")),
      daemonIdentityFile,
      fetch: fetcher,
    });
    const module = new LocalServerModule({
      home,
      version: APP_VERSION,
      installerDirectory,
      checkout: path.join(home, "src"),
      platform: "linux",
      arch: "x64",
      pollMs: 1,
      freeBytes: 1,
      signIn: async () => {},
      serverIdentity: async (_h, origin) => ({
        origin,
        teamhub: TEAMHUB,
        key: KEY,
      }),
      proveServer: async () => {},
      sessionCookie: async () => "session=s",
      fetch: fetcher,
    });
    let hostContext: ModuleContext | undefined;
    const host = testHost(
      [
        {
          ...stubModule("Config"),
          start: async (ctx: ModuleContext) => {
            hostContext = ctx;
          },
        },
        {
          ...stubModule("WindowManager"),
          setServer: (origin: string) => {
            if (origin !== hostContext!.config.get().serverUrl) {
              hostContext!.config.update({ serverUrl: origin });
              bus.emit("server.changed", origin);
            }
            return true;
          },
          showUpdating: vi.fn(),
          showStarting: vi.fn(),
          showStartFailed: vi.fn(),
          loadServer: vi.fn(),
          prewarmAssets: vi.fn(async () => {}),
          preloadAuthenticated: vi.fn(),
        } as never,
        {
          ...stubModule("WorkspaceGrants", ["Config"]),
          ensureDefault: vi.fn(async () => {}),
        } as never,
        enrollment,
        module,
      ],
      { workspaceGrants: [initialGrant] },
      bus,
    );

    const opened = vi.fn();
    bus.on("setup.open", opened);
    await host.start();

    await module.begin();
    expect(module.status().phase).toBe("ready");
    expect(host.ctx.config.get().computerId).toBe("cmp_1");
    expect(enrollmentBodies[0]?.daemon_id).toBe(expectedDaemonId);

    resetOccurred = true;
    bus.emit("local-server.reset");
    await waitForInstaller(() => expect(opened).toHaveBeenCalledOnce());
    expect(host.ctx.config.get().computerId).toBeUndefined();
    expect(host.ctx.config.get().serverUrl).toBeUndefined();
    expect(host.ctx.config.get().savedEnrollments).toEqual({
      "http://localhost:3000": {
        computerId: "cmp_1",
        tenantId: "t1",
        ownerActorId: "actor_ann",
      },
    });
    expect(host.ctx.config.get().workspaceGrants).toEqual([initialGrant]);

    await module.begin();
    expect(module.status().phase).toBe("ready");
    expect(host.ctx.config.get().computerId).toBe("cmp_1");
    expect(host.ctx.config.get().workspaceGrants).toEqual([initialGrant]);
    expect(computers).toHaveLength(1);
    expect(enrollmentBodies).toHaveLength(2);
    expect(enrollmentBodies[1]?.computer_id).toBe("cmp_1");
    expect(enrollmentBodies[1]?.daemon_id).toBe(expectedDaemonId);
    expect(postResetPolls).toBe(2);
    await host.stop("quit");
  });

  it("writes its record in one piece", async () => {
    const f = fixture(withCheckout, {}, checkout);
    await f.host.start();
    await f.module.begin();
    expect(readdirSync(path.join(f.home, "desktop")).sort()).toEqual(
      expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]),
    );
    expect(
      JSON.parse(
        readFileSync(path.join(f.home, "desktop", "local-server.json"), "utf8"),
      ),
    ).toMatchObject({ origin: "http://localhost:3000" });
    await f.host.stop("quit");
  });

  it(
    "leaves no staged record behind when the record cannot be moved into place",
    // A target directory returns EPERM on Windows, consuming the 30 s retry budget.
    { timeout: isWindowsHost ? 45_000 : 5_000 },
    async () => {
      const f = fixture(withCheckout, {}, checkout);
      mkdirSync(path.join(f.home, "desktop", "local-server.json", "x"), {
        recursive: true,
      });
      await f.host.start();
      try {
        await expect(f.module.begin()).rejects.toMatchObject({
          syscall: "rename",
        });
        expect(readdirSync(path.join(f.home, "desktop"))).toEqual(
          expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]),
        );
      } finally {
        await f.host.stop("quit");
      }
    },
  );

  it("leaves the services alone when the window uses another server", async () => {
    const f = fixture({}, { serverUrl: "https://linger.example" }, record);
    await f.host.start();
    expect(f.module.status().phase).toBe("idle");
    expect(existsSync(path.join(f.home, "installer", "args.json"))).toBe(false);
    await f.host.stop("quit");
  });
});

describe("followHttps", () => {
  it("refuses a redirect away from HTTPS", async () => {
    const fetcher = followHttps(
      (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://example.com/x" },
        })) as typeof fetch,
    );
    await expect(fetcher("https://example.com/a")).rejects.toThrow(/HTTPS/);
  });
});

// A TeamHub with KEY: it answers challenges for WEB_ORIGIN and logs in.
const WEB_ORIGIN = "http://localhost:3000";
const teamhub = (
  answer: (nonce: string) => Response | Promise<Response> = (nonce) =>
    Response.json({
      proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString("base64url"),
    }),
) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/v0/local/identity")
      return answer(
        (JSON.parse(String(init?.body)) as { nonce: string }).nonce,
      );
    return new Response("{}", {
      headers: {
        "set-cookie":
          "linger_session=v; Path=/; HttpOnly; SameSite=Lax; Max-Age=60",
      },
    });
  });
const sentPassword = (fetcher: ReturnType<typeof teamhub>, password: string) =>
  fetcher.mock.calls.some(([, init]) => String(init?.body).includes(password));

describe("proveLocalServer", () => {
  // The same vector as TeamHub's internal/localidentity test.
  it("computes TeamHub's proof", () => {
    expect(
      localIdentityProof(KEY, "A".repeat(43), WEB_ORIGIN).toString("base64url"),
    ).toBe("eKUTsEU-NZv-SW4c6jF3nCKa44wHETVelI_1rT6yu9w");
  });

  it("accepts the server that holds the key, asked on its own port", async () => {
    const fetcher = teamhub();
    await proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe(`${TEAMHUB}/v0/local/identity`);
    const { nonce } = JSON.parse(String(init?.body)) as { nonce: string };
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(nonce, "base64url")).toHaveLength(32);
  });

  it.each([
    [
      "another key",
      (nonce: string) =>
        Response.json({
          proof: localIdentityProof(
            Buffer.alloc(32),
            nonce,
            WEB_ORIGIN,
          ).toString("base64url"),
        }),
      "wrong proof",
    ],
    [
      "another origin",
      (nonce: string) =>
        Response.json({
          proof: localIdentityProof(
            KEY,
            nonce,
            "http://localhost:3001",
          ).toString("base64url"),
        }),
      "wrong proof",
    ],
    ["no proof", () => Response.json({}), "wrong proof"],
    ["a page", () => new Response("<html>"), "invalid answer"],
    ["an error", () => new Response("", { status: 404 }), "status 404"],
  ])("rejects a server that answers with %s", async (_case, answer, reason) => {
    await expect(
      proveLocalServer(server(WEB_ORIGIN), teamhub(answer) as typeof fetch),
    ).rejects.toMatchObject({
      name: "LocalServerUnverifiedError",
      reason,
      message: "Linger on this computer is not responding.",
    });
  });

  it("rejects an earlier answer replayed for a new challenge", async () => {
    let first: string | undefined;
    const fetcher = teamhub((nonce) => {
      first ??= localIdentityProof(KEY, nonce, WEB_ORIGIN).toString(
        "base64url",
      );
      return Response.json({ proof: first });
    });
    await proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch);
    await expect(
      proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch),
    ).rejects.toMatchObject({ reason: "wrong proof" });
    const nonces = fetcher.mock.calls.map(
      ([, init]) => (JSON.parse(String(init?.body)) as { nonce: string }).nonce,
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("gives up on a server that does not answer", async () => {
    const fetcher = teamhub(
      () => new Promise<Response>(() => {}),
    ).mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal!.reason),
          ),
        ),
    );
    await expect(
      proveLocalServer(server(WEB_ORIGIN), fetcher as typeof fetch, 20),
    ).rejects.toMatchObject({ reason: "no answer" });
  });

  it("treats nothing listening as no answer", async () => {
    await expect(
      proveLocalServer(server(WEB_ORIGIN), (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
  });
});

describe("signInWithPassword", () => {
  it("hands the session cookies of the local server to the app", async () => {
    const set = vi.fn(async () => {});
    const fetcher = teamhub();
    await signInWithPassword(
      server(WEB_ORIGIN),
      "owner@linger.local",
      "pw",
      set,
      fetcher as typeof fetch,
    );
    const [url, init] = fetcher.mock.calls[1]!;
    // The login goes to TeamHub's port, as the window's origin.
    expect(String(url)).toBe(`${TEAMHUB}/v0/auth/login`);
    expect(init?.headers).toMatchObject({ origin: WEB_ORIGIN });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "linger_session",
        value: "v",
        path: "/",
        httpOnly: true,
        sameSite: "lax",
      }),
    );
  });

  it.each([
    ["answers wrongly", () => Response.json({ proof: "A".repeat(43) })],
    ["serves a page", () => new Response("<html>login</html>")],
  ])("never sends the password to a server that %s", async (_case, answer) => {
    const fetcher = teamhub(answer);
    await expect(
      signInWithPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "a-private-password",
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(sentPassword(fetcher, "a-private-password")).toBe(false);
  });

  it("fails without a session", async () => {
    const fetcher = teamhub();
    fetcher.mockImplementationOnce(async (_input, init) => {
      const { nonce } = JSON.parse(String(init?.body)) as { nonce: string };
      return Response.json({
        proof: localIdentityProof(KEY, nonce, WEB_ORIGIN).toString("base64url"),
      });
    });
    fetcher.mockImplementationOnce(
      async () => new Response("{}", { status: 401 }),
    );
    await expect(
      signInWithPassword(
        server(WEB_ORIGIN),
        "a",
        "b",
        async () => {},
        fetcher as typeof fetch,
      ),
    ).rejects.toEqual(new SignInRejectedError(401));
  });
});

// A TeamHub with KEY whose owner signs in with `current`; the password
// change answers with `change`.
const passwordTeamhub = (
  current: string,
  change: () => Response = () => new Response(null, { status: 204 }),
) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as never) : {};
    switch (url.pathname) {
      case "/v0/local/identity":
        return Response.json({
          proof: localIdentityProof(
            KEY,
            (body as { nonce: string }).nonce,
            WEB_ORIGIN,
          ).toString("base64url"),
        });
      case "/v0/auth/login":
        return (body as { password: string }).password === current
          ? new Response("{}", {
              headers: {
                "set-cookie":
                  "linger_session=change; Path=/; HttpOnly; SameSite=Lax",
              },
            })
          : new Response("{}", { status: 401 });
      case "/v0/account/password":
        return change();
      default:
        return new Response(null, { status: 204 });
    }
  });

describe("changeOwnerPassword", () => {
  it("changes it in a session of its own, then logs that session out", async () => {
    const fetcher = passwordTeamhub("old password 1");
    await changeOwnerPassword(
      server(WEB_ORIGIN),
      "owner@linger.local",
      "old password 1",
      "new password 2",
      fetcher as typeof fetch,
    );
    const calls = fetcher.mock.calls.map(([url, init]) => ({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }));
    expect(calls.map((call) => call.url)).toEqual([
      `${TEAMHUB}/v0/local/identity`,
      `${TEAMHUB}/v0/auth/login`,
      `${TEAMHUB}/v0/account/password`,
      `${TEAMHUB}/v0/auth/logout`,
    ]);
    expect(calls[2]).toMatchObject({
      headers: { cookie: "linger_session=change", origin: WEB_ORIGIN },
      body: {
        current_password: "old password 1",
        new_password: "new password 2",
      },
    });
    expect(calls[3]!.headers).toMatchObject({
      cookie: "linger_session=change",
    });
  });

  it.each([
    [
      400,
      { error: { code: "INVALID_CURRENT_PASSWORD" } },
      "The saved password no longer works. Log in with your email and password.",
    ],
    [
      400,
      { error: { code: "INVALID_REQUEST" } },
      "Use 8–256 characters without control characters.",
    ],
    [
      429,
      { error: { code: "RATE_LIMITED" } },
      "Too many password changes. Try again in a few minutes.",
    ],
    [500, {}, "Couldn't change the password (500)."],
  ])(
    "says what to do when TeamHub answers %i",
    async (status, body, message) => {
      const fetcher = passwordTeamhub("old password 1", () =>
        Response.json(body, { status }),
      );
      const failure = changeOwnerPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "old password 1",
        "new password 2",
        fetcher as typeof fetch,
      );
      await expect(failure).rejects.toEqual(
        new PasswordChangeError(status, message),
      );
      // The session opened for it is still logged out.
      expect(String(fetcher.mock.calls.at(-1)![0])).toBe(
        `${TEAMHUB}/v0/auth/logout`,
      );
    },
  );

  it("never sends either password to a server that does not prove itself", async () => {
    const fetcher = teamhub(() => Response.json({ proof: "A".repeat(43) }));
    await expect(
      changeOwnerPassword(
        server(WEB_ORIGIN),
        "owner@linger.local",
        "old password 1",
        "new password 2",
        fetcher as typeof fetch,
      ),
    ).rejects.toBeInstanceOf(LocalServerUnverifiedError);
    expect(sentPassword(fetcher, "old password 1")).toBe(false);
    expect(sentPassword(fetcher, "new password 2")).toBe(false);
  });
});

describe("signInFailure", () => {
  it("says what to do by status and error kind, not by message", () => {
    expect(signInFailure(new SignInRejectedError(401))).toBe(
      "The saved password no longer works. Log in with your email and password.",
    );
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    expect(signInFailure(refused)).toBe(
      "Linger on this computer is not responding.",
    );
    expect(
      signInFailure(
        new DOMException("The operation timed out", "TimeoutError"),
      ),
    ).toBe("Linger on this computer is not responding.");
    expect(signInFailure(new DOMException("aborted", "AbortError"))).toBe(
      "Linger on this computer is not responding.",
    );
    expect(signInFailure(new LocalServerUnverifiedError("wrong proof"))).toBe(
      "Linger on this computer is not responding.",
    );
    // A message that merely mentions 401 is not a rejected password.
    expect(signInFailure(new Error("Signing in to Linger failed (401)"))).toBe(
      "Signing in to Linger failed (401)",
    );
    expect(signInFailure(new SignInRejectedError(500))).toBe(
      "Signing in to Linger failed (500)",
    );
  });
});

describe("parseSetCookie", () => {
  it("ignores a header without a name", () => {
    expect(parseSetCookie("=x")).toBeUndefined();
    expect(parseSetCookie("a=b=c; Secure")).toMatchObject({
      name: "a",
      value: "b=c",
      secure: true,
    });
  });
});

describe("anotherMeMissing", () => {
  const online = {
    computer_id: "cmp_1",
    status: "online",
    workspace_grants: [{ mode: "workspace-write" }],
  };

  it("says how long it waited and what the server needs", () => {
    const [waited] = anotherMeMissing(undefined, 300_000).split("\n");
    expect(waited).toBe(
      "Your Another Me was not created after 5 minutes. The server creates it once this computer is connected with a signed-in AI runtime (Codex, Claude Code or Pi).",
    );
  });

  it.each([
    [null, "could not read this computer's status"],
    [undefined, "does not list this computer"],
    [{ ...online, status: "offline" }, "computer-daemon.log"],
    [{ ...online, upgrade_required: true }, "Update Linger"],
    [{ ...online, workspace_grants: [{ mode: "read-only" }] }, "no folder"],
    [
      {
        ...online,
        runtimes: [{ type: "codex", status: "ready", models: [{}] }],
      },
      "another_me.create_failed",
    ],
    [
      { ...online, runtimes: [{ type: "pi", status: "ready", models: [] }] },
      "Pi: signed in but reports no models",
    ],
    [
      {
        ...online,
        runtimes: [
          { type: "codex", status: "error", message: "node.exe not found" },
        ],
      },
      "Codex: check failed (node.exe not found)",
    ],
    [{ ...online, runtimes: [] }, "codex login"],
  ])("names the reason for %j", (computer, reason) => {
    expect(anotherMeMissing(computer, 60_000).split("\n")[1]).toContain(reason);
  });
});

describe("LocalServerModule on Windows", () => {
  const locked = () =>
    Object.assign(new Error("EPERM: operation not permitted, rename"), {
      code: "EPERM",
    });
  // Windows' Node runtime is node.exe at the top of its folder.
  const windowsNode = (home: string) =>
    fixtureNode(
      path.join(
        home,
        "desktop",
        "node",
        `v${NODE_RUNTIME_VERSION}`,
        "node.exe",
      ),
    );

  it("waits out files held right after unpacking the source", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const moves: string[] = [];
    const f = fixture(
      {
        platform: "win32",
        checkPrivateLocation: async () => {},
        sourceArchive: { file, sha256: archive.sha256 },
        rename: async (from, to) => {
          moves.push(path.basename(to));
          if (moves.length <= 2) throw locked();
          await rename(from, to);
        },
      },
      {},
      windowsNode,
    );
    await f.host.start();
    await f.module.begin();
    const hash = archive.sha256.slice(0, 16);
    expect(moves).toEqual([hash, hash, hash]);
    expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([hash]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("replaces a half-done source folder and unpacks under a non-ASCII folder", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    const f = fixture({ sourceArchive: { file, sha256: archive.sha256 } });
    await f.host.start();
    const picked = path.join(f.root, "\u65b0\u5efa\u6587\u4ef6\u5939");
    mkdirSync(picked);
    await f.module.chooseLocation(picked);
    expect(f.module.status().location).toEqual({ path: picked, custom: true });
    const hash = archive.sha256.slice(0, 16);
    const source = path.join(picked, "desktop", "source");
    // A run that stopped half-way left the folder without its marker.
    mkdirSync(path.join(source, hash), { recursive: true });
    writeFileSync(path.join(source, hash, "half"), "");
    await f.module.begin();
    expect(readdirSync(path.join(source, hash)).sort()).toEqual([
      "package.json",
      "scripts",
    ]);
    expect(f.module.status().phase).toBe("ready");
    await f.host.stop("quit");
  });

  it("reports a move that fails for good and leaves nothing half-done", async () => {
    const archive = sourceArchive(tempDirectory());
    const file = path.join(tempDirectory(), "linger.tar.gz");
    writeFileSync(file, archive.bytes);
    let moves = 0;
    const f = fixture(
      {
        platform: "win32",
        checkPrivateLocation: async () => {},
        sourceArchive: { file, sha256: archive.sha256 },
        rename: async () => {
          moves++;
          throw Object.assign(new Error("EXDEV: cross-device link"), {
            code: "EXDEV",
          });
        },
      },
      {},
      windowsNode,
    );
    await f.host.start();
    await expect(f.module.begin()).rejects.toThrow("EXDEV: cross-device link");
    expect(moves).toBe(1);
    expect(f.module.status()).toMatchObject({ phase: "failed" });
    expect(readdirSync(path.join(f.home, "desktop", "source"))).toEqual([]);
    await f.host.stop("quit");
  });
});

describe("LocalServerModule owner account", () => {
  // The installer tests verify the actual Windows ACL policy. Here the
  // account reader still uses a real file, and we control the ACL decision.
  let acl: MockInstance<typeof windowsPrivate.windowsPrivatePath> | undefined;
  beforeEach(() => {
    if (process.platform === "win32")
      acl = vi
        .spyOn(windowsPrivate, "windowsPrivatePath")
        .mockResolvedValue(undefined);
  });
  afterEach(() => acl?.mockRestore());

  const ORIGIN = "http://localhost:3000";
  const enrolled = { serverUrl: ORIGIN, computerId: "cmp_1" };
  const installed =
    (account?: Record<string, unknown>, mode = 0o600) =>
    (home: string) => {
      mkdirSync(path.join(home, "desktop"), { recursive: true });
      writeFileSync(
        path.join(home, "desktop", "local-server.json"),
        JSON.stringify({ home, repo: "/source", origin: ORIGIN }),
      );
      if (!account) return;
      const directory = path.join(home, "instances", LOCAL_INSTANCE);
      mkdirSync(directory, { recursive: true });
      const file = path.join(directory, "local-account.json");
      writeFileSync(file, JSON.stringify(account));
      chmodSync(file, mode);
    };
  const OWNER = {
    email: "owner@linger.local",
    password: "a-private-password",
    provisioned: true,
  };

  it("signs the window in to the installed server with the account file", async () => {
    const f = fixture({}, enrolled, installed(OWNER));
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(await f.module.servesWindow()).toBe(true);
    expect(await f.module.account()).toEqual({
      email: OWNER.email,
      password: OWNER.password,
      file: path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      ),
    });
    await f.module.signInWithAccount();
    expect(f.signIn).toHaveBeenCalledWith(
      server(ORIGIN),
      OWNER.email,
      OWNER.password,
    );
    await f.host.stop("quit");
  });

  it("does not offer the account while the services are not running", async () => {
    const f = fixture({}, enrolled, (home) => {
      installed(OWNER)(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    // Not started yet: nothing is serving the window.
    expect(await f.module.servesWindow()).toBe(false);
    await f.host.start();
    await waitForInstaller(() =>
      expect(f.module.status().phase).toBe("failed"),
    );
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "This window is not showing the Linger on this computer.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it.each([
    [
      new SignInRejectedError(401),
      "The saved password no longer works. Log in with your email and password.",
    ],
    [
      new TypeError("fetch failed"),
      "Linger on this computer is not responding.",
    ],
    [
      new LocalServerUnverifiedError("wrong proof"),
      "Linger on this computer is not responding.",
    ],
  ])("says what to do when signing in fails (%s)", async (error, message) => {
    const f = fixture({}, enrolled, installed(OWNER));
    f.signIn.mockRejectedValueOnce(error);
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    await expect(f.module.signInWithAccount()).rejects.toThrow(message);
    await f.host.stop("quit");
  });

  it("offers the account only while the server proves it is this installation's", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const f = fixture({}, enrolled, installed(OWNER));
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      expect(await f.module.servesWindow()).toBe(true);
      expect(f.proveServer).toHaveBeenLastCalledWith(server(ORIGIN));
      // The services stopped, or another program took the port.
      f.proveServer.mockRejectedValue(
        new LocalServerUnverifiedError("no answer"),
      );
      // One check serves the pages for two seconds.
      expect(await f.module.servesWindow()).toBe(true);
      now += 2_000;
      expect(await f.module.servesWindow()).toBe(false);
      expect(await f.module.servesWindow()).toBe(false);
      expect(f.proveServer).toHaveBeenCalledTimes(2);
      // The services are back.
      f.proveServer.mockResolvedValue(undefined);
      now += 2_000;
      expect(await f.module.servesWindow()).toBe(true);
      await f.host.stop("quit");
    } finally {
      clock.mockRestore();
    }
  });

  it("neither offers nor sends the account without the server's identity", async () => {
    const f = fixture(
      {
        serverIdentity: async () => {
          throw new Error(
            "Linger on this computer has no server identity yet.",
          );
        },
      },
      enrolled,
      installed(OWNER),
    );
    await f.host.start();
    await waitForInstaller(() => expect(f.module.status().phase).toBe("ready"));
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "Linger on this computer is not responding.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("does not offer the account to another server", async () => {
    const f = fixture(
      {},
      { serverUrl: "https://team.example.com" },
      installed(OWNER),
    );
    await f.host.start();
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.signInWithAccount()).rejects.toThrow(
      "This window is not showing the Linger on this computer.",
    );
    expect(f.signIn).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("does not offer it before Linger is installed here", async () => {
    const f = fixture({}, enrolled);
    await f.host.start();
    expect(await f.module.servesWindow()).toBe(false);
    await expect(f.module.account()).rejects.toThrow(
      "Linger is not installed on this computer.",
    );
    await f.host.stop("quit");
  });

  it.each([
    [
      "missing",
      installed(),
      /^The account file of Linger on this computer is missing \(.*local-account\.json\)\.$/,
    ],
    [
      "not provisioned",
      installed({ ...OWNER, provisioned: false }),
      "The local account file is invalid or the account has not been created.",
    ],
  ])(
    "says why a %s account file cannot sign in",
    async (_case, prepare, message) => {
      const f = fixture({}, enrolled, prepare);
      await f.host.start();
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      const failure = f.module.signInWithAccount();
      await expect(failure).rejects.toThrow(message);
      await expect(failure).rejects.not.toThrow(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
      await f.host.stop("quit");
    },
  );

  it("rejects an account file readable by others", async () => {
    const message =
      process.platform === "win32"
        ? "Windows private path validation failed: the account file is shared with other accounts."
        : "The local account file must be private and owned by the current user (chmod 600).";
    acl?.mockRejectedValueOnce(new Error(message));
    const f = fixture({}, enrolled, installed(OWNER, 0o644));
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      const failure = f.module.signInWithAccount();
      await expect(failure).rejects.toThrow(message);
      await expect(failure).rejects.not.toThrow(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("changes the password on the server, then in the account file, and signs in again", async () => {
    const fetcher = passwordTeamhub(OWNER.password);
    const f = fixture(
      { fetch: fetcher as typeof fetch },
      enrolled,
      installed(OWNER),
    );
    const info = vi.spyOn(silentLog, "info");
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await f.module.changePassword("my new password 3");
      const file = path.join(
        f.home,
        "instances",
        LOCAL_INSTANCE,
        "local-account.json",
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        ...OWNER,
        password: "my new password 3",
      });
      if (process.platform !== "win32")
        expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(f.signIn).toHaveBeenLastCalledWith(
        server(ORIGIN),
        OWNER.email,
        "my new password 3",
      );
      expect(info).toHaveBeenCalledWith("local_server.password_changed");
      const logged = JSON.stringify([info.mock.calls, warn.mock.calls]);
      expect(logged).not.toContain(OWNER.password);
      expect(logged).not.toContain("my new password 3");
    } finally {
      info.mockRestore();
      warn.mockRestore();
      await f.host.stop("quit");
    }
  });

  it("leaves the account file alone when the server refuses the change", async () => {
    const fetcher = passwordTeamhub(OWNER.password, () =>
      Response.json(
        { error: { code: "INVALID_CURRENT_PASSWORD" } },
        { status: 400 },
      ),
    );
    const f = fixture(
      { fetch: fetcher as typeof fetch },
      enrolled,
      installed(OWNER),
    );
    const warn = vi.spyOn(silentLog, "warn");
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("ready"),
      );
      await expect(
        f.module.changePassword("my new password 3"),
      ).rejects.toThrow(
        "The saved password no longer works. Log in with your email and password.",
      );
      expect((await f.module.account()).password).toBe(OWNER.password);
      expect(f.signIn).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("local_server.password_change_failed", {
        status: 400,
      });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(OWNER.password);
      expect(logged).not.toContain("my new password 3");
    } finally {
      warn.mockRestore();
      await f.host.stop("quit");
    }
  });

  it("changes nothing while the services are not running", async () => {
    const fetcher = passwordTeamhub(OWNER.password);
    const f = fixture({ fetch: fetcher as typeof fetch }, enrolled, (home) => {
      installed(OWNER)(home);
      writeFileSync(path.join(home, "resume-fails"), "");
    });
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.module.status().phase).toBe("failed"),
      );
      await expect(
        f.module.changePassword("my new password 3"),
      ).rejects.toThrow(
        "This window is not showing the Linger on this computer.",
      );
      expect(sentPassword(fetcher, OWNER.password)).toBe(false);
      expect(sentPassword(fetcher, "my new password 3")).toBe(false);
    } finally {
      await f.host.stop("quit");
    }
  });
});

describe("legacyMigrationResult", () => {
  const skipped = [
    { instance: "default", reason: "Its Computer is running 2 task(s)." },
  ];

  it("only logs instances this app does not use", () => {
    expect(
      legacyMigrationResult(
        { code: 0, output: `${JSON.stringify({ skipped })}\n`, error: "" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({ skipped });
  });

  it("fails with the reason when this app's instance stayed unconverted", () => {
    const own = [
      {
        instance: LOCAL_INSTANCE,
        reason: "Another Linger installer is using it.",
      },
    ];
    expect(
      legacyMigrationResult(
        { code: 0, output: JSON.stringify({ skipped: own }), error: "" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({
      skipped: own,
      failure:
        "Linger could not convert this computer's installation from the earlier Simplex app. Another Linger installer is using it.",
    });
  });

  it("shows every line of an installer that could not start", () => {
    expect(
      legacyMigrationResult(
        { code: 1, output: "", error: "Installer could not start: a\nb: c\n" },
        LOCAL_INSTANCE,
      ),
    ).toEqual({ skipped: [], failure: "Installer could not start: a\nb: c" });
    expect(
      legacyMigrationResult({ code: 0, output: "", error: "" }, LOCAL_INSTANCE),
    ).toEqual({ skipped: [] });
  });
});

it("allows a slow installer runtime lookup and keeps the login deadline", async () => {
  // Native AbortSignal.timeout uses a timer outside Vitest's fake clock.
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("timed out", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  try {
    const runtime = { setupChoice: "pi", environment: {} };
    const signals = new Map<string, AbortSignal>();
    let responseMs = 125_000;
    const api = await InstallerApi.open(
      "http://127.0.0.1:9/#token=abc",
      (input, options) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === "/api/session")
          return Promise.resolve(
            new Response("{}", {
              headers: {
                "set-cookie": "linger_installer_session=s1; Path=/api",
              },
            }),
          );
        const signal = options!.signal!;
        signals.set(pathname, signal);
        return new Promise((resolve, reject) => {
          const reply = setTimeout(
            () => resolve(Response.json(runtime)),
            responseMs,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(reply);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
      1,
    );
    const controller = new AbortController();
    const requests = Promise.allSettled([
      api.runtime(controller.signal),
      api.login(),
    ]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(signals.get(`/api/instances/${LOCAL_INSTANCE}/login`)?.aborted).toBe(
      false,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(signals.get(`/api/instances/${LOCAL_INSTANCE}/login`)?.aborted).toBe(
      true,
    );
    expect(
      signals.get(`/api/instances/${LOCAL_INSTANCE}/runtime`)?.aborted,
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(await requests).toEqual([
      { status: "fulfilled", value: runtime },
      {
        status: "rejected",
        reason: expect.objectContaining({ name: "TimeoutError" }),
      },
    ]);

    const cancelled = api
      .runtime(controller.signal)
      .catch((error: unknown) => error);
    controller.abort(new Error("Desktop stopped"));
    expect(await cancelled).toBe(controller.signal.reason);

    // A lookup that keeps running is waited for, well past the 180 s the
    // desktop once allowed it.
    responseMs = 9 * 60_000;
    const slow = api.runtime(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    await expect(slow).resolves.toEqual(runtime);

    responseMs = RUNTIME_LOOKUP_LIMIT_MS + 1;
    const overdue = api
      .runtime(new AbortController().signal)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(RUNTIME_LOOKUP_LIMIT_MS);
    expect(await overdue).toMatchObject({
      code: "runtime_lookup_timed_out",
      message:
        "Checking the AI runtime on this computer did not finish in time.",
    });
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

describe("InstallerApi polling", () => {
  const reset = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("socket hang up"), {
        code: "ECONNRESET",
      }),
    });
  const job = (fields: Record<string, unknown>) =>
    Response.json({
      id: "job",
      instance: LOCAL_INSTANCE,
      createdAt: "2026-11-03T00:00:00Z",
      stage: "images",
      stages: [{ id: "images", state: "running" }],
      ...fields,
    });
  // An installer whose job polls answer from `polls`, in order; a function
  // entry throws, and the last entry repeats.
  const installer = (polls: (Record<string, unknown> | (() => never))[]) => {
    const created: unknown[] = [];
    const posts: string[] = [];
    let reads = 0;
    const fetcher = (async (input: URL, init: RequestInit = {}) => {
      if (init.method === "POST") posts.push(input.pathname);
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      if (input.pathname === "/api/jobs" && init.method === "POST") {
        created.push(JSON.parse(String(init.body)));
        return job({ state: "queued" });
      }
      if (input.pathname === "/api/jobs") return Response.json({ items: [] });
      if (input.pathname === "/api/jobs/job") {
        const next = polls[Math.min(reads++, polls.length - 1)]!;
        return typeof next === "function" ? next() : job(next);
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
    return { fetcher, created, posts, reads: () => reads };
  };
  const warnings: Record<string, unknown>[] = [];
  const log = {
    info: () => {},
    warn: (_: string, fields?: Record<string, unknown>) =>
      warnings.push(fields!),
    error: () => {},
  };
  const open = (fetcher: typeof fetch, windowMs = 60_000) =>
    InstallerApi.open("http://127.0.0.1:9/#token=abc", fetcher, 1, log, {
      windowMs,
      maxBackoffMs: 5,
    });
  const plan = { runtime: "codex" } as Parameters<InstallerApi["run"]>[0];

  it("reconnects after a dropped connection and follows the same job", async () => {
    warnings.length = 0;
    const fake = installer([
      () => {
        throw reset();
      },
      { state: "succeeded", origin: "http://localhost:3000" },
    ]);
    const messages: string[] = [];
    const result = await (
      await open(fake.fetcher)
    ).run(plan, new AbortController().signal, (_s, _p, message) =>
      messages.push(message),
    );
    expect(result.origin).toBe("http://localhost:3000");
    expect(fake.created).toHaveLength(1);
    expect(fake.posts).toEqual(["/api/session", "/api/jobs"]);
    expect(messages).toContain("Reconnecting to the installer…");
    expect(warnings).toEqual([
      { stage: "poll_job", job_id: "job", code: "ECONNRESET", attempt: 1 },
    ]);
  });

  it("asks for the runtime again after a dropped connection or fetch's own wait", async () => {
    warnings.length = 0;
    const runtime = { setupChoice: "pi", environment: {} };
    const failures = [
      reset(),
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("Headers Timeout Error"), {
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      }),
    ];
    let asked = 0;
    const fetcher = (async (input: URL) => {
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      asked++;
      const failure = failures.shift();
      if (failure) throw failure;
      return Response.json(runtime);
    }) as unknown as typeof fetch;
    await expect(
      (await open(fetcher)).runtime(new AbortController().signal),
    ).resolves.toEqual(runtime);
    expect(asked).toBe(3);
    expect(warnings).toEqual([
      { stage: "runtime", code: "ECONNRESET", attempt: 1 },
      { stage: "runtime", code: "UND_ERR_HEADERS_TIMEOUT", attempt: 2 },
    ]);
  });

  it("names a runtime lookup the installer stopped answering", async () => {
    const fetcher = (async (input: URL) => {
      if (input.pathname === "/api/session")
        return new Response("{}", {
          headers: { "set-cookie": "linger_installer_session=s1; Path=/api" },
        });
      throw reset();
    }) as unknown as typeof fetch;
    await expect(
      (await open(fetcher, 30)).runtime(new AbortController().signal),
    ).rejects.toMatchObject({ code: "runtime_lookup_unreachable" });
  });

  it("gives up once the installer stays unreachable", async () => {
    const fake = installer([
      () => {
        throw reset();
      },
    ]);
    await expect(
      (await open(fake.fetcher, 30)).run(
        plan,
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow(
      "Couldn't read the installation progress. Try again to reconnect to the running installation.",
    );
    expect(fake.created).toHaveLength(1);
  });

  it("reports a failed job as before", async () => {
    const fake = installer([{ state: "failed", message: "Images broke" }]);
    await expect(
      (await open(fake.fetcher)).run(
        plan,
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow("Images broke");
  });

  it("stops reconnecting when the caller aborts", async () => {
    const controller = new AbortController();
    const fake = installer([
      () => {
        controller.abort();
        throw reset();
      },
    ]);
    await expect(
      (await open(fake.fetcher)).run(plan, controller.signal, () => {}),
    ).rejects.toThrow();
    expect(fake.reads()).toBe(1);
  });
});

// The installer's headless setup commands, answered from `answers` by their
// first argument; each call is kept.
const setupCommands = (
  answers: Record<string, Record<string, unknown>[]> = {},
  onCall: (args: readonly string[]) => void = () => undefined,
) => {
  const calls: { args: string[] }[] = [];
  const run: SetupCommandRunner = async (args, options) => {
    calls.push({ args: [...args] });
    onCall(args);
    for (const line of answers[args[0]!] ?? []) options.onLine(line);
    return {
      write: () => undefined,
      stop: () => undefined,
      done: Promise.resolve(0),
    };
  };
  return { run, calls };
};

const SIGNED_IN_BOTH = {
  "--runtime-status": [
    {
      runtimes: [
        { runtime: "codex", installed: true, signedIn: true },
        { runtime: "claude", installed: true, signedIn: true },
        { runtime: "pi", installed: false, signedIn: false },
      ],
    },
  ],
};

describe("LocalServerModule setup sources", () => {
  it("installs a subscription with Codex by default and links Claude Code", async () => {
    const commands = setupCommands(SIGNED_IN_BOTH);
    const api = installerApi([], {
      state: "succeeded",
      setupChoice: "codex",
      origin: "http://localhost:3000",
    });
    api.runtime.setupChoice = "codex";
    api.runtime.environment = { LINGER_CODEX_PATH: "/opt/codex/codex" };
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      checkout,
      api,
    );
    await f.host.start();
    expect(f.module.status().runtimes).toBeUndefined();
    await f.module.setupRuntimes().check();
    expect(f.module.status().runtimes?.map((row) => row.signedIn)).toEqual([
      true,
      true,
      false,
    ]);
    await f.module.beginSetup({ runtime: "subscription" });
    expect(f.api.created).toEqual([
      {
        instance: LOCAL_INSTANCE,
        setupChoice: "codex",
        linkedRuntimes: ["claude"],
      },
    ]);
    // The installer creates the owner with its generated sign-in, as
    // Quick Install does.
    expect(
      commands.calls.map((call) => call.args[0]).filter(Boolean),
    ).not.toContain("--owner-account");
    expect(f.module.status().phase).toBe("ready");
    expect(f.host.ctx.config.get().preferredRuntime).toBe("codex");
    await f.host.stop("quit");
  });

  it("refuses a subscription with nothing signed in", async () => {
    const commands = setupCommands({
      "--runtime-status": [
        {
          runtimes: [
            { runtime: "codex", installed: false, signedIn: false },
            { runtime: "claude", installed: true, signedIn: false },
            { runtime: "pi", installed: true, signedIn: false },
          ],
        },
      ],
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      checkout,
    );
    await f.host.start();
    await f.module.setupRuntimes().check();
    await expect(
      f.module.beginSetup({ runtime: "subscription" }),
    ).rejects.toThrow("Sign in to Claude Code or Codex first.");
    expect(f.api.created).toEqual([]);
    await f.host.stop("quit");
  });

  it("installs BYOK on Pi while the planned local model downloads in the background", async () => {
    const commands = setupCommands({
      "--download-local-model": [
        { event: "progress", phase: "download", completed: 3, total: 9 },
        { outcome: { state: "done" } },
      ],
    });
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({
        state: "checked",
        model: { name: "qwen3-8b", library: "qwen3-8b:Q4_K_M" },
      }),
    );
    const byok = {
      baseUrl: "https://byok.example",
      path: "/v1",
      endpoint: "/chat/completions",
      protocol: "openai-chat" as const,
      modelId: "m",
      runtime: "pi" as const,
    };
    await f.module.beginSetup({ runtime: "pi", byok, background: true });
    expect(
      commands.calls.filter(
        (call) => call.args[0] === "--download-local-model",
      ),
    ).toEqual([{ args: ["--download-local-model", "qwen3-8b:Q4_K_M"] }]);
    expect(f.module.status().backgroundModel).toEqual({
      model: "qwen3-8b:Q4_K_M",
      state: "done",
      completed: 9,
      total: 9,
    });
    expect(f.api.created).toEqual([
      expect.objectContaining({ setupChoice: "pi", byok }),
    ]);
    await f.host.stop("quit");
  });

  it("leaves the local model's install for another source and keeps downloading it", async () => {
    const commands = setupCommands({
      "--download-local-model": [
        { event: "progress", phase: "download", completed: 4, total: 10 },
      ],
    });
    // The local model's job, still downloading.
    const api = installerApi(
      [
        {
          id: "job",
          instance: LOCAL_INSTANCE,
          setupChoice: "local-models",
          state: "running",
          stage: "runtime",
          createdAt: "2026-11-03T00:00:00Z",
          stages: [],
        },
      ],
      DONE,
      undefined,
      Array.from({ length: 10_000 }, () => ({
        state: "running",
        stage: "runtime",
      })),
    );
    const f = fixture(
      (home) => ({ ...withCheckout(home), setupCommand: commands.run }),
      {},
      (home) => {
        checkout(home);
        writeFileSync(path.join(home, "library-model"), "qwen3-8b:Q4_K_M");
      },
      api,
    );
    await f.host.start();
    f.module.inspect();
    await waitForInstaller(() =>
      expect(f.module.status().localModels).toMatchObject({ state: "checked" }),
    );
    const install = f.module.beginSetup({ runtime: "local" });
    await waitForInstaller(() =>
      expect(f.module.status()).toMatchObject({
        phase: "installing",
        step: "services",
        source: "local",
      }),
    );
    await f.module.leaveLocalModel();
    await install;
    expect(f.api.canceled).toEqual(["job"]);
    expect(f.module.status()).toMatchObject({ phase: "idle" });
    expect(f.module.status().source).toBeUndefined();
    expect(f.module.status().backgroundModel).toMatchObject({
      model: "qwen3-8b:Q4_K_M",
      completed: 4,
      total: 10,
    });
    await f.host.stop("quit");
  });
});
