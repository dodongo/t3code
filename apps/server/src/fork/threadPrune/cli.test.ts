import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NetService from "@t3tools/shared/Net";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as FileSystem from "effect/FileSystem";
import { realTest } from "../../../testkit/realTest.ts";
import { threadCommand } from "../../cli/thread.ts";

it.effect("thread prune rejects retention below 30 days before signing in", () =>
  Command.runWith(threadCommand, { version: "0.0.0" })(["prune", "--days", "29"]).pipe(
    Effect.flip,
    Effect.tap((error) =>
      Effect.sync(() => {
        expect(error._tag).toBe("ShowHelp");
        if (error._tag === "ShowHelp") {
          expect(error.errors).toHaveLength(1);
          expect(error.errors[0]?.message).toMatch(/greater than or equal to 30|>= 30/);
        }
      }),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

realTest(it.effect)("thread prune lists without --apply or --json", () =>
  Effect.gen(function* () {
    const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-prune-",
    });
    return yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "prune",
      "--base-dir",
      baseDir,
    ]);
  }).pipe(
    Effect.scoped,
    Effect.flip,
    Effect.tap((error) =>
      Effect.sync(() => expect(error._tag).toBe("ThreadServerNotRunningError")),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);
