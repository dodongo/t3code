import {
  decodePromptSuggestion,
  PROMPT_SUGGESTION_EFFORT,
} from "@t3tools/provider-core/server/promptSuggestion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

export const sampleAntigravityPrompt = Effect.fn("sampleAntigravityPrompt")(function* (input: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly model: string;
  readonly prompt: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-prediction-" });
  const command = ChildProcess.make(
    input.binaryPath,
    ["--t3-prompt-suggestion", input.model, PROMPT_SUGGESTION_EFFORT],
    {
      cwd,
      env: input.environment,
      stdin: {
        stream: Stream.encodeText(Stream.make(input.prompt)),
      },
    },
  );
  const result = yield* spawnAndCollect(input.binaryPath, command).pipe(
    Effect.timeout("30 seconds"),
  );
  if (result.code !== 0)
    return yield* Effect.fail({ _tag: "AntigravityPredictionFailed" } as const);
  return decodePromptSuggestion(result.stdout) ?? null;
}, Effect.scoped);
