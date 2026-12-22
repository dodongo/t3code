import { decodePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import type { PromptSuggestionRequest } from "@t3tools/provider-core/server/ProviderAdapter";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

export const sampleAntigravityPrompt = Effect.fn("sampleAntigravityPrompt")(function* (input: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly model: string;
  readonly effort: string | undefined;
  readonly request: PromptSuggestionRequest;
}) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-prediction-" });
  const command = ChildProcess.make(
    input.binaryPath,
    ["--t3-prompt-suggestion", input.model, input.effort ?? "default"],
    {
      cwd,
      env: input.environment,
      stdin: {
        stream: Stream.encodeText(
          Stream.make([...input.request.history, input.request.instruction].join("\n")),
        ),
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
