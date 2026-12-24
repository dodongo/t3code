import { CommandId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { PullRequestProviderRegistry } from "../pullRequest/PullRequestProviderRegistry.ts";
import { withRateLimitBackoff } from "../pullRequest/PullRequestService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

const LIFETIME_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL = "1 minute";
const MAX_BACKOFF_MS = 60 * 60 * 1000;

const PushedBranch = Schema.Struct({
  threadId: ThreadId,
  cwd: TrimmedNonEmptyString,
  kind: SourceControlProviderKind,
  host: TrimmedNonEmptyString,
  repository: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  expiresAt: Schema.Int,
});
type PushedBranch = typeof PushedBranch.Type;
const StoredBranches = Schema.fromJsonString(Schema.Array(PushedBranch));
const decodeStored = Schema.decodeUnknownEffect(StoredBranches);
const encodeStored = Schema.encodeEffect(StoredBranches);

export type RecordPushedBranchResult =
  | {
      readonly host: string;
      readonly repository: string;
      readonly branch: string;
      readonly expiresAt: string;
    }
  | { readonly skipped: string };

export class PushedBranchError extends Schema.TaggedError<PushedBranchError>()(
  "PushedBranchError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const sameRecord = (a: PushedBranch, b: PushedBranch) =>
  a.threadId === b.threadId &&
  a.host === b.host &&
  a.repository === b.repository &&
  a.branch === b.branch;
const groupKey = (entry: PushedBranch) =>
  [entry.kind, entry.host, entry.repository, entry.branch].join("\u0000");

/**
 * Branches threads pushed, watched for a day until each has one open pull request to link. A
 * thread's work can live in a checkout other than its own, so its branch alone does not find them.
 */
export class PushedBranches extends Context.Service<
  PushedBranches,
  {
    readonly record: (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly remote: string;
      readonly branch: string;
    }) => Effect.Effect<RecordPushedBranchResult, PushedBranchError>;
    readonly sweep: Effect.Effect<void, PushedBranchError>;
  }
>()("t3/fork/pushedBranches") {}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const registry = yield* PullRequestProviderRegistry;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  const file = path.join(stateDir, "pushed-branches.json");
  const lock = yield* Semaphore.make(1);
  const rateLimits = yield* SourceControlRateLimit.SourceControlRateLimit;
  const retries = new Map<string, { readonly at: number; readonly failures: number }>();

  let entries: ReadonlyArray<PushedBranch> = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeStored),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
    Effect.catch((error) =>
      Effect.logWarning("Could not read pushed branches.", error).pipe(Effect.as([])),
    ),
  );

  const update = (change: (current: ReadonlyArray<PushedBranch>) => ReadonlyArray<PushedBranch>) =>
    lock.withPermit(
      Effect.gen(function* () {
        const next = change(entries);
        const staging = yield* fs.makeTempFileScoped({
          directory: stateDir,
          prefix: ".pushed-branches-",
        });
        yield* fs.writeFileString(staging, yield* encodeStored(next));
        yield* fs.rename(staging, file);
        entries = next;
      }).pipe(Effect.scoped),
    );

  const record: PushedBranches["Service"]["record"] = Effect.fn("PushedBranches.record")(
    function* ({
      threadId,
      cwd,
      remote,
      branch,
    }): Effect.fn.Return<RecordPushedBranchResult, PushedBranchError> {
      const identity = yield* identities
        .resolve(cwd)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PushedBranchError({ message: `Could not read the repository at ${cwd}.`, cause }),
          ),
        );
      if (identity === null) return { skipped: "no hosted repository" };
      if (identity.locator.remoteName !== remote) {
        return { skipped: `${remote} is not the repository remote ${identity.locator.remoteName}` };
      }
      const kind = identity.provider;
      const repository = sourceControlDefinitions.repositorySelector(identity);
      if (kind === undefined || kind === "unknown" || repository === null) {
        return { skipped: "unsupported host" };
      }
      const hostName = sourceControlDefinitions.changeRequestHost(identity, kind);
      const provider = yield* registry.get(kind, hostName);
      if (provider?.listOpenChangeRequestsFromBranch === undefined) {
        return { skipped: "no branch pull request lookup for this host" };
      }
      const expiresAt = (yield* Clock.currentTimeMillis) + LIFETIME_MS;
      const entry: PushedBranch = {
        threadId,
        cwd,
        kind,
        host: hostName,
        repository,
        branch,
        expiresAt,
      };
      yield* update((current) => [
        ...current.filter((other) => !sameRecord(other, entry)),
        entry,
      ]).pipe(
        Effect.mapError(
          (cause) => new PushedBranchError({ message: "Could not save the pushed branch.", cause }),
        ),
      );
      return {
        host: hostName,
        repository,
        branch,
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      };
    },
  );

  const lookup = Effect.fn("PushedBranches.lookup")(function* (
    group: ReadonlyArray<PushedBranch>,
    now: number,
  ) {
    const [first] = group;
    if (first === undefined) return [];
    const provider = yield* registry.get(first.kind, first.host);
    const list =
      provider === null
        ? undefined
        : withRateLimitBackoff(provider, first.host, rateLimits).listOpenChangeRequestsFromBranch;
    if (list === undefined) return [];
    const found = yield* list(first).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          const failures = (retries.get(groupKey(first))?.failures ?? 0) + 1;
          const backoff = Math.min(2 ** failures * 60_000, MAX_BACKOFF_MS);
          retries.set(groupKey(first), {
            at: Math.max(now + backoff, error.retryAt ?? 0),
            failures,
          });
        }).pipe(
          Effect.andThen(
            Effect.logWarning("pushed branch pull request lookup failed", {
              host: first.host,
              repository: first.repository,
              branch: first.branch,
              detail: error.detail,
            }),
          ),
        ),
      ),
      Effect.option,
    );
    if (found._tag === "None") return [];
    retries.delete(groupKey(first));
    const [only] = found.value;
    if (found.value.length !== 1 || only === undefined) return [];
    const link = sourceControlDefinitions.parseChangeRequestUrl(only.url)?.link;
    if (link === undefined) return [];
    const key = { ...link, url: only.url };
    const linked = yield* Effect.forEach(group, (entry) =>
      Effect.gen(function* () {
        const thread = yield* orchestrator.getThreadShell(entry.threadId);
        if (thread === null || thread.archivedAt !== null) return entry;
        if (threadPullRequestsOf(thread).some((link) => threadPullRequestKeysEqual(link, key))) {
          return entry;
        }
        const uuid = yield* random.uuidV4();
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`server:pushed-branch-pull-request:${thread.id}:${uuid}`),
          threadId: thread.id,
          host: key.host,
          repository: key.repository,
          number: key.number,
          url: key.url,
          source: "created",
        });
        return entry;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not link a pushed branch pull request", {
            threadId: entry.threadId,
            url: key.url,
            error,
          }).pipe(Effect.as(null)),
        ),
      ),
    );
    return linked.filter((entry) => entry !== null);
  });

  const sweep = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const live = entries.filter((entry) => entry.expiresAt > now);
    const groups = Map.groupBy(live, groupKey);
    const resolved = (yield* Effect.forEach(
      [...groups].filter(([key]) => (retries.get(key)?.at ?? 0) <= now),
      ([, group]) => lookup(group, now),
      { concurrency: 2 },
    )).flat();
    for (const key of retries.keys()) if (!groups.has(key)) retries.delete(key);
    if (resolved.length === 0 && live.length === entries.length) return;
    yield* update((current) =>
      current.filter(
        (entry) => entry.expiresAt > now && !resolved.some((done) => sameRecord(done, entry)),
      ),
    ).pipe(
      Effect.mapError(
        (cause) => new PushedBranchError({ message: "Could not save pushed branches.", cause }),
      ),
    );
  });

  const run = sweep.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("pushed branch sweep failed", cause),
    ),
    Effect.andThen(Effect.sleep(SWEEP_INTERVAL)),
    Effect.forever,
  );
  return { service: { record, sweep } satisfies PushedBranches["Service"], run };
});

export const layer = Layer.effect(
  PushedBranches,
  Effect.gen(function* () {
    const { service, run } = yield* make;
    yield* forkParked(run);
    return service;
  }),
);
