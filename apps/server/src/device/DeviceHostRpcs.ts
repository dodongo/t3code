import {
  DeviceActionInput,
  DeviceCloseInput,
  DeviceConfigureInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceEasAccount,
  DeviceEasAccountError,
  DeviceEasAccountInput,
  DeviceError,
  DeviceHostId,
  DeviceHostSummary,
  DeviceId,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
  DeviceSimlockIdentity,
  DeviceSimlockIdentityError,
  DeviceSimlockIdentityInput,
  DeviceSummary,
  SshDeviceHostConfig,
} from "@dotfiles/device/schemas";
import { DeviceConfiguration } from "@dotfiles/device/DeviceEnvironment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceCloseTool,
  DeviceListTool,
  DeviceOpenTool,
  DeviceScreenshotTool,
} from "@dotfiles/device/tools";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { DeviceClient } from "./DeviceClient.ts";

export const DeviceHubRoute = Schema.Union([
  Schema.TaggedStruct("NotRunning", {}),
  Schema.TaggedStruct("NotFound", {}),
  Schema.TaggedStruct("Screenshot", { hostId: Schema.String, deviceId: Schema.String }),
  Schema.TaggedStruct("Upstream", {
    url: Schema.String,
    headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    protocols: Schema.optional(Schema.Array(Schema.String)),
  }),
]);
export type DeviceHubRoute = typeof DeviceHubRoute.Type;

const stateChange = { success: DeviceServiceState, error: DeviceError };
export const DeviceHostRpcs = RpcGroup.make(
  Rpc.make("testHost", {
    payload: SshDeviceHostConfig,
    success: DeviceHostSummary,
    error: DeviceError,
  }),
  Rpc.make("easAccount", {
    payload: DeviceEasAccountInput,
    success: DeviceEasAccount,
    error: DeviceEasAccountError,
  }),
  Rpc.make("simlockIdentity", {
    payload: DeviceSimlockIdentityInput,
    success: DeviceSimlockIdentity,
    error: DeviceSimlockIdentityError,
  }),
  Rpc.make("configure", { payload: DeviceConfigureInput, ...stateChange }),
  Rpc.make("list", stateChange),
  Rpc.make("updateTool", { payload: { tool: Schema.Literals(["hub", "agent"]) }, ...stateChange }),
  Rpc.make("inspect", { success: DeviceServiceState }),
  Rpc.make("retryHost", { payload: { hostId: DeviceHostId }, ...stateChange }),
  Rpc.make("open", {
    payload: { input: DeviceOpenInput, workspaceRoot: Schema.optional(Schema.String) },
    success: DeviceSession,
    error: DeviceError,
  }),
  Rpc.make("close", { payload: DeviceCloseInput, error: DeviceError }),
  Rpc.make("shutdown", { payload: DeviceShutdownInput, error: DeviceError }),
  Rpc.make("detail", { payload: DeviceDetailInput, success: DeviceDetail, error: DeviceError }),
  Rpc.make("action", { payload: DeviceActionInput, success: DeviceDetail, error: DeviceError }),
  Rpc.make("screenshot", {
    payload: { hostId: Schema.optional(DeviceHostId), deviceId: DeviceId },
    success: Schema.Struct({ device: DeviceSummary, png: Schema.Uint8ArrayFromBase64 }),
    error: DeviceError,
  }),
  Rpc.make("sessionsForThread", {
    payload: { threadId: ThreadId },
    success: Schema.Array(DeviceSession),
  }),
  Rpc.make("state", { success: DeviceServiceState, stream: true }),
  Rpc.make("hubRoute", {
    payload: { hubPath: Schema.String, search: Schema.String },
    success: DeviceHubRoute,
  }),
  Rpc.make("applySettings", {
    payload: { settings: DeviceConfiguration, initial: Schema.Boolean },
  }),
  Rpc.make("threadActivity", {
    payload: {
      threads: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          holder: Schema.NullOr(Schema.Struct({ title: Schema.String })),
        }),
      ),
    },
  }),
  Rpc.make("deviceList", {
    payload: Schema.Struct({ threadId: ThreadId, input: DeviceListTool.parametersSchema }),
    success: DeviceListTool.successSchema,
    error: DeviceListTool.failureSchema,
  }),
  Rpc.make("deviceOpen", {
    payload: Schema.Struct({
      threadId: ThreadId,
      workspaceRoot: Schema.optional(Schema.String),
      input: DeviceOpenTool.parametersSchema,
    }),
    success: DeviceOpenTool.successSchema,
    error: DeviceOpenTool.failureSchema,
  }),
  Rpc.make("deviceScreenshot", {
    payload: Schema.Struct({ threadId: ThreadId, input: DeviceScreenshotTool.parametersSchema }),
    success: DeviceScreenshotTool.successSchema,
    error: DeviceScreenshotTool.failureSchema,
  }),
  Rpc.make("deviceClose", {
    payload: Schema.Struct({ threadId: ThreadId, input: DeviceCloseTool.parametersSchema }),
    success: DeviceCloseTool.successSchema,
    error: DeviceCloseTool.failureSchema,
  }),
);

export const handlers = DeviceHostRpcs.toLayer(
  Effect.map(DeviceClient, (client) =>
    DeviceHostRpcs.of({
      testHost: client.testHost,
      easAccount: client.easAccount,
      simlockIdentity: client.simlockIdentity,
      configure: client.configure,
      list: () => client.list,
      updateTool: ({ tool }) => client.updateTool(tool),
      inspect: () => client.inspect,
      retryHost: ({ hostId }) => client.retryHost(hostId),
      open: ({ input, workspaceRoot }) => client.open(input, { workspaceRoot }),
      close: client.close,
      shutdown: client.shutdown,
      detail: client.detail,
      action: client.action,
      screenshot: client.screenshot,
      sessionsForThread: ({ threadId }) => client.sessionsForThread(threadId),
      state: () => client.stateStream,
      hubRoute: ({ hubPath, search }) => client.hubRoute(hubPath, search),
      applySettings: (input) => client.applySettings(input),
      threadActivity: ({ threads }) => client.threadActivity(threads),
      deviceList: ({ threadId, input }) => client.device_list(threadId, input),
      deviceOpen: ({ threadId, workspaceRoot, input }) =>
        client.device_open(threadId, workspaceRoot, input),
      deviceScreenshot: ({ threadId, input }) => client.device_screenshot(threadId, input),
      deviceClose: ({ threadId, input }) => client.device_close(threadId, input),
    }),
  ),
);
