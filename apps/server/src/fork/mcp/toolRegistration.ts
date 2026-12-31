import * as Layer from "effect/Layer";
import type { toolkitRegistration } from "../../mcp/McpHttpServer.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as CuHandlers from "../../mcp/toolkits/cu/handlers.ts";
import { CuToolkit } from "../../mcp/toolkits/cu/tools.ts";
import * as CuaDriver from "../../mcp/toolkits/cu/cuaDriver.ts";
import * as ReviewApprovals from "../reviewLoop/approvals.ts";
import * as PreviewBrowser from "./previewBrowserTool.ts";
import { layerFill, PreviewFillToolkit } from "./previewFill.ts";
import * as ThreadPrune from "../threadPrune/toolkit.ts";
import * as PushedBranches from "../pushedBranches.ts";
import * as RecordPushedBranch from "./recordPushedBranch.ts";
import * as TaskTime from "./taskTime.ts";
import * as ThreadProjectMove from "./threadProjectMove.ts";
import { ForkReadModel } from "../ReadModel.ts";

import * as WorkflowVisualization from "./workflowVisualization.ts";

export const registrations = (register: typeof toolkitRegistration) => ({
  workflowVisualization: register(WorkflowVisualization.toolkit, WorkflowVisualization.handlers),
  previewBrowser: register(PreviewBrowser.toolkit, PreviewBrowser.handlers),
  previewFill: register(PreviewFillToolkit, layerFill).pipe(
    Layer.provide(OrchestratorMcpService.layer),
  ),
  cu: register(CuToolkit, CuHandlers.layer).pipe(
    Layer.provide(OrchestratorMcpService.layer),
    Layer.provide(CuaDriver.layerLive),
  ),
  reviewApprovals: register(ReviewApprovals.toolkit, ReviewApprovals.handlers).pipe(
    Layer.provide(ReviewApprovals.layerReadModel),
  ),
  threadPrune: register(ThreadPrune.toolkit, ThreadPrune.handlers),
  taskTime: register(TaskTime.toolkit, TaskTime.handlers).pipe(Layer.provide(ForkReadModel.layer)),
  threadProjectMove: register(ThreadProjectMove.toolkit, ThreadProjectMove.handlers),
  recordPushedBranch: register(RecordPushedBranch.toolkit, RecordPushedBranch.handlers).pipe(
    Layer.provide(PushedBranches.layer),
  ),
});
