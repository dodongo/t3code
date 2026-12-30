import * as NodeUtil from "node:util";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const METHOD: ProviderAuthMethod = {
  id: "openai-codex",
  name: "OpenAI Codex",
  description: null,
  type: "agent",
};
const DEVICE_URL = "https://auth.openai.com/codex/device";
const DEVICE_PROMPT = /^Open (\S+) and enter code: (.*)\r?$/u;
const DEVICE_CODE = /^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/u;
const MAX_LINE_LENGTH = 1024;
const decodeAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      provider: Schema.Literal("openai-codex"),
      status: Schema.Literals(["ready", "not_ready", "invalid"]),
      reason: Schema.optional(Schema.String),
    }),
  ),
);

export const makePiAuth = Effect.fn("makePiAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly prepareCwd: Effect.Effect<void, PlatformError.PlatformError>;
  readonly onChanged: Effect.Effect<void>;
}) {
  const { instanceId, binaryPath, cwd, environment } = options;
  const platform = yield* HostProcess.Platform;
  const path = yield* Path.Path;
  const basename = path.basename(binaryPath);
  if (
    instanceId !== "pi" ||
    (platform === "win32"
      ? basename.toLowerCase() !== "pi-agent-stack.exe"
      : basename !== "pi-agent-stack")
  )
    return undefined;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  if (Option.isNone(pty)) return undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fail = (detail: string) =>
    new ProviderSetupError({ instanceId, operation: "start", detail });
  const checkEnvironment = providerProbeEnvironment(environment);
  const checkSignedOut = Effect.gen(function* () {
    const detail = "Could not confirm that Pi is signed out of OpenAI Codex.";
    const check = yield* resolveSpawnCommand(
      binaryPath,
      ["auth", "check", "--provider", METHOD.id, "--json", "--no-refresh"],
      { env: checkEnvironment },
    );
    const result = yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(check.command, check.args, {
        env: checkEnvironment,
        shell: check.shell,
        cwd,
      }),
      { maxStdoutBytes: 4096 },
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(() => fail(detail)),
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(fail(detail)) }),
    );
    const status = Option.getOrUndefined(decodeAuthCheck(result.stdout));
    if (result.code === 0 && status?.status === "ready")
      return yield* fail("Pi is already signed in to OpenAI Codex.");
    if (
      result.code !== 1 ||
      status?.status !== "not_ready" ||
      status.reason !== "credentials_not_configured"
    )
      return yield* fail(detail);
  });

  const runLogin = Effect.fnUntraced(function* (context: ProviderAuthFlow.ProviderAuthFlowContext) {
    const launch = yield* resolveSpawnCommand(
      binaryPath,
      ["auth", "login", METHOD.id, "--no-browser"],
      {
        env: environment,
      },
    );
    const startFailure = "Could not start the Pi sign-in terminal.";
    if (launch.shell) return yield* fail(startFailure);
    const code = yield* Deferred.make<string, ProviderSetupError>();
    const exited = yield* Deferred.make<number>();
    let didExit = false;
    const process = yield* Effect.acquireRelease(
      pty.value
        .spawn({
          shell: launch.command,
          args: [...launch.args],
          cwd,
          env: environment,
          cols: 120,
          rows: 24,
        })
        .pipe(Effect.mapError(() => fail(startFailure))),
      (process) =>
        didExit
          ? Effect.void
          : Effect.try({
              try: () => process.kill("SIGKILL"),
              catch: () => fail("Could not stop the Pi sign-in terminal."),
            }).pipe(Effect.catch((error) => Effect.logWarning(error.detail))),
      { interruptible: true },
    );
    let line: string | undefined = "";
    let found = false;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        process.onData((chunk) => {
          if (found) return;
          let start = 0;
          while (start < chunk.length) {
            const newline = chunk.indexOf("\n", start);
            const end = newline === -1 ? chunk.length : newline;
            line =
              line !== undefined && line.length + end - start <= MAX_LINE_LENGTH
                ? line + chunk.slice(start, end)
                : undefined;
            if (newline === -1) return;
            const prompt =
              line === undefined
                ? null
                : DEVICE_PROMPT.exec(NodeUtil.stripVTControlCharacters(line));
            if (prompt) {
              found = true;
              const [, url, userCode] = prompt;
              Deferred.doneUnsafe(
                code,
                url === DEVICE_URL && userCode !== undefined && DEVICE_CODE.test(userCode)
                  ? Effect.succeed(userCode)
                  : Effect.fail(fail("Pi did not return a valid OpenAI device code.")),
              );
              return;
            }
            line = "";
            start = newline + 1;
          }
        }),
      ),
      (detach) => Effect.sync(detach),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        process.onExit(({ exitCode }) => {
          didExit = true;
          Deferred.doneUnsafe(
            code,
            Effect.fail(fail("Pi exited before returning an OpenAI device code.")),
          );
          Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
        }),
      ),
      (detach) => Effect.sync(detach),
    );
    const userCode = yield* Deferred.await(code);
    yield* context.setInteraction({
      type: "deviceCode",
      id: "device-code",
      url: DEVICE_URL,
      userCode,
    });
    if ((yield* Deferred.await(exited)) !== 0)
      return yield* fail("Pi sign-in did not complete. Try again.");
  }, Effect.scoped);

  const logout = Effect.fail(
    new ProviderSetupError({
      instanceId,
      operation: "logout",
      detail: "T3 Code does not sign Pi out.",
    }),
  );
  const controller = yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: "pi-openai-codex" },
    methods: Effect.succeed([METHOD]),
    timeoutMs: 15 * 60_000,
    authenticate: (_methodId, context) =>
      options.prepareCwd.pipe(
        Effect.mapError(() => fail("Could not prepare the Pi sign-in directory.")),
        Effect.andThen(checkSignedOut),
        Effect.andThen(runLogin(context)),
        Effect.andThen(context.verifying),
        Effect.andThen(options.onChanged),
      ),
    logout,
  });
  const auth: ProviderAuthController = { ...controller, logout: () => logout };
  return auth;
});
