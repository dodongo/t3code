import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@t3tools/provider-core/server/promptSuggestion";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { PI_T3_INLINE_CONTEXT_COMMAND } from "./mcpExtensionSource.ts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { PI_PROVIDER } from "./adapter.ts";
import {
  FAKE_SESSION_FILE,
  PI_INSTANCE_ID,
  type FakePi,
  makeFakePi,
  makeFakePiAdapter,
  pi,
  recordedIdleState,
  sessionMessage,
} from "./fakePi.testkit.ts";

const layerTest = AdapterHarness.testLayer();
const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const BASE_POLICY = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;

const piTest = <A, E>(
  name: string,
  body: Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect(name, () => body.pipe(Effect.scoped, Effect.provide(layerTest)));

interface OpenPiOptions {
  readonly fake?: FakePi;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly forkFake?: FakePi;
  readonly model?: string;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly setup?: (fake: FakePi) => void;
}

const openPiSession = Effect.fn("PiTest.openSession")(function* (options: OpenPiOptions = {}) {
  const fake = options.fake ?? (yield* makeFakePi());
  const adapter = yield* makeFakePiAdapter(fake, {
    ...(options.forkFake === undefined ? {} : { forkFake: options.forkFake }),
    ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection: { instanceId: PI_INSTANCE_ID, model: options.model ?? "default" },
    runtimePolicy: BASE_POLICY,
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
  });
  options.setup?.(fake);
  return { fake, harness };
});

const openPi = Effect.fn("PiTest.open")(function* (options: OpenPiOptions = {}) {
  const opened = yield* openPiSession(options);
  return { ...opened, thread: yield* opened.harness.ensureThread() };
});

const beginTurn = Effect.fn("PiTest.beginTurn")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  text = "Hello pi",
  options?: AdapterHarness.StartTurnOptions,
) {
  const turn = yield* thread.startTurn(text, options);
  yield* fake.takeRequest("prompt");
  yield* fake.emit(pi.agentStart);
  return turn;
});

