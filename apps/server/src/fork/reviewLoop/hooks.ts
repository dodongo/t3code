import type { ThreadId } from "@t3tools/contracts";
import * as NodeOS from "node:os";
import * as Layer from "effect/Layer";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import { SqlClient } from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

const decodeApproval = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      threadId: Schema.String,
      verdict: Schema.Literal("approve"),
      score: Schema.Number,
      recordedAt: Schema.String,
    }),
  ),
);
const isReviewRefusal = Schema.is(ForkRefusal);

export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(
    (yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(""))) ||
      path.join(NodeOS.homedir(), ".local", "state"),
    "git-repo",
  );
  const check = Effect.fn("ReviewLoop.check")(function* (
    threadId: ThreadId,
    profile: string | undefined,
    parentThreadId: ThreadId | null,
  ) {
    if (profile === undefined || parentThreadId === null) return;
    const { delegation } = yield* settings.getSettings;
    const limits = delegation.profiles[profile]?.reviewLoop;
    if (limits === undefined) return;
    const completed = yield* store.completedRuns(threadId, limits.maxRounds);
    const oldest = completed.at(-1);
    if (oldest === undefined) return;
    const advisorStart = yield* store.latestChildRunStart(
      parentThreadId,
      limits.escalateTo,
      oldest.sequence,
    );
    const earliest = Math.min(...completed.map(({ startedAt }) => startedAt ?? Infinity));
    const latest = Math.max(...completed.map(({ completedAt }) => completedAt));
    const log = yield* fileSystem.readFileString(path.join(directory, "reviews.jsonl")).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
    );
    const approvals = log.split("\n").flatMap((line) => {
      if (!line.includes(threadId)) return [];
      const record = decodeApproval(line);
      if (Option.isNone(record)) return [];
      const recordedAt = Date.parse(record.value.recordedAt);
      return recordedAt >= earliest && recordedAt <= latest
        ? [{ ...record.value, recordedAt }]
        : [];
    });
    const counted = [];
    for (const run of completed) {
      if (run.sequence < advisorStart) break;
      const startedAt = run.startedAt;
      if (
        startedAt !== null &&
        approvals.some(
          (approval) =>
            approval.threadId === threadId &&
            approval.score >= 9 &&
            approval.recordedAt >= startedAt &&
            approval.recordedAt <= run.completedAt,
        )
      )
        break;
      counted.push(run.id);
    }
    if (counted.length < Math.min(limits.maxRounds, limits.maxLowScores)) return;
    const replies = yield* store.finalReplies(threadId, counted.reverse());
    const rounds = replies.map((text) => {
      const score = Number(/^SCORE:[ \t]*(\d+(?:\.\d+)?)\/10\b/m.exec(text)?.[1]);
      return { text, score: Number.isFinite(score) && score >= 0 && score <= 10 ? score : null };
    });
    const lowScores = rounds.filter(
      ({ score }) => score !== null && score < limits.lowScore,
    ).length;
    const reason =
      rounds.length >= limits.maxRounds
        ? `${rounds.length} ${rounds.length === 1 ? "round" : "rounds"} without approval`
        : lowScores >= limits.maxLowScores
          ? `${lowScores} ${lowScores === 1 ? "score" : "scores"} below ${limits.lowScore}/10`
          : undefined;
    if (reason === undefined) return;
    const findings = path.join(directory, "review-findings");
    const file = path.join(findings, `${encodeURIComponent(threadId)}.txt`);
    const write = yield* fileSystem
      .makeDirectory(findings, { recursive: true })
      .pipe(
        Effect.andThen(
          fileSystem.writeFileString(
            file,
            rounds.map(({ text }, index) => `Round ${index + 1}\n${text}`).join("\n\n"),
            { mode: 0o600 },
          ),
        ),
        Effect.result,
      );
    const instructions =
      write._tag === "Success"
        ? `Send the findings at ${file} to the ${limits.escalateTo} profile.`
        : `Could not write the findings file at ${file}. Read the findings from the reviewer thread and send them to the ${limits.escalateTo} profile.`;
    return yield* new ForkRefusal({ message: `REVIEW STOP: ${reason}. ${instructions}` });
  });
  const guard = (effect: Effect.Effect<void, Error>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isReviewRefusal(error)
          ? error
          : new ForkRefusal({ message: `Unable to check the review loop: ${error.message}` }),
      ),
    );
  return {
    beforeAgentRun: ({ targetThreadId, profile, parentThreadId }) =>
      guard(check(targetThreadId, profile, parentThreadId)),
    beforeQueuedDelivery: ({ threadId, creationSource, reason }) =>
      creationSource !== "mcp" || reason !== "declinedSteer"
        ? Effect.void
        : guard(
            store
              .thread(threadId)
              .pipe(
                Effect.flatMap(({ profile, parentThreadId }) =>
                  check(threadId, profile, parentThreadId),
                ),
              ),
          ),
    runtimeInstructions: () => Effect.undefined,
  } satisfies ForkHooks["Service"];
});

export const reviewLoopLayer = Layer.unwrap(
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const sql = Context.getOrUndefined(services, SqlClient);
    const settings = Context.getOrUndefined(services, ServerSettingsService);
    const files = Context.getOrUndefined(services, FileSystem.FileSystem);
    const path = Context.getOrUndefined(services, Path.Path);
    if (sql === undefined || settings === undefined || files === undefined || path === undefined) {
      return ForkHooks.noop;
    }
    return Layer.effect(ForkHooks, makeReviewLoopHooks.pipe(Effect.orDie)).pipe(
      Layer.provide(ForkReadModel.layer),
      Layer.provide(
        Layer.succeedContext(
          Context.make(SqlClient, sql).pipe(
            Context.add(ServerSettingsService, settings),
            Context.add(FileSystem.FileSystem, files),
            Context.add(Path.Path, path),
          ),
        ),
      ),
    );
  }),
);
