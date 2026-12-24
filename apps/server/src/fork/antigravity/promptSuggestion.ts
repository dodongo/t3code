import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { decodePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import type { PromptSuggestionRequest } from "@t3tools/provider-core/server/ProviderAdapter";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";

const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.String,
      conversation_id: Schema.String,
      usage: Schema.optional(
        Schema.Struct({
          input_tokens: Schema.optional(Schema.Number),
          cache_read_tokens: Schema.optional(Schema.Number),
        }),
      ),
    }),
  ),
);

interface Conversation {
  readonly scope: Scope.Closeable;
  readonly cwd: string;
  readonly model: string;
  id: string | undefined;
  history: ReadonlyArray<string>;
}

/**
 * Resumes one private Agy conversation per thread, sending only the history it has not seen, so
 * Gemini can reuse its prompt cache. Conversations are deleted when the owning scope closes.
 */
export const makeAntigravityPromptSampler = Effect.gen(function* () {
  const owner = yield* Scope.fork(yield* Effect.scope);
  const fs = yield* FileSystem.FileSystem;
  const idle = new Map<ThreadId, Conversation>();

  return Effect.fn("sampleAntigravityPrompt")(function* (input: {
    readonly threadId: ThreadId;
    readonly binaryPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly model: string;
    readonly effort: string | undefined;
    readonly request: PromptSuggestionRequest;
  }) {
    const { history, instruction } = input.request;
    return yield* Effect.acquireUseRelease(
      Effect.gen(function* () {
        const previous = idle.get(input.threadId);
        idle.delete(input.threadId);
        if (
          previous?.model === input.model &&
          previous.history.length < history.length &&
          previous.history.every((block, index) => block === history[index])
        ) {
          return previous;
        }
        if (previous) yield* Scope.close(previous.scope, Exit.void);
        const scope = yield* Scope.fork(owner);
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-prediction-" }).pipe(
          Scope.provide(scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
        );
        return { scope, cwd, model: input.model, id: undefined, history: [] } as Conversation;
      }),
      Effect.fnUntraced(function* (conversation) {
        const command = ChildProcess.make(
          input.binaryPath,
          [
            "--t3-prompt-suggestion",
            input.model,
            input.effort ?? "default",
            ...(conversation.id === undefined ? [] : [conversation.id]),
          ],
          {
            cwd: conversation.cwd,
            env: input.environment,
            stdin: {
              stream: Stream.encodeText(
                Stream.make(
                  [
                    ...(conversation.id === undefined ? [] : ["New visible runs:"]),
                    ...history.slice(conversation.history.length),
                    instruction,
                  ].join("\n"),
                ),
              ),
            },
          },
        );
        const result = yield* spawnAndCollect(input.binaryPath, command).pipe(
          Effect.scoped,
          Effect.timeout("2 minutes"),
        );
        if (result.code !== 0)
          return yield* Effect.fail({ _tag: "AntigravityPredictionFailed" } as const);
        const reply = yield* decodeReply(result.stdout);
        if (reply.usage) yield* Effect.logDebug("antigravity.prompt-suggestion-usage", reply.usage);
        conversation.id = reply.conversation_id;
        conversation.history = history;
        return decodePromptSuggestion(reply.response) ?? null;
      }),
      Effect.fnUntraced(function* (conversation, exit) {
        const replaced = Exit.isSuccess(exit) ? idle.get(input.threadId) : conversation;
        if (Exit.isSuccess(exit)) idle.set(input.threadId, conversation);
        if (replaced) yield* Scope.close(replaced.scope, Exit.void);
      }),
    );
  });
});
