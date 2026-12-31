import {
  SECRET_REF_PATTERN,
  type SecretRef,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  SECRET_DISPLAY_PREFIX,
  SecretRequestError,
  type SecretDisplay,
  type SecretDisplayInput,
} from "@t3tools/contracts/secretRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Metrics from "../../observability/Metrics.ts";
import * as SecretPipe from "../../secrets/secretPipe.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const keyOf = (ref: SecretRef) => ref.slice(SECRET_REF_PREFIX.length);
const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;
export const BROWSER_VALUE_TTL_MS = 60 * 1000;
const PIPE_READ_WINDOW_MS = 30 * 60 * 1000;
const SHOW_PIPE_POLL_MS = 100;
const LEGACY_STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;

type HeldKind = "ref" | "file" | "browser";

type HeldValue = {
  readonly kind: HeldKind;
  readonly projectId: string;
  readonly value: Redacted.Redacted<string>;
  readonly savedAt: number;
  readonly ttlMs: number;
};

export function makeSecretDisplays() {
  type Display = {
    readonly owner?: import("../mcp/secretOwner.ts").SecretOwner;
    readonly value: SecretDisplay["value"];
    readonly expiresAt: number;
  };
  const active = new Map<string, Display & { readonly threadId: ThreadId }>();
  const dismissDisplay = ({ threadId, turnItemId }: SecretDisplayInput) =>
    Effect.sync(() => {
      if (active.get(turnItemId)?.threadId === threadId) active.delete(turnItemId);
    });
  return {
    showDisplay: (input: SecretDisplayInput, display: Display) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          active.set(input.turnItemId, { ...display, threadId: input.threadId });
          return input;
        }),
        dismissDisplay,
      ),
    readDisplay: ({ threadId, turnItemId }: SecretDisplayInput) =>
      Effect.map(Clock.currentTimeMillis, (now): SecretDisplay | null => {
        const entry = active.get(turnItemId);
        return entry?.threadId === threadId &&
          now < entry.expiresAt &&
          entry.owner?.state(now) !== "closed"
          ? { value: entry.value, remainingMs: entry.expiresAt - now }
          : null;
      }),
    dismissDisplay,
  };
}

export interface SecretRequestExtensions extends Pick<
  ReturnType<typeof makeSecretDisplays>,
  "showDisplay" | "readDisplay"
> {
  /**
   * Takes a saved `browser` request's value out of memory. It can be taken once, within
   * `BROWSER_VALUE_TTL_MS` of the answer; after that, or a second time, there is none.
   */
  readonly takeBrowserValue: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: string;
  }) => Effect.Effect<Option.Option<Redacted.Redacted<string>>>;
  /** Drops any value the user typed into a card, unused. */
  readonly discard: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: string;
  }) => Effect.Effect<void>;
  /**
   * Makes a pipe a command writes values into for the user and returns its path. Each line
   * goes to `onValue` until the writer closes the pipe, `isOpen` turns false, or 30 minutes
   * pass; then the pipe is removed. A retry while it is open gets the same path.
   */
  readonly openShowPipe: (input: {
    readonly threadId: ThreadId;
    /** The provider session's namespace, so two sessions' keys never share a pipe. */
    readonly requestNamespace: string;
    readonly requestKey: string;
    readonly isOpen: Effect.Effect<boolean>;
    readonly onClose: () => void;
    readonly onValue: (value: Redacted.Redacted<string>) => Effect.Effect<void>;
  }) => Effect.Effect<string, SecretRequestError>;
}

