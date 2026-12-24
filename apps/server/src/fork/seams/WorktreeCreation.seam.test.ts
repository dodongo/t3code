import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId, resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as HandoffGit from "../../peer/handoff/HandoffGit.ts";
import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { WorktreeCreationRefusal } from "../agentWorktrees/creation.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-creation-seam-",
});
const refusalLayer = (refusal: string | undefined) =>
  Layer.succeed(WorktreeCreationRefusal, Effect.succeed(refusal));

it.effect.each([
  { name: "refused", refusal: "worktrees off" },
  { name: "allowed", refusal: undefined },
])("GitVcsDriver.layer applies the worktree creation refusal ($name)", ({ refusal }) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const failure = yield* driver
      .createWorktree({
        cwd: "/nonexistent-t3-worktree-creation-seam",
        refName: "main",
        newRefName: "t3/seam",
        path: null,
      })
      .pipe(Effect.flip);
    if (refusal !== undefined) {
      const cwd = "/nonexistent-t3-worktree-creation-seam";
      expect(
        (yield* Effect.flip(driver.removeWorktree({ cwd, path: cwd, force: true }))).detail,
      ).toBe(refusal);
      expect((yield* Effect.flip(driver.pruneWorktrees({ cwd, path: cwd }))).detail).toBe(refusal);
    }
    if (refusal === undefined) expect(failure.detail).not.toBe("worktrees off");
    else
      expect(failure).toMatchObject({ operation: "GitVcsDriver.createWorktree", detail: refusal });
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provide(refusalLayer(refusal)),
        Layer.provide(layerServerConfig),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("HandoffImport refuses a bundle before reading it and deletes the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const bundlePath = path.join(attachmentsDir, `${attachmentId}.bundle`);
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(bundlePath, "bundle");
    expect(resolveAttachmentPathById({ attachmentsDir, attachmentId })).toBe(bundlePath);

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:sender",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({ code: "invalid_request", message: "worktrees off" });
    expect(owners.owns(attachmentId, "client:sender")).toBe(false);
    expect(yield* fileSystem.exists(bundlePath)).toBe(false);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
        Layer.provide(refusalLayer("worktrees off")),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-refusal-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
