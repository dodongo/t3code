import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "@effect/vitest";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { makeReviewLoopHooks } from "./hooks.ts";
import { handlers, layerReadModel, toolkit } from "./approvals.ts";
import { freshDatabase } from "../../../testkit/FreshDatabase.ts";

const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
const reviewLoop = { maxRounds: 3, maxLowScores: 2, lowScore: 3 };
const layer = Layer.mergeAll(
  HandlersLayer.layer(handlers),
  layerReadModel,
  ServerSettingsService.layerTest({
    delegation: {
      mainProfiles: ["worker", "reviewer", "reviewer-neon", "reviewer-security", "ft-reviewer"],
      profiles: {
        worker: profile,
        "ft-reviewer": { ...profile, reviewLoop },
        disabled: { ...profile, reviewLoop },
        "reviewer-security": { ...profile, reviewLoop },
        reviewer: { ...profile, reviewLoop },
        "reviewer-neon": { ...profile, reviewLoop },
      },
    },
  }),
).pipe(Layer.provideMerge(NodeCrypto.layerDigest), Layer.provideMerge(freshDatabase));

const time = "2026-01-01T00:00:00.000Z";
const head = "a".repeat(40);
const other = "b".repeat(40);
const approve = `VERDICT: APPROVE\nSCORE: 4/5\nHEAD: ${head}`;
const changes = `VERDICT: CHANGES\nSCORE: 2/5\nHEAD: ${head}`;
const digest = "c".repeat(64);
const recording = `RECORDING: ${digest}`;
const scope = `SUBFEATURE: video\nSCOPE: video=${digest}`;
const report = `${approve}\n${recording}\nLOGS: PASS\nCLAIMS: PASS\n${scope}\n00:04 Session established in log`;
const selection = {
  instanceId: "codex-stack",
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const run = (modelSelection = selection) =>
  JSON.stringify({ modelSelection, activeAttemptId: "ft-attempt" });
const evidencePrompt = `# Task: Verify\nHEAD: ${head}\n${recording}\n${scope}`;

const reviewFixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tools = yield* toolkit;
  const thread = (id: string, delegationProfile?: string) => {
    const payload = {
      id,
      delegationProfile,
      modelSelection: { instanceId: "pi", model: "replay" },
      projectId: "project",
      title: id,
      providerInstanceId: "pi",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      forkedFrom: delegationProfile ? { type: "node", nodeId: id } : null,
      createdBy: "system",
      creationSource: "server",
      archivedAt: null,
      deletedAt: null,
      createdAt: time,
      updatedAt: time,
      lineage: {
        parentThreadId: delegationProfile ? "main" : null,
        relationshipToParent: delegationProfile ? "subagent" : null,
        rootThreadId: "main",
      },
    };
    return sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${id}, 'project', 'review', 'pi', 'full-access', 'default', ${time}, ${time}, ${JSON.stringify(payload)})`;
  };
  yield* thread("main");
  yield* thread("other");
  let ordinal = 0;
  const task = (
    id: string,
    child: string,
    status: string,
    result: string | null,
    assigned = head,
    origin = "app_owned",
    parent = "main",
  ) => {
    const startedAt = `2026-01-01T00:00:00.${String(ordinal++).padStart(3, "0")}Z`;
    return sql`
    INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, started_at, updated_at, completion_delivery_state, payload_json)
    VALUES (${id}, ${parent}, 'root', 'pi', ${child}, ${origin}, ${status}, ${startedAt}, ${startedAt}, 'pending', ${JSON.stringify({ prompt: `# Task: Review\nHEAD: ${assigned}\nBase: ${other}`, result })})`;
  };
  const check = () =>
    tools
      .handle("t3_review_approvals", { threadId: "main", evidenceHead: head })
      .pipe(Effect.flatMap(Stream.runCollect));
  yield* thread("ft", "ft-reviewer");
  yield* task("ft", "ft", "completed", report);
  yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at=${time},payload_json=json_set(payload_json,'$.prompt',${evidencePrompt}) WHERE subagent_id='ft'`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json) VALUES ('ft-run','ft',1,'pi','completed',${time},${time},${run()})`;
  const turn = sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,payload_json) VALUES ('turn','ft','ft','node','ft-attempt',1,'completed',${JSON.stringify({ model: selection.model })})`;
  const updateEvidence = (id: string, status: string, prompt: string, result: string | null) =>
    sql`UPDATE orchestration_v2_projection_subagents SET status=${status}, completed_at=${time}, payload_json=json_set(payload_json,'$.prompt',${prompt},'$.result',${result}) WHERE subagent_id=${id}`;
  const confirmExecution = (id: string) =>
    Effect.gen(function* () {
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json) VALUES (${id},${id},1,'pi','completed',${time},${time},${run()})`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,payload_json) VALUES (${id},${id},${id},'node','ft-attempt',1,'completed',${JSON.stringify({ model: selection.model })})`;
    });
  return { sql, tools, thread, task, check, turn, updateEvidence, confirmExecution };
});

