import { decodePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import type { PromptSuggestionRequest } from "@t3tools/provider-core/server/ProviderAdapter";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("result"),
      is_error: Schema.Literal(false),
      result: Schema.String,
      usage: Schema.optional(
        Schema.Struct({
          input_tokens: Schema.Number,
          cache_read_input_tokens: Schema.optional(Schema.Number),
          cache_creation_input_tokens: Schema.optional(Schema.Number),
        }),
      ),
    }),
  ),
);

export const sampleClaudePrompt = Effect.fn("sampleClaudePrompt")(function* (input: {
  readonly request: PromptSuggestionRequest;
  readonly model: string;
  readonly effort: string | undefined;
  readonly alwaysThinkingEnabled: boolean | undefined;
  readonly binaryPath: string;
  readonly cwd: string | null;
  readonly environment: NodeJS.ProcessEnv;
  readonly launchEnv: Readonly<Record<string, string>> | undefined;
}) {
  const env = input.launchEnv;
  const transport = yield* encodeJson({
    alwaysThinkingEnabled: input.alwaysThinkingEnabled,
    env: {
      CLAUDE_CODE_USE_BEDROCK: env?.CLAUDE_CODE_USE_BEDROCK,
      AWS_REGION: env?.AWS_REGION,
      AWS_PROFILE: env?.AWS_PROFILE,
    },
  });
  const { history, instruction } = input.request;
  // One hour outlasts most pauses between turns. The instruction follows the cached history.
  const message = yield* encodeJson({
    type: "user",
    message: {
      role: "user",
      content: [
        ...history.map((text, index) => ({
          type: "text",
          text,
          ...(index === history.length - 1
            ? { cache_control: { type: "ephemeral", ttl: "1h" } }
            : {}),
        })),
        { type: "text", text: instruction },
      ],
    },
  });
  const command = ChildProcess.make(
    input.binaryPath,
    ["--t3-prompt-suggestion", input.model, input.effort ?? "default", transport],
    {
      ...(input.cwd === null ? {} : { cwd: input.cwd }),
      env: input.environment,
      stdin: { stream: Stream.encodeText(Stream.make(`${message}\n`)) },
    },
  );
  const result = yield* spawnAndCollect(input.binaryPath, command).pipe(
    Effect.timeout("30 seconds"),
  );
  if (result.code !== 0) return yield* Effect.fail({ _tag: "ClaudePredictionFailed" } as const);
  const reply = yield* decodeReply(result.stdout.trim().split("\n").at(-1));
  if (reply.usage) yield* Effect.logDebug("claude.prompt-suggestion-usage", reply.usage);
  return decodePromptSuggestion(reply.result) ?? null;
});
