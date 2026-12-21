import * as Deferred from "effect/Deferred";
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

type Dispatch =
  | { action: "navigate"; url: string }
  | { action: "click" | "hover" | "double_click" | "right_click"; x: number; y: number };
const navigationReply = Schema.is(
  Schema.Struct({
    loaderId: Schema.optional(Schema.String),
    isDownload: Schema.optional(Schema.Boolean),
    errorText: Schema.optional(Schema.String),
  }),
);
const navigationAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("ok") }));
const pointerDispatched = Schema.is(
  Schema.Struct({
    route: Schema.Literal("trusted_input"),
    effect: Schema.Literals(["unverifiable", "confirmed"]),
  }),
);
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
    navigate: Schema.optional(Schema.NonEmptyString),
    pointer: Schema.optional(Schema.NonEmptyString),
  }),
});
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(providerConfig));
const defaults: typeof providerConfig.Type = {
  command: "embedded-browser-mcp",
  args: [],
  tools: {
    state: "get_browser_state",
    click: "browser_click",
    type: "browser_type",
    navigate: "browser_navigate",
    pointer: "browser_pointer",
  },
};
const connect = Effect.fn("BrowserAutomation.connect")(function* (
  host: BrowserTabHost,
  config: typeof providerConfig.Type,
) {
  const { socketPath, pid, windowId } = yield* openBrowserTabRelay(host);
  const provider = yield* openExternalMcpTools(
    {
      state: contract,
      click: contract,
      type: contract,
      ...(config.tools.navigate ? { navigate: contract } : {}),
      ...(config.tools.pointer ? { pointer: contract } : {}),
    },
    {
      kind: "codemode",
      servers: { inline: { command: config.command, args: [...config.args, socketPath] } },
      tools: {
        state: `mcp__inline__${config.tools.state}`,
        click: `mcp__inline__${config.tools.click}`,
        type: `mcp__inline__${config.tools.type}`,
        ...(config.tools.navigate ? { navigate: `mcp__inline__${config.tools.navigate}` } : {}),
        ...(config.tools.pointer ? { pointer: `mcp__inline__${config.tools.pointer}` } : {}),
      },
    },
  );
  const session = SecureRandom.uuidV4Unsafe();
  const state = provider.bind("state");
  const navigate = provider.bind("navigate");
  const pointer = provider.bind("pointer");
  const actions = { click: provider.bind("click"), type: provider.bind("type") };
  const binding = yield* state({ session, pid, window_id: windowId }).pipe(
    Effect.flatMap(decodeBinding),
  );
  const target = { session, target_id: binding.target_id, tab_id: binding.tabs[0].tab_id };
  return {
    dispatch: (input: Dispatch) =>
      input.action === "navigate"
        ? navigate({ ...target, url: input.url })
        : input.action === "click"
          ? actions.click({ ...target, x: input.x, y: input.y })
          : pointer({ ...target, ...input }),
    snapshot: state({ ...target, snapshot_format: "semantic_v2" }),
    act: (action: "click" | "type", ref: string, text?: string) =>
      actions[action]({ ...target, ref, ...(text === undefined ? {} : { text }) }),
  };
});

