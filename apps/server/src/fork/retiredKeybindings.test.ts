import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as Keybindings from "../keybindings.ts";

const layerKeybindings = () =>
  Keybindings.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3code-retired-keybindings-test-" }),
      ),
    ),
  );

it.layer(NodeServices.layer)("retired fork keybindings", (it) => {
  it.effect("removes saved voice shortcuts on startup so default sync keeps running", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const custom = { key: "mod+r", command: "script.run-tests.run" };
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "ctrl+shift+v", command: "voice.cycle", when: "!terminalFocus" },
          custom,
          { key: "ctrl+alt+shift+v", command: "voice.off", when: "!terminalFocus" },
        ]),
      );

      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const persisted: ReadonlyArray<{ readonly command: string }> = JSON.parse(
        yield* fs.readFileString(keybindingsConfigPath),
      );
      const commands = persisted.map((entry) => entry.command);
      assert.notInclude(commands, "voice.cycle");
      assert.notInclude(commands, "voice.off");
      assert.include(commands, custom.command);
      assert.include(commands, "terminal.new");
      assert.deepEqual((yield* keybindings.loadConfigState).issues, []);
    }).pipe(Effect.provide(layerKeybindings())),
  );
});
