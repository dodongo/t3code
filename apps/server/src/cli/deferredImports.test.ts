import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";

const hooks = vi.hoisted(() => ({
  importsAttempted: [] as string[],
  historyImportStarted: Promise.withResolvers<void>(),
  releaseHistoryImport: Promise.withResolvers<void>(),
  runClaudeHistoryWorker: vi.fn(async () => {}),
}));

vi.mock("../server.ts", () => {
  hooks.importsAttempted.push("server");
  throw new Error("server import failed");
});
vi.mock("@dotfiles/device/DeviceService", () => {
  hooks.importsAttempted.push("DeviceService");
  throw new Error("Device service import failed");
});
vi.mock("@dotfiles/device/DeviceServer", () => {
  hooks.importsAttempted.push("deviceServe");
  throw new Error("Device server import failed");
});
vi.mock("../mcp/McpHttpServer.ts", () => {
  hooks.importsAttempted.push("McpHttpServer");
  throw new Error("MCP server import failed");
});
vi.mock("../orchestration-v2/runtimeLayer.ts", () => {
  hooks.importsAttempted.push("runtimeLayer");
  throw new Error("runtime import failed");
});
vi.mock("../claudeHistoryWorker.ts", async () => {
  hooks.importsAttempted.push("claudeHistoryWorker");
  hooks.historyImportStarted.resolve();
  await hooks.releaseHistoryImport.promise;
  return { runClaudeHistoryWorker: hooks.runClaudeHistoryWorker };
});

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(layerCliRuntime));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("CLI deferred imports", (it) => {
  it.effect("runs commands that do not need them without loading them", () =>
    Effect.gen(function* () {
      hooks.importsAttempted.length = 0;
      for (const args of [
        ["--version"],
        ["--help"],
        ["project", "--help"],
        ["thread", "--help"],
        ["device", "serve", "--help"],
      ]) {
        yield* runCli(args);
      }
      assert.deepEqual(hooks.importsAttempted, []);
    }),
  );

  it.effect("loads the shared device server only when device serve runs", () =>
    Effect.gen(function* () {
      hooks.importsAttempted.length = 0;
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const exit = yield* runCli(["device", "serve", "--base-dir", baseDir]).pipe(Effect.exit);
      assert.isTrue(Exit.hasDies(exit));
      assert.deepEqual(hooks.importsAttempted, ["deviceServe"]);
    }),
  );
});