type Session = Pick<BrowserTabHost, "send"> & { readonly detach: () => Promise<void> };
interface Connection {
  readonly agent: string;
  readonly source: string | undefined;
  readonly scope: Scope.Closeable;
  readonly session: Promise<Session>;
  bound?: Effect.Success<ReturnType<typeof connect>>;
  fallback?: Effect.Success<ReturnType<typeof connect>>;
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
    let slot: "bound" | "fallback" = "bound";
    let semantic = false;
    let navigation:
      | { url?: string; error?: BrowserProviderError; committed: Deferred.Deferred<void> }
      | undefined;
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
    const perform = Effect.fn("BrowserAutomation.perform")(function* (
      agent: string,
      request: Dispatch | { raw: unknown },
    ) {
      changed = false;
      semantic = "raw" in request;
      slot = "bound";
      if (idle) yield* Fiber.interrupt(idle);
      const input = "raw" in request ? yield* decodeAction(request.raw) : undefined;
      if (!input || input.action === "snapshot") {
        const source = yield* readConfig;
        const config = source === undefined ? defaults : yield* decodeConfig(source);
        if (!("raw" in request)) {
          const capability = request.action === "navigate" ? "navigate" : "pointer";
          if (!config.tools[capability]) slot = "fallback";
        }
        if (!connection || connection.agent !== agent || connection.source !== source) {
          yield* Effect.promise(close);
          const scope = yield* Scope.make();
          const session = host.attach();
          connection = { agent, scope, source, session };
        }
        const entry = connection;
        const selected = slot;
        if (!entry[selected]) {
          const current = () =>
            active !== undefined &&
            !active.signal.aborted &&
            connection === entry &&
            selected === slot;
          const { send } = yield* Effect.tryPromise({
            try: () => entry.session,
            catch: () =>
              new BrowserProviderError({ message: "Cannot attach to the desktop browser." }),
          });
          entry[selected] = yield* connect(
            {
              ...host,
              current,
              takeNavigation: (url) => {
                if (navigation?.url !== url || changed) return false;
                delete navigation.url;
                return true;
              },
              send: async (method, params) => {
                if (
                  changed &&
                  !(method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")
                )
                  throw new BrowserProviderError({
                    message: "The page changed during the action.",
                  });
                const pending = method === "Page.navigate" ? navigation : undefined;
                const result = await send(method, params);
                if (pending && navigationReply(result)) {
                  const message = result.isDownload ? "Download is starting" : result.errorText;
                  if (message) pending.error = new BrowserProviderError({ message });
                  else if (!result.loaderId) Deferred.doneUnsafe(pending.committed, Effect.void);
                }
                return result;
              },
            },
            selected === "fallback" ? defaults : config,
          ).pipe(
            Scope.provide(entry.scope),
            Effect.onError(() => Effect.promise(close)),
          );
        }
        const bound = entry[selected];
        if (!bound)
          return yield* new BrowserProviderError({ message: "Browser provider not connected." });
        if (!("raw" in request)) {
          delete entry.snapshot;
          navigation =
            request.action === "navigate"
              ? { url: request.url, committed: Deferred.makeUnsafe<void>() }
              : undefined;
          const result = yield* bound.dispatch(request).pipe(
            Effect.mapError((cause) => navigation?.error ?? cause),
            Effect.onError(() => Effect.promise(close)),
          );
          if (navigation?.error) return yield* navigation.error;
          if (
            !(request.action === "navigate"
              ? navigationAccepted(result) && navigation?.url === undefined
              : pointerDispatched(result))
          )
            return yield* new BrowserProviderError({
              message:
                "Browser provider did not confirm the action. Check the tab before retrying.",
            });
          if (navigation) yield* Deferred.await(navigation.committed);
          return;
        }
        const snapshot = yield* bound.snapshot.pipe(Effect.onError(() => Effect.promise(close)));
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
      const { action, snapshotId, ref, text } = input;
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
    const invoke = async (
      agent: string,
      request: Dispatch | { raw: unknown },
      remainingMs: number,
    ) => {
      active = new AbortController();
      try {
        return await run(
          perform(agent, request).pipe(
            Effect.timeout(Math.max(1, remainingMs)),
            Effect.onError(() => (connection?.[slot] ? Effect.void : Effect.promise(close))),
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
        navigation = undefined;
        active = undefined;
        await drain;
      }
    };
    return {
      revoke,
      invalidate: (frame: "main" | "child" | "dialog" = "dialog") => {
        if (frame === "main" && navigation && navigation.url === undefined)
          Deferred.doneUnsafe(navigation.committed, Effect.void);
        if (frame !== "child" || semantic) changed = true;
        if (connection) delete connection.snapshot;
      },
      execute: (agent: string, raw: unknown, remainingMs: number) =>
        invoke(agent, { raw }, remainingMs),
      dispatch: (agent: string, request: Dispatch, remainingMs: number) =>
        invoke(agent, request, remainingMs),
    };
  };
});
