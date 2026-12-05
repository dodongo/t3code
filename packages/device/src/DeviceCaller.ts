import type { DeviceToolUnavailableError } from "./schemas.ts";
import type { ThreadId } from "./baseSchemas.ts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class DeviceCaller extends Context.Service<
  DeviceCaller,
  {
    readonly requireDeviceAccess: Effect.Effect<ThreadId, DeviceToolUnavailableError>;
    readonly workspaceRoot: (threadId: ThreadId) => Effect.Effect<string | undefined>;
  }
>()("@t3tools/device/DeviceCaller") {}
