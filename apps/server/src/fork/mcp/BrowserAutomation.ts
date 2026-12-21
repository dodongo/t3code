import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import {
  BrowserProviderError,
  openBrowserTabRelay,
  type BrowserTabHost,
} from "./BrowserTabRelay.ts";
import { openExternalMcpTools } from "./ExternalMcpToolProvider.ts";
import { BrowserAction } from "./previewBrowser.ts";

const decodeAction = Schema.decodeUnknownEffect(BrowserAction);
const contract = { input: Schema.JsonObject, output: Schema.JsonObject };
const decodeBinding = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.Literal("ok"),
    binding_quality: Schema.Literal("exact"),
    mutation_allowed: Schema.Literal(true),
    target_id: Schema.NonEmptyString,
    tabs: Schema.Tuple([Schema.Struct({ tab_id: Schema.NonEmptyString })]),
  }),
);
const decodeRefs = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.Literal("ok"),
    refs: Schema.Array(Schema.Struct({ ref: Schema.NonEmptyString })),
  }),
);
const providerConfig = Schema.Struct({
  command: Schema.NonEmptyString,
  args: Schema.Array(Schema.String),
  tools: Schema.Struct({
    state: Schema.NonEmptyString,
    click: Schema.NonEmptyString,
    type: Schema.NonEmptyString,
  }),
});
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(providerConfig));
const defaults: typeof providerConfig.Type = {
  command: "embedded-browser-mcp",
  args: [],
  tools: { state: "get_browser_state", click: "browser_click", type: "browser_type" },
};
const connect = Effect.fn("BrowserAutomation.connect")(function* (
  host: BrowserTabHost,
  config: typeof providerConfig.Type,
) {
  const { socketPath, pid, windowId } = yield* openBrowserTabRelay(host);
  const provider = yield* openExternalMcpTools(
    { state: contract, click: contract, type: contract },
    {
      kind: "codemode",
      servers: { inline: { command: config.command, args: [...config.args, socketPath] } },
      tools: {
        state: `mcp__inline__${config.tools.state}`,
        click: `mcp__inline__${config.tools.click}`,
        type: `mcp__inline__${config.tools.type}`,
      },
    },
  );
  const session = SecureRandom.uuidV4Unsafe();
  const state = provider.bind("state");
  const binding = yield* state({ session, pid, window_id: windowId }).pipe(
    Effect.flatMap(decodeBinding),
  );
  const target = { session, target_id: binding.target_id, tab_id: binding.tabs[0].tab_id };
  return {
    snapshot: state({ ...target, snapshot_format: "semantic_v2" }),
    act: (action: "click" | "type", ref: string, text?: string) =>
      provider.bind(action)({ ...target, ref, ...(text === undefined ? {} : { text }) }),
  };
});

type Session = Pick<BrowserTabHost, "send"> & { readonly detach: () => Promise<void> };
interface Connection {
  readonly agent: string;
  readonly source: string | undefined;
  readonly scope: Scope.Closeable;
  readonly session: Promise<Session>;
  bound?: Effect.Success<ReturnType<typeof connect>>;
  snapshot?: { id: string; refs: Set<string> };
}