export const makeSecretRequestDelivery = Effect.fnUntraced(function* (
  refFor: (threadId: ThreadId, turnItemId: string, field?: string) => Effect.Effect<SecretRef>,
) {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layerScope = yield* Scope.Scope;
  const pipesSupported = SecretPipe.pipesSupportedOn(yield* HostProcess.Platform);
  const pipesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const held = new Map<string, HeldValue>();
  const servingPipes = new Set<string>();

  const isExpired = (entry: HeldValue, now: number) => now - entry.savedAt > entry.ttlMs;
  const dropExpired = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, entry] of held) if (isExpired(entry, now)) held.delete(key);
  });

  const validateDelivery = (turnItemId: string, kind: HeldKind | undefined, declined: boolean) =>
    turnItemId.startsWith(SECRET_DISPLAY_PREFIX) && !declined
      ? new SecretRequestError({ reason: "fields_mismatch" })
      : kind === "file" && !declined && !pipesSupported
        ? new SecretRequestError({ reason: "store_failed" })
        : Effect.void;

  const save = (
    ref: SecretRef,
    kind: HeldKind = "ref",
    projectId: ProjectId,
    value: string,
    savedAt: number,
  ) => {
    held.set(keyOf(ref), {
      kind,
      projectId,
      value: Redacted.make(value),
      savedAt,
      ttlMs: kind === "browser" ? BROWSER_VALUE_TTL_MS : SECRET_REF_TTL_MS,
    });
  };

  const remove = (ref: SecretRef) => held.delete(keyOf(ref));
  const savedRef = (ref: SecretRef) =>
    held.get(keyOf(ref))?.kind === "ref" ? Option.some(ref) : Option.none<SecretRef>();

  const take = Effect.fn("SecretRequests.take")(function* (input: {
    readonly key: string;
    readonly kind: HeldKind;
    readonly projectId?: ProjectId;
  }) {
    const entry = held.get(input.key);
    if (
      entry === undefined ||
      entry.kind !== input.kind ||
      (input.projectId !== undefined && entry.projectId !== input.projectId)
    ) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    held.delete(input.key);
    if (isExpired(entry, yield* Clock.currentTimeMillis)) {
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return entry.value;
  });

  const consume: (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) => Effect.Effect<string, SecretRequestError> = Effect.fn("SecretRequests.consume")(
    function* (input) {
      if (!SECRET_REF_PATTERN.test(input.ref)) {
        return yield* new SecretRequestError({ reason: "invalid_ref" });
      }
      return Redacted.value(
        yield* take({ key: keyOf(input.ref), kind: "ref", projectId: input.projectId }),
      );
    },
    Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
    Effect.tapError(() =>
      Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
    ),
  );

  const pipeFor = Effect.fn("SecretRequests.pipeFor")(function* (key: string) {
    if (!pipesSupported || pipesDir === undefined) {
      return yield* new SecretRequestError({ reason: "store_failed" });
    }
    const pipe = path.join(pipesDir, key);
    return { pipe, open: servingPipes.has(pipe), directory: pipesDir };
  });

  const makePipe = Effect.fn("SecretRequests.makePipe")(function* (
    pipe: string,
    directory: string,
  ) {
    yield* fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(directory, 0o700)),
      Effect.andThen(fileSystem.remove(pipe, { force: true })),
      Effect.andThen(
        Effect.tryPromise({
          try: () => SecretPipe.createPipe(pipe),
          catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
        }),
      ),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );
    servingPipes.add(pipe);
  });

  const servePipe = Effect.fn("SecretRequests.servePipe")(function* (
    key: string,
    value: Redacted.Redacted<string>,
  ) {
    const { pipe, open, directory } = yield* pipeFor(key);
    if (open) return pipe;
    yield* makePipe(pipe, directory);
    yield* Effect.promise((signal) =>
      SecretPipe.servePipeOnce(pipe, new TextEncoder().encode(Redacted.value(value)), {
        windowMs: PIPE_READ_WINDOW_MS,
        signal,
      }).finally(() => servingPipes.delete(pipe)),
    ).pipe(Effect.forkIn(layerScope));
    return pipe;
  });

  const deliverFile = Effect.fnUntraced(function* (ref: SecretRef) {
    const key = keyOf(ref);
    const existing = pipesDir === undefined ? undefined : path.join(pipesDir, key);
    if (existing !== undefined && servingPipes.has(existing)) return existing;
    const value = held.get(key);
    if (value?.kind !== "file" || isExpired(value, yield* Clock.currentTimeMillis)) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    const pipe = yield* servePipe(key, value.value);
    held.delete(key);
    return pipe;
  });

  const savePasted: (input: {
    readonly threadId: ThreadId;
    readonly requestNamespace: string;
    readonly requestKey: string;
    readonly value: string;
  }) => Effect.Effect<string, SecretRequestError> = Effect.fn("SecretRequests.savePasted")(
    function* (input) {
      const ref = yield* refFor(
        input.threadId,
        `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
      );
      return yield* servePipe(keyOf(ref), Redacted.make(input.value));
    },
  );

  const takeBrowserValue: SecretRequestExtensions["takeBrowserValue"] = Effect.fn(
    "SecretRequests.takeBrowserValue",
  )(function* (input) {
    const key = keyOf(yield* refFor(input.threadId, input.turnItemId));
    return yield* take({ key, kind: "browser" }).pipe(Effect.option);
  });

  const discard: SecretRequestExtensions["discard"] = Effect.fn("SecretRequests.discard")(
    function* (input) {
      held.delete(keyOf(yield* refFor(input.threadId, input.turnItemId)));
    },
  );

  const openShowPipe: SecretRequestExtensions["openShowPipe"] = Effect.fn(
    "SecretRequests.openShowPipe",
  )(function* (input) {
    const ref = yield* refFor(
      input.threadId,
      `show\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const { pipe, open, directory } = yield* pipeFor(keyOf(ref));
    if (open) return pipe;
    yield* makePipe(pipe, directory);
    const reader = yield* Effect.try({
      try: () => SecretPipe.openLineReader(pipe),
      catch: (cause) => new SecretRequestError({ reason: "store_failed", cause }),
    }).pipe(Effect.tapError(() => Effect.sync(() => servingPipes.delete(pipe))));
    const until = (yield* Clock.currentTimeMillis) + PIPE_READ_WINDOW_MS;
    yield* Effect.gen(function* () {
      while ((yield* Clock.currentTimeMillis) < until) {
        const { lines, closed } = reader.read();
        for (const line of lines) yield* input.onValue(Redacted.make(line));
        if (closed || !(yield* input.isOpen)) return;
        yield* Effect.sleep(`${SHOW_PIPE_POLL_MS} millis`);
      }
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("A show pipe stopped reading", { cause })),
      Effect.ensuring(
        Effect.sync(() => {
          input.onClose();
          reader.close();
          servingPipes.delete(pipe);
        }),
      ),
      Effect.forkIn(layerScope),
    );
    return pipe;
  });

  const removeLegacyPlaintext = Effect.gen(function* () {
    if (store.directory === undefined) return;
    let removed = 0;
    for (const file of yield* fileSystem.readDirectory(store.directory)) {
      const name = LEGACY_STORE_NAME_PATTERN.exec(file)?.[1];
      if (name !== undefined) {
        yield* store.remove(name);
        removed += 1;
      }
    }
    if (pipesDir !== undefined && (yield* fileSystem.exists(pipesDir))) {
      for (const file of yield* fileSystem.readDirectory(pipesDir)) {
        yield* fileSystem.remove(path.join(pipesDir, file), { force: true });
        removed += 1;
      }
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.legacy_removed": removed });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not remove secret values older versions stored", cause),
    ),
    Effect.withSpan("SecretRequests.removeLegacyPlaintext"),
  );
  yield* removeLegacyPlaintext;
  yield* dropExpired.pipe(
    Effect.delay("15 seconds"),
    Effect.repeat(Schedule.spaced("15 seconds")),
    Effect.forkScoped,
  );

  return {
    ...makeSecretDisplays(),
    validateDelivery,
    save,
    remove,
    savedRef,
    consume,
    deliverFile,
    savePasted,
    takeBrowserValue,
    discard,
    openShowPipe,
  };
});