it.effect(
  "t3_review_approvals: requires every configured reviewer on the same head, without acknowledging results",
  () =>
    Effect.gen(function* () {
      const { sql, tools, thread, task, check, turn } = yield* reviewFixture;
      const call = (threadId = "main") =>
        tools.handle("t3_review_approvals", { threadId }).pipe(Effect.flatMap(Stream.runCollect));
      const blocked = [{ result: { isChild: false, approvedHeads: [] } }];
      const passed = [{ result: { isChild: false, approvedHeads: [head] } }];
      for (const [child, role] of [
        ["one", "reviewer"],
        ["two", "reviewer-neon"],
        ["three", "reviewer-security"],
        ["copy", "reviewer"],
        ["foreign", "reviewer-security"],
        ["native", "reviewer-security"],
        ["deleted", "reviewer-security"],
        ["other-head", "reviewer-security"],
        ["worker", "worker"],
        ["disabled", "disabled"],
      ] as const)
        yield* thread(child, role);
      const review = withExecutedModelNote(
        ` \r\n${approve.replaceAll("\n", "\r\n")}\r\nNotes\n\nLate finding`,
        "requested",
        "actual",
      );
      yield* task("one", "one", "completed", review);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET completed_at=${time} WHERE subagent_id='one'`;
      for (const ordinal of [1, 2]) {
        const id = `review-${ordinal}`;
        const payload = {
          id,
          threadId: "one",
          ordinal,
          providerInstanceId: "pi",
          modelSelection: { instanceId: "pi", model: "replay" },
          providerThreadId: null,
          userMessageId: `prompt-${ordinal}`,
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: time,
          startedAt: time,
          completedAt: time,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
          VALUES (${id},'one',${ordinal},'pi','completed',${time},${time},${JSON.stringify(payload)})`;
      }
      const store = yield* ForkReadModel;
      const reviewer = ThreadId.make("one");
      const runs = yield* store.completedReviewRuns(reviewer, 3);
      expect(yield* store.finalReplies(reviewer, runs)).toEqual([review]);
      const hooks = yield* makeReviewLoopHooks;
      expect(
        yield* hooks.threadSendNotice({
          targetThreadId: reviewer,
          profile: "reviewer",
          parentThreadId: ThreadId.make("main"),
        }),
      ).toContain("already approved");
      yield* task("two", "two", "completed", changes);
      yield* task("copy", "copy", "completed", approve);
      yield* task("foreign", "foreign", "completed", approve, head, "app_owned", "other");
      yield* task("native", "native", "completed", approve, head, "provider_native");
      yield* task("deleted", "deleted", "completed", approve);
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = 'deleted'`;
      yield* task("other-head", "other-head", "failed", null, other);
      yield* task("worker", "worker", "completed", approve);
      yield* task("disabled", "disabled", "running", null);
      expect(yield* call()).toMatchObject(blocked);
      yield* task("question", "three", "completed", approve);
      yield* task("three", "three", "running", null);
      expect(yield* call()).toMatchObject(blocked);
      const finish = (status: string, result: string | null) =>
        sql`UPDATE orchestration_v2_projection_subagents SET status=${status},payload_json=json_set(payload_json,'$.result',${result}) WHERE subagent_id='three'`;
      for (const status of ["pending", "running", "waiting", "idle"]) {
        yield* finish(status, approve);
        expect(yield* call()).toMatchObject(blocked);
      }
      for (const invalid of [
        null,
        "",
        `Quoted:\n${approve}`,
        withExecutedModelNote(`Quoted:\n${approve}`, "requested", "actual"),
        approve.replace(head, other),
        approve.replace(head, head.slice(1)),
        approve.replace(head, head + "a"),
        approve.replace("4/5", "9/10"),
        approve.replace("4/5", "6/5"),
        approve.replace("4/5", "4.5/5"),
        approve.replace(": APPROVE", ":  APPROVE"),
        approve + " ",
      ]) {
        yield* finish("completed", invalid);
        expect(yield* call()).toMatchObject(blocked);
      }
      for (const status of ["failed", "interrupted", "cancelled"]) {
        yield* finish(status, null);
        expect(yield* call()).toMatchObject(passed);
      }
      yield* finish("completed", withExecutedModelNote(changes, "requested", "actual"));
      expect(yield* call()).toMatchObject(passed);
      yield* finish("completed", changes.replace(head, head.toUpperCase()));
      yield* task("followup", "three", "running", null);
      const noProof = [{ result: { approvedHeads: [head], approvedRecording: null } }];
      expect(yield* check()).toMatchObject(noProof);
      yield* turn;
      expect(yield* check()).toMatchObject([
        { result: { approvedHeads: [head], approvedRecording: digest } },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.prompt',${evidencePrompt.replaceAll("\n", "\r\n")},'$.result',${report}) WHERE subagent_id='ft'`;
      expect(yield* check()).toMatchObject([
        { result: { approvedHeads: [head], approvedRecording: digest } },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.prompt',${evidencePrompt}) WHERE subagent_id='ft'`;
      for (const lineBreak of ["  \n", "  \r\n"]) {
        const markdown = report.split("\n", 6).join(lineBreak) + lineBreak + scope;
        yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.result',${markdown}) WHERE subagent_id='ft'`;
        expect(yield* check()).toMatchObject([
          { result: { approvedHeads: [head], approvedRecording: digest } },
        ]);
      }
      for (const invalid of [
        report.replace("LOGS: PASS", "LOGS: FAIL"),
        report.replace("CLAIMS: PASS", "CLAIMS: FAIL"),
        report.replace("LOGS: PASS\nCLAIMS: PASS", "VIEWED: PASS\nAGENT-DEVICE: PASS"),
        report.replace("LOGS: PASS\nCLAIMS: PASS", "VIEWED: PASS\nCOMMANDS: PASS"),
        report.replace("LOGS: PASS", "LOGS: PASS  FAIL"),
        report.replace("CLAIMS: PASS", "CLAIMS: PASS  FAIL"),
        withExecutedModelNote(report, selection.model, "other"),
        report.replace(digest, "d".repeat(64)),
        report.replace("SUBFEATURE: video", "SUBFEATURE: audio"),
        report.replace("SUBFEATURE: video", "SUBFEATURE: video  "),
        report.replace("SCOPE: video=", "SCOPE: audio="),
        report.replace(scope, ""),
        report.replace(head, other),
        report.replace("LOGS: PASS", ""),
        report.replace("CLAIMS: PASS", ""),
        report.replace("4/5", "3/5"),
        report.replace("APPROVE", "CHANGES"),
      ]) {
        yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.result',${invalid}) WHERE subagent_id='ft'`;
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.result',${report}) WHERE subagent_id='ft'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=${run({ ...selection, options: [{ id: "reasoningEffort", value: "max" }] })} WHERE run_id='ft-run'`;
      expect(yield* check()).toMatchObject(noProof);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=${run()} WHERE run_id='ft-run'`;
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json, '$.prompt', ${evidencePrompt.replace(`\n${scope}`, "")}, '$.result', ${report.replace(`\n${scope}`, "")}) WHERE subagent_id='ft'`;
      expect(yield* check()).toMatchObject(noProof);
      for (const invalidScope of [
        "",
        "SCOPE: ",
        `SCOPE: z=${digest},video=${digest}`,
        `SCOPE: video=${digest},z=${digest}`,
        `SCOPE: video=${digest},video=${digest}`,
        `SCOPE: video=${digest}, z=${digest}`,
        `SCOPE: video=${digest},Z=${digest}`,
        `SCOPE: video=${digest},z=${digest.toUpperCase()}`,
        `SCOPE: video=${digest},z${"a".repeat(32)}=${digest}`,
        `SCOPE: video=${digest}${Array.from({ length: 32 }, (_, n) => `,z${n.toString().padStart(2, "0")}=${digest}`).join("")}`,
      ]) {
        const prompt = evidencePrompt.replace(`SCOPE: video=${digest}`, invalidScope);
        yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.prompt',${prompt},'$.result',${report.replace(`SCOPE: video=${digest}`, invalidScope)}) WHERE subagent_id='ft'`;
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json=json_set(payload_json,'$.prompt',${evidencePrompt},'$.result',${report}) WHERE subagent_id='ft'`;
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"other"}' WHERE provider_turn_id='turn'`;
      expect(yield* check()).toMatchObject(noProof);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json=${JSON.stringify({ model: selection.model })}, status='failed' WHERE provider_turn_id='turn'`;
      expect(yield* check()).toMatchObject(noProof);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET status='completed' WHERE provider_turn_id='turn'`;
      const bedrock = {
        instanceId: "pi",
        model: "amazon-bedrock/us.openai.gpt-6.1-terra",
        options: [{ id: "thinking", value: "high" }],
      };
      const fallback = (modelSelection: typeof selection, preference: number) =>
        sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(${run(modelSelection)}, '$.profileLaunch.preference', ${preference}) WHERE run_id='ft-run'`;
      yield* fallback(
        { ...selection, options: [...selection.options, { id: "reasoningEffort", value: "low" }] },
        0,
      );
      expect(yield* check()).toMatchObject(noProof);
      yield* fallback(selection, 1);
      expect(yield* check()).toMatchObject(noProof);
      yield* fallback(selection, 0);
      expect(yield* check()).toMatchObject([
        { result: { approvedHeads: [head], approvedRecording: digest } },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json=${JSON.stringify({ model: bedrock.model })} WHERE provider_turn_id='turn'`;
      yield* fallback(bedrock, 0);
      expect(yield* check()).toMatchObject(noProof);
      for (const invalid of [
        { ...bedrock, instanceId: "codex-stack" },
        { ...bedrock, options: [{ id: "thinking", value: "max" }] },
        { ...bedrock, options: [...bedrock.options, { id: "thinking", value: "low" }] },
      ]) {
        yield* fallback(invalid, 1);
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* fallback(bedrock, 1);
      expect(yield* check()).toMatchObject([
        { result: { approvedHeads: [head], approvedRecording: digest } },
      ]);
      const opus = {
        instanceId: "claudeAgent",
        model: "claude-opus-5-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json=${JSON.stringify({ model: opus.model })} WHERE provider_turn_id='turn'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=${run(opus)} WHERE run_id='ft-run'`;
      expect(yield* check()).toMatchObject(noProof);
      for (const invalid of [
        { ...opus, instanceId: "pi" },
        { ...opus, options: [{ id: "effort", value: "low" }] },
        { ...opus, options: [...opus.options, { id: "effort", value: "low" }] },
        { ...opus, options: [{ id: "thinking", value: "high" }] },
      ]) {
        yield* fallback(invalid, 2);
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* fallback(opus, 0);
      expect(yield* check()).toMatchObject(noProof);
      for (const preference of [1, 2]) {
        yield* fallback(opus, preference);
        expect(yield* check()).toMatchObject([
          { result: { approvedHeads: [head], approvedRecording: digest } },
        ]);
      }
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"other"}' WHERE provider_turn_id='turn'`;
      expect(yield* check()).toMatchObject(noProof);
      const main = { ...selection, model: "gpt-6.3-astra" };
      yield* fallback(main, 3);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json=${JSON.stringify({ model: main.model })} WHERE provider_turn_id='turn'`;
      expect(yield* check()).toMatchObject(noProof);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json, '$.profileLaunch.mainFallback', json('true'), '$.profileLaunch.preference', 0) WHERE run_id='ft-run'`;
      expect(yield* check()).toMatchObject(noProof);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json, '$.profileLaunch.preference', 3) WHERE run_id='ft-run'`;
      expect(yield* check()).toMatchObject([
        { result: { approvedHeads: [head], approvedRecording: digest } },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"other"}' WHERE provider_turn_id='turn'`;
      expect(yield* check()).toMatchObject(noProof);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      const delivery = sql`SELECT subagent_id, completion_delivery_state, payload_json FROM orchestration_v2_projection_subagents ORDER BY subagent_id`;
      const before = yield* delivery;
      expect(yield* call()).toMatchObject(passed);
      expect(yield* call("other")).toMatchObject(blocked);
      expect(yield* call("one")).toMatchObject([{ result: { isChild: true, approvedHeads: [] } }]);
      expect(yield* call("missing")).toMatchObject([{ isFailure: true }]);
      expect(yield* delivery).toEqual(before);
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            reviewer: { ...profile, reviewLoop: { ...reviewLoop, approveScore: 5 } },
          },
        },
      });
      expect(yield* call()).toMatchObject(blocked);
      yield* finish("failed", approve.replace("4/5", "5/5"));
      expect(yield* call()).toMatchObject(blocked);
      yield* thread("retry", "reviewer");
      yield* task("retry", "retry", "running", null);
      yield* settings.updateSettings({ delegation });
      expect(yield* call()).toMatchObject(blocked);
      yield* sql`UPDATE orchestration_v2_projection_subagents SET status='completed', payload_json=json_set(payload_json,'$.result',${approve}) WHERE subagent_id='retry'`;
      expect(yield* call()).toMatchObject(passed);
      for (let i = 0; i < 50; i++) {
        const id = `new-${i}`;
        yield* thread(id, "reviewer");
        yield* task(id, id, "completed", approve, other);
      }
      expect(yield* call()).toMatchObject(blocked);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "t3_review_approvals: requires the latest Terra High pass for each scoped subfeature",
  () =>
    Effect.gen(function* () {
      const { thread, task, check, turn, updateEvidence, confirmExecution } = yield* reviewFixture;
      yield* turn;
      const noProof = [{ result: { approvedHeads: [], approvedRecording: null } }];
      const scopeValue = `audio=${digest},video=${digest}`;
      const multiPrompt = evidencePrompt.replace(`SCOPE: video=${digest}`, `SCOPE: ${scopeValue}`);
      const multiReport = report.replace(`SCOPE: video=${digest}`, `SCOPE: ${scopeValue}`);
      const audioPrompt = multiPrompt.replace("SUBFEATURE: video", "SUBFEATURE: audio");
      const audioReport = multiReport.replace("SUBFEATURE: video", "SUBFEATURE: audio");
      const aggregate = "c14855ebc08437b5d898901be61c53d12c0b0e92dc29e42cfcdcb8e8d0f4977c";
      const approved = [{ result: { approvedHeads: [], approvedRecording: aggregate } }];
      yield* thread("ft-audio", "ft-reviewer");
      yield* task("ft-audio", "ft-audio", "completed", audioReport);
      yield* updateEvidence("ft-audio", "completed", audioPrompt, audioReport);
      expect(yield* check()).toMatchObject(noProof);
      yield* updateEvidence("ft", "completed", multiPrompt, multiReport);
      expect(yield* check()).toMatchObject(noProof);
      yield* confirmExecution("ft-audio");
      const lookups = vi.spyOn(yield* ForkReadModel, "reviewExecution");
      yield* updateEvidence("ft", "running", multiPrompt, null);
      expect(yield* check()).toMatchObject(noProof);
      expect(lookups).not.toHaveBeenCalled();
      yield* updateEvidence("ft", "completed", multiPrompt, multiReport);
      expect(yield* check()).toMatchObject(approved);
      expect(lookups).toHaveBeenCalledTimes(2);
      lookups.mockRestore();
      const different = "d".repeat(64);
      const distinct = scopeValue.replace(digest, different);
      const audio = (text: string) =>
        text.replace(scopeValue, distinct).replace(recording, "RECORDING: " + different);
      yield* updateEvidence("ft-audio", "completed", audio(audioPrompt), audio(audioReport));
      expect(yield* check()).toMatchObject(noProof);
      yield* updateEvidence(
        "ft",
        "completed",
        multiPrompt.replace(scopeValue, distinct),
        multiReport.replace(scopeValue, distinct),
      );
      expect(yield* check()).toMatchObject([
        {
          result: {
            approvedRecording: "d07438d3fb3eab4be60179c37e3ed7c96df9946c944aed0e03ca232947219db2",
          },
        },
      ]);
      yield* updateEvidence("ft-audio", "completed", audioPrompt, audioReport);
      yield* updateEvidence(
        "ft",
        "completed",
        multiPrompt.replace(recording, `RECORDING: ${"d".repeat(64)}`),
        multiReport,
      );
      expect(yield* check()).toMatchObject(noProof);
      yield* updateEvidence("ft", "completed", multiPrompt, multiReport);
      yield* updateEvidence(
        "ft-audio",
        "completed",
        audioPrompt.replace(scopeValue, `audio=${digest}`),
        audioReport,
      );
      expect(yield* check()).toMatchObject(noProof);
      yield* updateEvidence("ft-audio", "completed", audioPrompt, audioReport);
      expect(yield* check()).toMatchObject(approved);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      for (const approveScore of [5, 3]) {
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              "ft-reviewer": { ...profile, reviewLoop: { ...reviewLoop, approveScore } },
            },
          },
        });
        if (approveScore === 3) {
          expect(yield* check()).toMatchObject(approved);
          yield* updateEvidence(
            "ft-audio",
            "completed",
            audioPrompt,
            audioReport.replace("4/5", "3/5"),
          );
        }
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* settings.updateSettings({ delegation });
      yield* updateEvidence("ft-audio", "completed", audioPrompt, audioReport);
      yield* thread("ft-retry", "ft-reviewer");
      yield* task("ft-retry", "ft-retry", "running", null);
      expect(yield* check()).toMatchObject(noProof);
      for (const status of [
        "pending",
        "running",
        "failed",
        "interrupted",
        "cancelled",
        "completed",
      ]) {
        yield* updateEvidence(
          "ft-retry",
          status,
          audioPrompt,
          audioReport.replace("APPROVE", "CHANGES"),
        );
        expect(yield* check()).toMatchObject(noProof);
      }
      yield* updateEvidence("ft-retry", "completed", audioPrompt, audioReport);
      yield* confirmExecution("ft-retry");
      expect(yield* check()).toMatchObject(approved);
      yield* updateEvidence("ft-retry", "running", audioPrompt.replace(head, other), null);
      expect(yield* check()).toMatchObject(approved);
    }).pipe(Effect.provide(layer)),
);

