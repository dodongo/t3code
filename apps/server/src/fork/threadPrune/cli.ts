import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { projectLocationFlags } from "../../cli/config.ts";
import { printJson, reportThreadErrors, withThreadTools } from "../../cli/thread.ts";
import { pruneClientLabel, pruneDays, pruneResult } from "./protocol.ts";

class ThreadPruneFailedError extends Schema.TaggedError<
  ThreadPruneFailedError,
  { readonly brand: unique symbol }
>()("ThreadPruneFailedError", { count: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;

  override get message() {
    return `Failed to delete ${this.count} thread ${this.count === 1 ? "family" : "families"}.`;
  }
}

export const threadPruneCommand = Command.make("prune", {
  ...projectLocationFlags,
  days: Flag.Int("days").pipe(
    Flag.withSchema(pruneDays),
    Flag.withDescription("Delete threads idle for at least this many days, 30 or more."),
    Flag.withDefault(90),
  ),
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Delete the listed threads. Without it, prune only lists them."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON instead of text."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Preview thread families idle for at least this many days. Pass --apply to delete them.",
  ),
  Command.withHandler((flags) =>
    withThreadTools({ ...flags, clientLabel: pruneClientLabel }, (tools) =>
      Effect.gen(function* () {
        const result = yield* tools.call(
          "t3_thread_prune",
          { days: flags.days, apply: flags.apply },
          pruneResult,
        );
        if (flags.json) {
          yield* printJson(result);
        } else {
          for (const entry of result.entries) {
            yield* Console.log(
              `${entry.outcome}: ${entry.threadId} | ${entry.title} | ${entry.project} | ${entry.lastActivity} | ${entry.count} thread(s)${entry.reason ? ` | ${entry.reason}` : ""}`,
            );
          }
          yield* Console.log(
            `${flags.apply ? "Apply" : "Dry run"}: ${result.entries.length} families`,
          );
          for (const [reason, count] of Object.entries(result.skipped)) {
            yield* Console.log(`Skipped (${reason}): ${count}`);
          }
        }
        const count = result.entries.filter((entry) => entry.outcome === "failed").length;
        if (count > 0) {
          const error = new ThreadPruneFailedError({ count });
          yield* Console.error(error.message);
          return yield* error;
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);
