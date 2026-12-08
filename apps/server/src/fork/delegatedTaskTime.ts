import { NodeId, type ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ForkReadModel } from "./ReadModel.ts";
export const getActiveTaskTime = Effect.fn("DelegatedTaskTime.getActiveTaskTime")(function* (
  threadId: ThreadId,
) {
  const projections = yield* ProjectionStoreV2;
  const child = yield* projections.getThread(threadId);
  const { parentThreadId } = child.lineage;
  if (parentThreadId === null || child.archivedAt !== null || child.deletedAt !== null) return null;

  const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
    subagentChildThreadIds: [threadId],
  });
  const task = subagents.find(
    (task) =>
      task.childThreadId === threadId &&
      task.origin === "app_owned" &&
      task.startedAt !== null &&
      (task.status === "running" || task.status === "waiting" || task.status === "pending"),
  );
  if (task?.startedAt == null) return null;

  const { delegation } = yield* (yield* ServerSettingsService).getSettings;
  const profile = child.delegationProfile;
  const profileLimit =
    profile === undefined ? undefined : delegation.profiles[profile]?.timeLimitMinutes;
  const taskTime = yield* DelegatedTaskTime;
  return {
    child,
    task,
    startedAt: DateTime.toEpochMillis(task.startedAt),
    readLimitSeconds:
      profileLimit === undefined
        ? null
        : taskTime.addedMinutes(task.id).pipe(Effect.map((added) => (profileLimit + added) * 60)),
  };
});

const AddedTime = Schema.Record(
  NodeId,
  Schema.Struct({ minutes: Schema.Int, keepUntilMs: Schema.Number }),
);
type AddedTime = typeof AddedTime.Type;
const DAY_MS = 24 * 60 * 60 * 1000;
const AddedTimeJson = Schema.fromJsonString(AddedTime);

export const readTaskTime = Effect.fn("DelegatedTaskTime.readTaskTime")(function* (
  threadId: ThreadId,
) {
  const timing = yield* getActiveTaskTime(threadId);
  const startedAt =
    timing?.startedAt ?? (yield* (yield* ForkReadModel).latestHumanMessageAt(threadId));
  if (startedAt === null) return null;
  const limitSeconds = timing?.readLimitSeconds == null ? null : yield* timing.readLimitSeconds;
  const now = yield* Clock.currentTimeMillis;
  return { elapsedSeconds: Math.floor((now - startedAt) / 1_000), limitSeconds };
});

/** Minutes parents added to delegated tasks' profile time limits. */
export class DelegatedTaskTime extends Context.Service<
  DelegatedTaskTime,
  {
    /** Unreadable added time counts as none, so the profile's limit still holds. */
    readonly addedMinutes: (taskId: NodeId) => Effect.Effect<number>;
    /**
     * Adds minutes to a task whose profile limit ends at `profileDeadlineMs` and returns its total
     * added minutes, or undefined when its extended deadline already passed. Each entry is kept
     * until a day after its extended deadline.
     */
    readonly addMinutes: (
      taskId: NodeId,
      minutes: number,
      profileDeadlineMs: number,
    ) => Effect.Effect<number | undefined, DelegatedTaskTimeError>;
    /** The id of each task that got added time. */
    readonly changes: Stream.Stream<NodeId>;
    /**
     * Runs a time-limit stop decision for one task so that no parent extends it between the
     * check of its deadline and the stop.
     */
    readonly withDeadlineDecision: <A, E, R>(
      taskId: NodeId,
      decide: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/fork/delegatedTaskTime") {}

export class DelegatedTaskTimeError extends Schema.TaggedError<DelegatedTaskTimeError>()(
  "DelegatedTaskTimeError",
  { message: Schema.String },
) {}

const make = Effect.fnUntraced(function* (
  read: Effect.Effect<AddedTime, DelegatedTaskTimeError>,
  write: (added: AddedTime) => Effect.Effect<void, DelegatedTaskTimeError>,
) {
  const changes = yield* PubSub.unbounded<NodeId>();
  const tasks = yield* KeyedLock.make<NodeId>();
  const fileWrites = yield* Semaphore.make(1);
  const addMinutes = Effect.fn("DelegatedTaskTime.addMinutes")(
    function* (taskId: NodeId, minutes: number, profileDeadlineMs: number) {
      const now = yield* Clock.currentTimeMillis;
      const kept = Object.fromEntries(
        Object.entries(yield* read).filter(([, entry]) => entry.keepUntilMs > now),
      );
      const previous = kept[taskId]?.minutes ?? 0;
      if (now >= profileDeadlineMs + previous * 60_000) return undefined;
      const total = previous + minutes;
      const keepUntilMs = profileDeadlineMs + total * 60_000 + DAY_MS;
      yield* write({ ...kept, [taskId]: { minutes: total, keepUntilMs } });
      yield* PubSub.publish(changes, taskId);
      return total;
    },
    (effect, taskId) => tasks.withLock(taskId, fileWrites.withPermit(effect)),
  );
  return DelegatedTaskTime.of({
    addedMinutes: Effect.fn("DelegatedTaskTime.addedMinutes")(
      function* (taskId: NodeId) {
        return (yield* read)[taskId]?.minutes ?? 0;
      },
      Effect.tapError((cause) =>
        Effect.logWarning("Delegated task added time could not be read", { cause }),
      ),
      Effect.orElseSucceed(() => 0),
    ),
    addMinutes,
    changes: Stream.fromPubSub(changes),
    withDeadlineDecision: tasks.withLock,
  });
});

export const layer = Layer.effect(
  DelegatedTaskTime,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join((yield* ServerConfig).stateDir, "delegated-task-added-time.json");
    const read = fs.readFileString(file).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(AddedTimeJson)),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<AddedTime>({})),
      Effect.mapError((cause) => new DelegatedTaskTimeError({ message: `${file}: ${cause}` })),
    );
    const write = (added: AddedTime) =>
      writeFileStringAtomically({ filePath: file, contents: JSON.stringify(added) }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => new DelegatedTaskTimeError({ message: `${file}: ${cause}` })),
      );
    return yield* make(read, write);
  }),
);

export const layerMemory = Layer.effect(
  DelegatedTaskTime,
  Effect.gen(function* () {
    const store = yield* Ref.make<AddedTime>({});
    return yield* make(Ref.get(store), (added) => Ref.set(store, added));
  }),
);
