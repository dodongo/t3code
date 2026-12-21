import {
  decodePromptSuggestion,
  PROMPT_SUGGESTION_EFFORT,
  PROMPT_SUGGESTION_INSTRUCTION,
} from "@t3tools/provider-core/server/promptSuggestion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

const encodeTransport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      is_error: Schema.Literal(false),
      result: Schema.String,
    }),
  ),
);

export const sampleClaudePrompt = Effect.fn("sampleClaudePrompt")(function* (input: {
  readonly nativeThreadId: string;
  readonly model: string;
  readonly binaryPath: string;
  readonly cwd: string | null;
  readonly environment: NodeJS.ProcessEnv;
  readonly launchEnv: Readonly<Record<string, string>> | undefined;
}) {
  const env = input.launchEnv;
  const transport = yield* encodeTransport({
    env: {
      CLAUDE_CODE_USE_BEDROCK: env?.CLAUDE_CODE_USE_BEDROCK,
      AWS_REGION: env?.AWS_REGION,
      AWS_PROFILE: env?.AWS_PROFILE,
    },
  });
  const command = ChildProcess.make(
    input.binaryPath,
    [
      "--t3-prompt-suggestion",
      input.nativeThreadId,
      input.model,
      PROMPT_SUGGESTION_EFFORT,
      transport,
    ],
    {
      ...(input.cwd === null ? {} : { cwd: input.cwd }),
      env: input.environment,
      stdin: { stream: Stream.encodeText(Stream.make(PROMPT_SUGGESTION_INSTRUCTION)) },
    },
  );
  const result = yield* spawnAndCollect(input.binaryPath, command).pipe(
    Effect.timeout("30 seconds"),
  );
  if (result.code !== 0) return yield* Effect.fail({ _tag: "ClaudePredictionFailed" } as const);
  const reply = yield* decodeReply(result.stdout);
  return decodePromptSuggestion(reply.result) ?? null;
});
