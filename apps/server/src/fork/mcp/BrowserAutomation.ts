import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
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

export const BrowserAction = Schema.Struct({
  action: Schema.Literals(["snapshot", "click", "type"]),
  snapshotId: Schema.optional(Schema.NonEmptyString),
  ref: Schema.optional(Schema.NonEmptyString),
  text: Schema.optional(Schema.String),
});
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
const connect = Effect.fn("BrowserAutomation.connect")(function* (host: BrowserTabHost) {
  const { socketPath, pid, windowId } = yield* openBrowserTabRelay(host);
  const provider = yield* openExternalMcpTools(
    { state: contract, click: contract, type: contract },
    {
      kind: "codemode",
      servers: { inline: { command: "embedded-browser-mcp", args: [socketPath] } },
      tools: {
        state: "mcp__inline__get_browser_state",
        click: "mcp__inline__browser_click",
        type: "mcp__inline__browser_type",
      },
    },
  );
  const session = SecureRandom.uuidV4Unsafe();
  const state = provider.bind("state");
  const binding = yield* state({ session, pid, window_id: windowId }).pipe(
    Effect.flatMap(decodeBinding),
  );
  const target = { session, target_id: binding.target_id, tab_id: binding.tabs[0].tab_id };
  const snapshot = yield* state({ ...target, snapshot_format: "semantic_v2" });
  const { refs } = yield* decodeRefs(snapshot);
  const snapshotId = SecureRandom.uuidV4Unsafe();
  return {
    snapshotId,
    snapshot,
    refs: new Set(refs.map(({ ref }) => ref)),
    act: (action: "click" | "type", ref: string, text?: string) =>
      provider.bind(action)({ ...target, ref, ...(text === undefined ? {} : { text }) }),
  };
});

export const makeBrowserAutomation = Effect.fn("BrowserAutomation.make")(function* () {
  const run = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>());
  return (host: Omit<BrowserTabHost, "current">) => {
    let active = false;
    let connection:
      | {
          scope: Scope.Closeable;
          agent: string;
          bound?: Effect.Success<ReturnType<typeof connect>>;
        }
      | undefined;
    const revoke = () => {
      const old = connection;
      connection = undefined;
      if (old) {
        void run(Scope.close(old.scope, Exit.void));
      }
    };
    const perform = Effect.fn("BrowserAutomation.perform")(function* (agent: string, raw: unknown) {
      const { action, snapshotId, ref, text } = yield* decodeAction(raw);
      if (action === "snapshot") {
        revoke();
        const scope = yield* Scope.make();
        connection = { agent, scope };
        const current = () => active && connection?.scope === scope;
        const bound = yield* connect({ ...host, current }).pipe(Scope.provide(scope));
        if (!current() || !connection)
          return yield* new BrowserProviderError({ message: "Browser control changed." });
        connection.bound = bound;
        yield* Effect.sleep("2 minutes").pipe(
          Effect.map(() => {
            if (!active && connection?.scope === scope) revoke();
          }),
          Effect.forkIn(scope),
        );
        return { snapshotId: bound.snapshotId, snapshot: bound.snapshot };
      }
      const bound = connection?.bound;
      if (
        !bound ||
        connection?.agent !== agent ||
        snapshotId !== bound.snapshotId ||
        !ref ||
        !bound.refs.has(ref) ||
        (action === "type") !== (text !== undefined) ||
        text?.endsWith("\n")
      )
        return yield* new BrowserProviderError({
          message: "Invalid browser action. Take a new snapshot first.",
        });

      const result = yield* bound.act(action, ref, text);
      if (connection?.bound !== bound)
        return yield* new BrowserProviderError({ message: "Browser control changed." });
      revoke();
      return result;
    });
    return {
      revoke,
      execute: async (agent: string, raw: unknown, remainingMs: number) => {
        active = true;
        try {
          return await run(
            perform(agent, raw).pipe(
              Effect.timeout(Math.max(1, remainingMs)),
              Effect.onError(() => Effect.sync(revoke)),
            ),
          );
        } finally {
          active = false;
        }
      },
    };
  };
});
