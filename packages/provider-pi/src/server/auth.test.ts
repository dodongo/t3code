import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makePiAuth } from "./auth.ts";
import { makeFakeChildHandle } from "./fakePi.testkit.ts";

const instanceId = ProviderInstanceId.make("pi");
const binaryPath = "/managed/pi-agent-stack";
const url = "https://auth.openai.com/codex/device";
const code = "ABCD-1234";
const owner = "owner";
const environment = { PATH: "/tools", PI_CODING_AGENT_DIR: "/managed/pi" };
const configured = JSON.stringify({ provider: "openai-codex", status: "ready" });
const missing = JSON.stringify({
  provider: "openai-codex",
  status: "not_ready",
  reason: "credentials_not_configured",
});

const makeHarness = Effect.fnUntraced(function* (
  options: {
    readonly id?: ProviderInstanceId;
    readonly binary?: string;
    readonly platform?: NodeJS.Platform;
    readonly status?: { readonly code: number; readonly stdout: string };
    readonly noPty?: boolean;
    readonly spawnFailure?: boolean;
  } = {},
) {
  const spawned = yield* Deferred.make<void>();
  const handle = {
    data: undefined as ((chunk: string) => void) | undefined,
    exit: undefined as ((event: PtyAdapter.PtyExitEvent) => void) | undefined,
  };
  const calls = {
    check: [] as ChildProcess.StandardCommand[],
    login: [] as PtyAdapter.PtySpawnInput[],
    kills: [] as Array<string | undefined>,
    refreshes: 0,
  };
  const status = options.status ?? { code: 1, stdout: missing };
  const spawner = ChildProcessSpawner.make((command) => {
    assert.isTrue(ChildProcess.isStandardCommand(command));
    if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected a direct command");
    calls.check.push(command);
    return Effect.succeed(
      makeFakeChildHandle({
        stdout: Stream.succeed(new TextEncoder().encode(status.stdout)),
        stderr: Stream.succeed(new TextEncoder().encode("private check diagnostic")),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(status.code)),
      }),
    );
  });
  const pty: PtyAdapter.PtyAdapter["Service"] = {
    spawn: (input) =>
      Effect.suspend(() => {
        calls.login.push(input);
        if (options.spawnFailure)
          return Effect.fail(
            new PtyAdapter.PtySpawnError({
              adapter: "fake",
              cause: "private spawn diagnostic",
            }),
          );
        return Effect.succeed({
          pid: 42,
          write: () => assert.fail("Device sign-in must not write to the PTY"),
          resize: () => assert.fail("Device sign-in must not resize the PTY"),
          kill: (signal) => {
            calls.kills.push(signal);
          },
          onData: (callback) => {
            handle.data = callback;
            return () => {
              handle.data = undefined;
            };
          },
          onExit: (callback) => {
            handle.exit = callback;
            Deferred.doneUnsafe(spawned, Effect.void);
            return () => {
              handle.exit = undefined;
            };
          },
        });
      }),
  };
  const make = makePiAuth({
    instanceId: options.id ?? instanceId,
    binaryPath: options.binary ?? binaryPath,
    cwd: "/probe",
    environment,
    prepareCwd: Effect.void,
    onChanged: Effect.sync(() => {
      calls.refreshes++;
    }),
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    Effect.provide(options.platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix),
  );
  const controller = yield* options.noPty
    ? make
    : make.pipe(Effect.provideService(PtyAdapter.PtyAdapter, pty));
  return {
    controller,
    spawned: Deferred.await(spawned),
    calls,
    handle,
    phase: (phase: ProviderAuthState["phase"], subscriber = owner) =>
      controller!.subscribe(subscriber).pipe(
        Stream.filter((state) => state.phase === phase),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
    data: (chunk: string) => handle.data!(chunk),
    exit: (exitCode: number) => handle.exit!({ exitCode, signal: null }),
  };
});

it.effect("publishes only the validated device URL and code, then refreshes on success", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.controller!.start(owner);
    yield* h.spawned;
    assert.deepEqual(
      h.calls.check.map(({ command, args, options }) => ({ command, args, env: options.env })),
      [
        {
          command: binaryPath,
          args: ["auth", "check", "--provider", "openai-codex", "--json", "--no-refresh"],
          env: { ...environment, MISE_OFFLINE: "1" },
        },
      ],
    );
    assert.deepInclude(h.calls.login[0], {
      shell: binaryPath,
      args: ["auth", "login", "openai-codex", "--no-browser"],
      env: environment,
      cwd: "/probe",
    });
    h.data("Private diagnostic\r\n\u001b[32mOpen https://auth.openai.com/codex/");
    h.data(`device and enter code: ${code}\u001b[0m\r\nWaiting for authentication...\r\n`);
    const waiting = yield* h.phase("waiting");
    assert.deepEqual(waiting.interaction, {
      type: "deviceCode",
      id: "device-code",
      url,
      userCode: code,
    });
    assert.equal(waiting.authorizationUrl, url);
    assert.notInclude(JSON.stringify(waiting), "Private diagnostic");
    assert.isNull((yield* h.phase("waiting", "other")).interaction);
    assert.equal(h.calls.refreshes, 0);
    h.exit(0);
    assert.isNull((yield* h.phase("succeeded")).interaction);
    assert.equal(h.calls.refreshes, 1);
    assert.isUndefined(h.handle.data);
    assert.isUndefined(h.handle.exit);
    assert.deepEqual(h.calls.kills, []);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect.each([
  [`${url}.untrusted.example`, code],
  [`${url}?redirect=elsewhere`, code],
  [url, "credential-like-value"],
])("rejects an invalid device interaction (%s, %s)", ([badUrl, badCode]) =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    yield* h.controller!.start(owner);
    yield* h.spawned;
    h.data(`Open ${badUrl} and enter code: ${badCode}\r\n`);
    const failed = yield* h.phase("failed");
    assert.isNull(failed.interaction);
    assert.isNull(failed.authorizationUrl);
    assert.equal(failed.message, "Pi did not return a valid OpenAI device code.");
    assert.equal(h.calls.refreshes, 0);
    assert.deepEqual(h.calls.kills, ["SIGKILL"]);
    assert.isUndefined(h.handle.data);
    assert.isUndefined(h.handle.exit);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect.each([
  { code: 0, stdout: configured },
  { code: 1, stdout: "private check diagnostic" },
  { code: 0, stdout: missing },
  { code: 1, stdout: missing.replace("openai-codex", "other") },
])("does not start if the credential check is not conclusively signed out (%j)", (status) =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ status });
    yield* h.controller!.start(owner);
    const failed = yield* h.phase("failed");
    assert.notInclude(JSON.stringify(failed), "private check diagnostic");
    assert.deepEqual(h.calls.login, []);
    assert.equal(h.calls.refreshes, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("cancels the PTY on owner cancellation and does not refresh", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness();
    const flow = yield* h.controller!.start(owner);
    yield* h.spawned;
    h.data(`Open ${url} and enter code: ${code}\r\n`);
    yield* h.phase("waiting");
    yield* h.controller!.cancel("other", flow.flowId!).pipe(Effect.ignore);
    assert.deepEqual(h.calls.kills, []);
    yield* h.controller!.cancel(owner, flow.flowId!);
    assert.isNull((yield* h.phase("cancelled")).interaction);
    assert.deepEqual(h.calls.kills, ["SIGKILL"]);
    assert.isUndefined(h.handle.data);
    assert.isUndefined(h.handle.exit);
    assert.equal(h.calls.refreshes, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("cleans up an in-flight login when the instance scope closes", () =>
  Effect.gen(function* () {
    const calls = yield* Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.controller!.start(owner);
        yield* h.spawned;
        return h.calls;
      }),
    );
    assert.deepEqual(calls.kills, ["SIGKILL"]);
    assert.equal(calls.refreshes, 0);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect.each([0, 1])(
  "rejects early process exit (%s) without publishing raw output",
  (exitCode) =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.controller!.start(owner);
      yield* h.spawned;
      h.data("Private diagnostic from Pi\r\n");
      h.exit(exitCode);
      const failed = yield* h.phase("failed");
      assert.notInclude(JSON.stringify(failed), "Private diagnostic");
      assert.isNull(failed.interaction);
      assert.equal(h.calls.refreshes, 0);
      assert.isUndefined(h.handle.data);
      assert.isUndefined(h.handle.exit);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "rejoins a running sign-in and refreshes neither on failure nor on unsupported logout",
  () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const flow = yield* h.controller!.start(owner);
      yield* h.spawned;
      h.data(`Open ${url} and enter code: ${code}\r\n`);
      yield* h.phase("waiting");
      const rejoined = yield* h.controller!.start(owner);
      assert.equal(rejoined.flowId, flow.flowId);
      assert.equal(h.calls.login.length, 1);
      assert.equal(h.calls.check.length, 1);
      const rejected = yield* h
        .controller!.logout(Effect.die("Logout must not stop Pi sessions"))
        .pipe(Effect.flip);
      assert.equal(rejected.detail, "T3 Code does not sign Pi out.");
      h.exit(1);
      const failed = yield* h.phase("failed");
      assert.equal(failed.message, "Pi sign-in did not complete. Try again.");
      assert.isNull(failed.interaction);
      assert.equal(h.calls.refreshes, 0);
      assert.isUndefined(h.handle.data);
      assert.isUndefined(h.handle.exit);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("reports only a fixed error if the PTY cannot start", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ spawnFailure: true });
    yield* h.controller!.start(owner);
    const failed = yield* h.phase("failed");
    assert.equal(failed.message, "Could not start the Pi sign-in terminal.");
    assert.equal(h.calls.refreshes, 0);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect("exposes auth only on the managed Pi instance with a supported launcher and PTY", () =>
  Effect.gen(function* () {
    for (const options of [
      { id: ProviderInstanceId.make("pi-other") },
      { binary: "pi" },
      { binary: "" },
      { binary: "pi-agent-stack.cmd" },
      { binary: "pi-agent-stack.exe", platform: "linux" },
      { binary: "pi-agent-stack", platform: "win32" },
      { noPty: true },
    ] as const) {
      const h = yield* makeHarness(options);
      assert.isUndefined(h.controller);
      assert.deepEqual(h.calls.check, []);
      assert.deepEqual(h.calls.login, []);
    }
    const windows = yield* makeHarness({
      binary: "C:\\Tools\\PI-AGENT-STACK.EXE",
      platform: "win32",
    });
    assert.isDefined(windows.controller);
    assert.deepEqual(windows.calls.check, []);
    assert.deepEqual(windows.calls.login, []);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