describe("Pi adapter lifecycle", () => {
  piTest(
    "tells Pi where handed-off history ends before the prompt",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      const history = "Earlier conversation:\nUser: $deploy the release\n\nUser message:\n";
      const text = `${history}$review this`;
      yield* thread.startTurn(text, { inlineContextLength: history.length });
      const command = yield* fake.takeRequest("prompt");
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(
        command["message"],
        `/${PI_T3_INLINE_CONTEXT_COMMAND} ${history.length} ${text.length}`,
      );
      assert.equal(prompt["message"], text);
    }),
  );

  piTest(
    "keeps a short sentence above the command it introduces",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        pi.textDelta("Let me check."),
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "toolcall_start",
            contentIndex: 1,
            id: "call_1",
            toolName: "bash",
          },
        },
      );
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution",
      );
      assert.deepEqual(
        harness.eventsOf("turn_item.updated").map((e) => e.turnItem.type),
        ["assistant_message", "command_execution"],
      );
    }),
  );

  piTest(
    "keeps the safe exit hint on a failed turn without exposing extension output",
    Effect.gen(function* () {
      const fake = yield* makeFakePi();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const stderr = new TextEncoder().encode(
        "Error: This extension ctx is stale after session replacement.\nAPI_KEY=super-secret\n",
      );
      const spawner = ChildProcessSpawner.make((cmd) =>
        fake.spawner.spawn(cmd).pipe(
          Effect.map((child) =>
            ChildProcessSpawner.makeHandle({
              ...child,
              exitCode: Deferred.await(exited),
              stderr: Stream.fromEffect(Deferred.await(exited).pipe(Effect.as(stderr))),
            }),
          ),
        ),
      );
      const { thread } = yield* openPi({ fake, spawner });
      const turn = yield* beginTurn(thread, fake);
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
      yield* fake.closeStdout;
      const failed = yield* turn.awaitTerminal();
      assert.equal(failed.status, "failed");
      assert.include(failed.failure?.message ?? "", "Pi extension");
      assert.notInclude(failed.failure?.message ?? "", "super-secret");
    }),
  );

  piTest(
    "adopts the run's provider thread identity even when Pi starts slowly",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPiSession();
      const now = yield* DateTime.now;
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:pi:native-thread:pending:run:thread-pi-test:1"),
        driver: PI_PROVIDER,
        providerInstanceId: PI_INSTANCE_ID,
        providerSessionId: SESSION_ID,
        appThreadId: THREAD_ID,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      fake.deferNextState();
      const registering = yield* harness
        .ensureThread({ existingProviderThread: placeholder })
        .pipe(Effect.forkChild);
      yield* fake.takeRequest("get_state");
      yield* TestClock.adjust(Duration.seconds(20));
      const sessionFile = (yield* Path.Path).resolve(FAKE_SESSION_FILE);
      yield* fake.resolveDeferredState(recordedIdleState(sessionFile));
      const thread = yield* Fiber.join(registering);
      assert.equal(thread.currentProviderThread().id, placeholder.id);
      assert.equal(thread.currentProviderThread().nativeThreadRef?.nativeId, sessionFile);
      assert.isEmpty(fake.requestsOf("new_session"));
      assert.equal(
        (yield* harness.awaitEventOf("provider_thread.updated")).providerThread.id,
        placeholder.id,
      );
    }),
  );

  piTest(
    "reports context usage after each finished message while the turn is still running",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) =>
          f.queueState({
            sessionFile: FAKE_SESSION_FILE,
            model: { provider: "openai", id: "large", contextWindow: 400_000 },
          }),
      });
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        {
          type: "message_update",
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "toolUse",
            usage: { input: 1_800, cacheRead: 0, cacheWrite: 0, output: 8, totalTokens: 1_808 },
          },
        },
        pi.agentEnd(),
        pi.settled(),
      );
      const first = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage !== undefined || e.providerTurn.status === "completed",
      );
      assert.equal(first.providerTurn.status, "running");
      assert.deepInclude(first.providerTurn.tokenUsage, {
        usedTokens: 1_808,
        maxTokens: 400_000,
      });
    }),
  );

  piTest(
    "records turnTokenUsage summed over every assistant message of the turn",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const assistantEnd = (usage: Record<string, number>) => ({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          content: [],
          usage,
        },
      });
      // A tool call then the answer: two model requests in one turn.
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        assistantEnd({ input: 10, cacheRead: 0, cacheWrite: 41_825, output: 130 }),
        pi.assistantStart,
        assistantEnd({ input: 8, cacheRead: 41_825, cacheWrite: 173, output: 46 }),
        pi.agentEnd(),
        pi.settled(),
      );
      const completed = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.status === "completed",
      );
      assert.deepInclude(completed.providerTurn.turnTokenUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 83_841,
        cachedInputTokens: 41_825,
        cacheCreationTokens: 41_998,
        outputTokens: 176,
      });
    }),
  );

  piTest(
    "publishes a streamed block's running node once and each message before its turn item",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const update = (type: string, contentIndex: number, extra: Record<string, string>) => ({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, ...extra },
      });
      // The status shows that Pi's chunk was read before the clock passes the flush.
      const flushAfter = Effect.fn("PiTest.flushAfter")(function* (
        key: string,
        record: Record<string, unknown>,
      ) {
        yield* fake.emitAll(record, pi.status(key, "done", key));
        yield* harness.awaitEventOf("provider_session.updated", (e) =>
          (e.providerSession.extensionStatuses ?? []).some((s) => s.key === key),
        );
        yield* TestClock.adjust(Duration.millis(60));
      });
      yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.assistantStart);
      yield* flushAfter("a", update("thinking_delta", 0, { delta: "Let me " }));
      yield* flushAfter("b", update("thinking_delta", 0, { delta: "think" }));
      yield* fake.emit(update("thinking_end", 0, { thinking: "Let me think" }));
      yield* flushAfter("c", update("text_delta", 1, { delta: "Hel" }));
      yield* flushAfter("d", update("text_delta", 1, { delta: "lo" }));
      yield* fake.emitAll(
        update("text_end", 1, { content: "Hello" }),
        pi.assistantEnd(),
        pi.settled(),
      );
      yield* turn.awaitTerminal();

      assert.deepEqual(
        harness.events().flatMap((e) => {
          if (e.type === "message.updated") return [`message: ${e.message.text}`];
          if (e.type === "node.updated") {
            return e.node.kind === "reasoning" || e.node.kind === "assistant_message"
              ? [`${e.node.kind} node ${e.node.status}`]
              : [];
          }
          return e.type === "turn_item.updated" &&
            (e.turnItem.type === "reasoning" || e.turnItem.type === "assistant_message")
            ? [`${e.turnItem.type} item: ${e.turnItem.text}`]
            : [];
        }),
        [
          "reasoning node running",
          "reasoning item: Let me ",
          "reasoning item: Let me think",
          "reasoning node completed",
          "reasoning item: Let me think",
          "assistant_message node running",
          "message: Hel",
          "assistant_message item: Hel",
          "message: Hello",
          "assistant_message item: Hello",
          "assistant_message node completed",
          "message: Hello",
          "assistant_message item: Hello",
        ],
      );
    }),
  );

  piTest(
    "predicts the next prompt in a guarded copy of the session after a completed turn",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionFile = `${dir}/live.jsonl`;
      const live = [
        JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
        JSON.stringify(sessionMessage("u1", null, "user", 1)),
        "",
      ].join("\n");
      yield* fs.writeFileString(sessionFile, live);
      const fake = yield* makeFakePi({ initialSessionFile: sessionFile });
      const footer =
        "\n\n\x1b[38;2;136;136;136m✻ Turn took 4s (Total time 141h 29m 39s · 147 turns)\x1b[0m";
      const prediction = JSON.stringify({ suggestion: "add tests for subtract" });
      const forkFake = yield* makeFakePi({
        onPrompt: (_record, emit) =>
          Effect.forEach(
            [
              pi.assistantStart,
              pi.textDelta(prediction.slice(0, 16)),
              pi.textDelta(prediction.slice(16)),
              pi.textEnd(prediction),
              pi.assistantEnd(prediction + footer),
              pi.settled(),
            ],
            (event) => emit(event),
            { discard: true },
          ),
      });
      const { harness, thread } = yield* openPi({
        fake,
        forkFake,
        model: "openai/model-a",
        promptSuggestions: Effect.succeed(true),
      });
      const turn = yield* beginTurn(thread, fake, "Review this change.", {
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* turn.steer("Add a subtract function.");
      yield* fake.takeRequest("prompt");
      yield* fake.emitTurnEnd();
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(yield* harness.awaitEventOf("prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: PI_PROVIDER,
        threadId: THREAD_ID,
        runId: turn.runId,
        text: "add tests for subtract",
      });
      const copyArgs = forkFake.lastSpawn().args;
      // Launched like the live Pi so the request can hit its cache; the guard blocks every tool.
      assert.isFalse(copyArgs.includes("--no-tools") || copyArgs.includes("--no-extensions"));
      const extensions = copyArgs.flatMap((arg, i) =>
        copyArgs[i - 1] === "--extension" ? [arg] : [],
      );
      assert.lengthOf(extensions, 2);
      // OpenAI keys its cache on the session id, so the copy's requests carry the live one.
      assert.equal(
        forkFake.lastSpawn().env["T3_PI_CACHE_SESSION_ID"],
        "00000000-0000-4000-8000-000000000002",
      );
      assert.isTrue(extensions.some((arg) => arg.endsWith("suggestion-guard.ts")));
      assert.notEqual(copyArgs[copyArgs.indexOf("--fork") + 1], sessionFile);
      const copyRequests = forkFake.allRequests();
      assert.isTrue(
        copyRequests.some((r) => r["type"] === "set_model" && r["provider"] === "openai"),
      );
      assert.isTrue(
        copyRequests.some(
          (r) => r["type"] === "prompt" && r["message"] === PROMPT_SUGGESTION_INSTRUCTION,
        ),
      );
      assert.equal(yield* fs.readFileString(sessionFile), live);
    }),
  );
});
