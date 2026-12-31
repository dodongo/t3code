import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { realTest } from "../../../testkit/realTest.ts";
import { sampleClaudePrompt } from "./promptSuggestion.ts";

realTest(it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32"))(
  "caches the history before the instruction and reads the final streamed result",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const binaryPath = path.join(directory, "claude");
      yield* fs.writeFileString(
        binaryPath,
        `#!/bin/sh
cat > "${directory}/stdin"
echo '{"type":"system","subtype":"init"}'
echo '{"type":"result","is_error":false,"result":"{\\"suggestion\\":\\"Run the tests\\"}"}'
`,
      );
      yield* fs.chmod(binaryPath, 0o755);
      const suggestion = yield* sampleClaudePrompt({
        request: { history: ["first", "second"], instruction: "Predict" },
        model: "claude-test",
        effort: "high",
        alwaysThinkingEnabled: undefined,
        binaryPath,
        cwd: directory,
        environment: process.env,
        launchEnv: undefined,
      });
      assert.equal(suggestion, "Run the tests");
      const stdin = yield* fs.readFileString(path.join(directory, "stdin"));
      assert.deepEqual(JSON.parse(stdin), {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: "first" },
            { type: "text", text: "second", cache_control: { type: "ephemeral", ttl: "1h" } },
            { type: "text", text: "Predict" },
          ],
        },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
