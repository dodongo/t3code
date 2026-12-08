import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NetService from "@t3tools/shared/Net";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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

it.effect("thread prune lists without --apply or --json", () =>
  Command.runWith(threadCommand, { version: "0.0.0" })([
    "prune",
    "--base-dir",
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-prune-")),
  ]).pipe(
    Effect.flip,
    Effect.tap((error) =>
      Effect.sync(() => expect(error._tag).toBe("ThreadServerNotRunningError")),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);