export const makeBrowserAutomation = Effect.fn("BrowserAutomation.make")(function* (
  stateDir: string,
) {
  const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>());
  const path = (yield* Path.Path).join(stateDir, "browser-provider.json");
  const readConfig = (yield* FileSystem.FileSystem)
    .readFileString(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  return (
    host: Pick<BrowserTabHost, "url" | "title"> & { readonly attach: () => Promise<Session> },
  ) => {
    let active: AbortController | undefined;
    let connection: Connection | undefined;
    let idle: Fiber.Fiber<void> | undefined;
    let changed = false;
    let drain = Promise.resolve();
    const close = () => {
      const old = connection;
      connection = undefined;
      if (old) {
        drain = run(
          Effect.all(
            [
              Effect.tryPromise({
                try: async () => (await old.session).detach(),
                catch: () =>
                  new BrowserProviderError({
                    message: "Desktop provider session closed during detach.",
                  }),
              }).pipe(Effect.catch(Effect.logWarning)),
              Scope.close(old.scope, Exit.void).pipe(Effect.catchCause(Effect.logError)),
            ],
            { concurrency: "unbounded", discard: true },
          ),
        );
      }
      return drain;
    };
    const revoke = () => {
      active?.abort();
      return close();
    };
    const perform = Effect.fn("BrowserAutomation.perform")(function* (agent: string, raw: unknown) {
      changed = false;
      if (idle) yield* Fiber.interrupt(idle);
      const { action, snapshotId, ref, text } = yield* decodeAction(raw);
      if (action === "snapshot") {
        const source = yield* readConfig;
        if (!connection || connection.agent !== agent || connection.source !== source) {
          const config = source === undefined ? defaults : yield* decodeConfig(source);
          yield* Effect.promise(close);
          const scope = yield* Scope.make();
          const session = host.attach();
          const entry: Connection = { agent, scope, source, session };
          connection = entry;
          const current = () =>
            active !== undefined && !active.signal.aborted && connection === entry;
          const { send } = yield* Effect.tryPromise({
            try: () => session,
            catch: () =>
              new BrowserProviderError({ message: "Cannot attach to the desktop browser." }),
          });
          entry.bound = yield* connect(
            {
              ...host,
              current,
              send: async (method, params) => {
                if (
                  changed &&
                  !(method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
                )
                  throw new BrowserProviderError({
                    message: "The page changed during the action.",
                  });
                return send(method, params);
              },
            },
            config,
          ).pipe(Scope.provide(scope));
        }
        const entry = connection;
        if (!entry.bound)
          return yield* new BrowserProviderError({ message: "Browser provider not connected." });
        const snapshot = yield* entry.bound.snapshot.pipe(
          Effect.onError(() => Effect.promise(close)),
        );
        const { refs } = yield* decodeRefs(snapshot).pipe(
          Effect.onError(() => Effect.promise(close)),
        );
        if (changed)
          return yield* new BrowserProviderError({
            message: "The page changed. Take a new snapshot.",
          });
        const id = SecureRandom.uuidV4Unsafe();
        entry.snapshot = { id, refs: new Set(refs.map(({ ref }) => ref)) };
        return { snapshotId: id, snapshot };
      }
      const bound = connection?.bound;
      if (
        !bound ||
        connection?.agent !== agent ||
        !connection.snapshot ||
        snapshotId !== connection.snapshot.id ||
        !ref ||
        !connection.snapshot.refs.has(ref) ||
        (action === "type") !== (text !== undefined) ||
        text?.endsWith("\n")
      )
        return yield* new BrowserProviderError({
          message: "Invalid browser action. Take a new snapshot first.",
        });
      delete connection.snapshot;
      return yield* bound.act(action, ref, text).pipe(Effect.onError(() => Effect.promise(close)));
    });
    return {
      revoke,
      invalidate: () => {
        changed = true;
        if (connection) delete connection.snapshot;
      },
      execute: async (agent: string, raw: unknown, remainingMs: number) => {
        active = new AbortController();
        try {
          return await run(
            perform(agent, raw).pipe(
              Effect.timeout(Math.max(1, remainingMs)),
              Effect.onError(() => (connection?.bound ? Effect.void : Effect.promise(close))),
              Effect.ensuring(
                Effect.gen(function* () {
                  if (connection)
                    idle = yield* Effect.sleep("2 minutes").pipe(
                      Effect.map(() => {
                        if (!active) void close();
                      }),
                      Effect.forkIn(connection.scope),
                    );
                }),
              ),
            ),
            { signal: active.signal },
          );
        } finally {
          active = undefined;
          await drain;
        }
      },
    };
  };
});
