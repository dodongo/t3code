import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const Areas = Schema.Record(
  Schema.String,
  Schema.Struct({
    paths: Schema.Array(Schema.String),
    reviewed: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
  }),
);
class WatchError extends Schema.TaggedError<WatchError, { readonly brand: unique symbol }>()(
  "WatchError",
  { message: Schema.String },
) {}
const formatConfig = (areas: typeof Areas.Type) => JSON.stringify(areas, null, 2);
const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Areas));

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* path.fromFileUrl(new URL("./upstream-watch.json", import.meta.url));
  const cwd = path.dirname(path.dirname(config));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const git = (...args: string[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", args, { cwd, stderr: "inherit" }),
        );
        const output = yield* Stream.mkString(Stream.decodeText(child.stdout));
        const status = yield* child.exitCode;
        if (status !== 0)
          return yield* new WatchError({
            message: "git " + args[0] + " failed (exit " + status + ").",
          });
        return output;
      }),
    );
  const areas = yield* decodeConfig(yield* fs.readFileString(config));
  const args = process.argv.slice(2);
  const [command, area, sha] = args;
  if (args.length === 0) {
    for (const [name, { reviewed, paths }] of Object.entries(areas)) {
      const log = yield* git("log", "--oneline", reviewed + "..upstream/main", "--", ...paths);
      yield* Console.log(name + ":" + (log.length ? "\n" + log.trimEnd() : ""));
    }
    return;
  }
  const entry = area && Object.hasOwn(areas, area) ? areas[area] : undefined;
  if (
    command !== "--mark" ||
    args.length !== 3 ||
    !area ||
    !entry ||
    !sha ||
    !/^[a-f0-9]{7,40}$/i.test(sha)
  ) {
    return yield* new WatchError({
      message: "Usage: node scripts/upstream-watch.ts [--mark <area> <sha>]",
    });
  }
  const reviewed = (yield* git("rev-parse", "--verify", sha + "^{commit}")).trim();
  const status = yield* spawner.exitCode(
    ChildProcess.make("git", ["merge-base", "--is-ancestor", reviewed, "upstream/main"], { cwd }),
  );
  if (status !== 0)
    return yield* new WatchError({ message: "Reviewed commit must be on upstream/main." });
  yield* fs.writeFileString(
    config,
    formatConfig({ ...areas, [area]: { ...entry, reviewed } }) + "\n",
  );
  const formatted = yield* spawner.exitCode(
    ChildProcess.make(path.join(cwd, "node_modules/.bin/vp"), ["fmt", config], {
      cwd,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (formatted !== 0)
    return yield* new WatchError({ message: "vp fmt failed (exit " + formatted + ")." });
}).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
