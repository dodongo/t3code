import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { realTest } from "../../testkit/realTest.ts";

const PROBE_SCRIPT = `
import * as NodeFs from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

const binCliUrl = NodeUrl.pathToFileURL("src/binCli.ts").href;
const deviceServer = import.meta.resolve("@dotfiles/device/DeviceServer");
const authUrl = NodeUrl.pathToFileURL("src/auth/EnvironmentAuth.ts").href;
const deferred = new Set([
  deviceServer,
  import.meta.resolve("@dotfiles/device/DeviceService"),
  NodeUrl.pathToFileURL("src/mcp/McpHttpServer.ts").href,
  authUrl,
  NodeUrl.pathToFileURL("src/server.ts").href,
  NodeUrl.pathToFileURL("src/persistence/DatabaseMaintenance.ts").href,
  NodeUrl.pathToFileURL("src/orchestration-v2/runtimeLayer.ts").href,
  NodeUrl.pathToFileURL("src/project/ProjectService.ts").href,
  NodeUrl.pathToFileURL("src/workspace/WorkspaceFolders.ts").href,
  NodeUrl.pathToFileURL("src/claudeHistoryWorker.ts").href,
]);

let binCliLoaded = false;
const deferredLoaded = [];

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    if (url === binCliUrl) binCliLoaded = true;
    if (deferred.has(url)) deferredLoaded.push(url);
    if (url === deviceServer) throw new Error("intercepted device server import");
    return nextLoad(url, context);
  },
});

const [NodeCrypto, NodeServices, NetService, Effect, Exit, Layer, FetchHttpClient, { runCliWith }] =
  await Promise.all([
    import("@effect/platform-node/NodeCrypto"),
    import("@effect/platform-node/NodeServices"),
    import("@t3tools/shared/Net"),
    import("effect/Effect"),
    import("effect/Exit"),
    import("effect/Layer"),
    import("effect/http/FetchHttpClient"),
    import("./src/binCli.ts"),
  ]);

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);
for (const args of [
  ["--version"],
  ["--help"],
  ["thread", "--help"],
  ["thread", "start", "--help"],
  ["device", "serve", "--help"],
  ["settings", "check", "--help"],
  ["workflow", "--help"],
  // Last, because project commands load auth up front.
  ["project", "--help"],
]) {
  if (args[0] === "project") deferred.delete(authUrl);
  await Effect.runPromise(runCliWith(args, { version: "0.0.0" }).pipe(Effect.provide(layer)));
}

const helpImports = deferredLoaded.splice(0);
const baseDir = await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "t3-cli-device-"));
let deviceImportDied;
try {
  const exit = await Effect.runPromiseExit(
    runCliWith(["device", "serve", "--base-dir", baseDir], { version: "0.0.0" })
      .pipe(Effect.provide(layer)),
  );
  deviceImportDied = Exit.hasDies(exit);
} finally {
  await NodeFs.rm(baseDir, { recursive: true, force: true });
}
process.stdout.write("\\nRESULT:" + JSON.stringify({ binCliLoaded, helpImports, deviceImports: deferredLoaded, deviceServer, deviceImportDied }) + "\\n");
`;

realTest(it.live)(
  "CLI deferred imports: loads heavyweight modules only for commands that need them",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const execPath = yield* HostProcess.ExecutablePath;
      const serverDir = path.resolve(import.meta.dirname, "../..");

      const stdout = yield* spawner.string(
        ChildProcess.make(execPath, ["--input-type=module", "-e", PROBE_SCRIPT], {
          cwd: serverDir,
        }),
      );
      const resultLine = stdout.split(/\r?\n/).findLast((line) => line.startsWith("RESULT:"));
      assert.isDefined(resultLine, `Expected probe result in stdout:\n${stdout}`);
      const result = JSON.parse(resultLine.slice("RESULT:".length)) as {
        readonly binCliLoaded: boolean;
        readonly helpImports: ReadonlyArray<string>;
        readonly deviceImports: ReadonlyArray<string>;
        readonly deviceServer: string;
        readonly deviceImportDied: boolean;
      };

      assert.isTrue(result.binCliLoaded);
      assert.deepStrictEqual(result.helpImports, []);
      assert.isTrue(result.deviceImportDied);
      assert.deepStrictEqual(result.deviceImports, [result.deviceServer]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