it.effect("t3_review_approvals: keeps the entire 32-feature scope across 19 retries", () =>
  Effect.gen(function* () {
    const { thread, task, check, updateEvidence, confirmExecution } = yield* reviewFixture;
    const ids = Array.from({ length: 32 }, (_, n) => `feature${String(n).padStart(2, "0")}`);
    const full = ids.map((id) => `${id}=${digest}`).join(",");
    for (const id of ids) {
      const assignment = `SUBFEATURE: ${id}\nSCOPE: ${full}`;
      const prompt = evidencePrompt.replace(scope, assignment);
      const verdict = report.replace(scope, assignment);
      if (id >= "feature13") {
        const failed = `${id}-failed`;
        yield* thread(failed, "ft-reviewer");
        yield* task(failed, failed, "failed", null);
        yield* updateEvidence(failed, "failed", prompt, null);
      }
      yield* thread(id, "ft-reviewer");
      yield* task(id, id, "completed", verdict);
      yield* updateEvidence(id, "completed", prompt, verdict);
      yield* confirmExecution(id);
    }
    expect(yield* check()).toMatchObject([
      {
        result: {
          approvedRecording: "3a8d80c7bf75e60eb26bbf134d66d69b51484d683139846938af7b84cd3f576b",
        },
      },
    ]);
  }).pipe(Effect.provide(layer)),
);
