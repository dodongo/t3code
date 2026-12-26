import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { normalizeEvidenceReport, reviewHeader } from "./report.ts";
import {
  DEFAULT_REVIEW_APPROVE_SCORE,
  reviewTaskHead,
  evidenceProfile,
  isEvidenceModel,
} from "./hooks.ts";

const recentReviewTaskLimit = 50;
const maxSubfeatures = 32;
const recentEvidenceTaskLimit = maxSubfeatures * 4;

export const layerReadModel = ForkReadModel.layer;

export const toolkit = Toolkit.make(
  Tool.make("t3_review_approvals", {
    description:
      "Read code council approvals and recording or scope SHA-256 when all subfeatures pass for evidenceHead. Does not acknowledge results.",
    parameters: Schema.Struct({
      threadId: ThreadId,
      evidenceHead: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
    }),
    success: Schema.Struct({
      isChild: Schema.Boolean,
      approvedHeads: Schema.Array(Schema.String),
      approvedRecording: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [ForkReadModel, ServerSettingsService, Digest.Digest],
  })
    .annotate(Tool.Title, "Read review approvals")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_review_approvals: McpToolAccess.reads(({ threadId, evidenceHead }) =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const { isDelegatedChild } = yield* store.thread(threadId);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      const reviewers = (delegation.mainProfiles ?? Object.keys(delegation.profiles)).filter(
        (name) => delegation.profiles[name]?.reviewLoop !== undefined,
      );
      const profiles = reviewers.filter((name) => name !== evidenceProfile);
      const tasks = yield* store.childReviewTasks(threadId, profiles, recentReviewTaskLimit);
      const approvedHeads: string[] = [];
      for (const [head, reviews] of Map.groupBy(tasks, (task) => reviewTaskHead(task.prompt))) {
        if (head === undefined) continue;
        const votes = new Map<string, "pending" | "finished" | "approved">();
        for (const { profile, status, result } of reviews) {
          if (votes.has(profile)) continue;
          if (status === "failed" || status === "interrupted" || status === "cancelled") {
            votes.set(profile, "finished");
            continue;
          }
          const header = reviewHeader(result ?? "");
          if (status !== "completed" || header?.[3]?.toLowerCase() !== head) {
            votes.set(profile, "pending");
            continue;
          }
          const threshold =
            delegation.profiles[profile]?.reviewLoop?.approveScore ?? DEFAULT_REVIEW_APPROVE_SCORE;
          votes.set(
            profile,
            header[1] === "APPROVE" && Number(header[2]) >= threshold ? "approved" : "finished",
          );
        }
        const outcomes = new Set(votes.values());
        if (votes.size === profiles.length && !outcomes.has("pending") && outcomes.has("approved"))
          approvedHeads.push(head);
      }
      const council = { isChild: isDelegatedChild, approvedHeads };
      if (evidenceHead === undefined) return council;
      const blocked = { ...council, approvedRecording: null };
      if (isDelegatedChild || !reviewers.includes(evidenceProfile)) return blocked;
      const attempts = yield* store.childReviewTasks(
        threadId,
        [evidenceProfile],
        recentEvidenceTaskLimit,
      );
      const matching = attempts.filter(({ prompt }) => reviewTaskHead(prompt) === evidenceHead);
      const scopeLine = matching[0]?.prompt.split(/\r?\n/, 5)[4];
      if (!scopeLine?.startsWith("SCOPE: ")) return blocked;
      const scope = scopeLine.slice(7);
      const entries = scope.split(",");
      if (entries.length > maxSubfeatures) return blocked;
      const expected = new Map<string, string>();
      let previous = "";
      for (const entry of entries) {
        const match = /^([a-z][a-z0-9-]{0,31})=([a-f0-9]{64})$/.exec(entry);
        const [, id, digest] = match ?? [];
        if (match?.[0] !== entry || !id || !digest || id <= previous) return blocked;
        expected.set(id, digest);
        previous = id;
      }
      const score = Math.max(
        4,
        delegation.profiles[evidenceProfile]?.reviewLoop?.approveScore ??
          DEFAULT_REVIEW_APPROVE_SCORE,
      );
      const candidates = new Map<string, string>();
      for (const attempt of matching) {
        if (candidates.size === expected.size) break;
        const [, , recordingLine, featureLine, attemptScope] = attempt.prompt.split(/\r?\n/, 5);
        if (attemptScope !== scopeLine || !featureLine?.startsWith("SUBFEATURE: ")) return blocked;
        const id = featureLine.slice(12);
        const recording = expected.get(id);
        if (recording === undefined) return blocked;
        if (candidates.has(id)) continue;
        if (
          attempt.status !== "completed" ||
          !attempt.result ||
          recordingLine !== `RECORDING: ${recording}`
        )
          return blocked;
        const report = normalizeEvidenceReport(attempt.result);
        const header = reviewHeader(report);
        const [, , , , , , reportedFeature, reportedScope] = attempt.result.split(/\r?\n/, 8);
        if (
          header?.[1] !== "APPROVE" ||
          Number(header[2]) < score ||
          header[3]?.toLowerCase() !== evidenceHead ||
          header.input !== report ||
          !report.startsWith(`${recordingLine}\nLOGS: PASS\nCLAIMS: PASS\n`, header[0].length) ||
          reportedFeature !== featureLine ||
          reportedScope !== scopeLine
        )
          return blocked;
        candidates.set(id, attempt.id);
      }
      if (candidates.size !== expected.size) return blocked;
      const executions = yield* Effect.forEach(
        candidates.values(),
        (id) => store.reviewExecution(id),
        {
          concurrency: 4,
        },
      );
      if (
        !executions.every(
          (execution) =>
            execution?.mainFallback || isEvidenceModel(execution?.selection, execution?.preference),
        )
      )
        return blocked;
      if (entries.length === 1)
        return { ...council, approvedRecording: expected.get(previous) ?? null };
      const digest = yield* Digest.Digest;
      return {
        ...council,
        approvedRecording: yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(scope)),
      };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message }),
      ),
    ),
  ),
});
