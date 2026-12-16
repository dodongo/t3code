import * as Layer from "effect/Layer";
import type { toolkitRegistration } from "../../mcp/McpHttpServer.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as CuHandlers from "../../mcp/toolkits/cu/handlers.ts";
import { CuToolkit } from "../../mcp/toolkits/cu/tools.ts";
import * as CuaDriver from "../../mcp/toolkits/cu/cuaDriver.ts";
import { VoiceToolkit } from "../../mcp/toolkits/voice/tools.ts";
import * as VoiceHandlers from "../../mcp/toolkits/voice/handlers.ts";
import * as ReviewApprovals from "../reviewLoop/approvals.ts";
import { layerFill, PreviewFillToolkit } from "./previewFill.ts";
import * as ThreadPrune from "../threadPrune/toolkit.ts";
import * as TaskTime from "./taskTime.ts";
import * as ThreadProjectMove from "./threadProjectMove.ts";
import { ForkReadModel } from "../ReadModel.ts";

export const registrations = (register: typeof toolkitRegistration) => ({
  previewFill: register(PreviewFillToolkit, layerFill).pipe(
    Layer.provide(OrchestratorMcpService.layer),
  ),
  voice: register(VoiceToolkit, VoiceHandlers.layer),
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
});
