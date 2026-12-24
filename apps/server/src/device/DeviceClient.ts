import { DeviceCaller } from "@dotfiles/device/DeviceCaller";
import * as DeviceService from "@dotfiles/device/DeviceService";
import { handlers } from "@dotfiles/device/handlers";
import type { DeviceConfigureInput } from "@dotfiles/device/schemas";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { makeRemote } from "./DeviceClientRemote.ts";
import type { DeviceSettingsPush } from "@dotfiles/device/DeviceServer";

type Service = DeviceService.DeviceService["Service"];
type Handlers = Effect.Success<typeof handlers>;
type Tool<K extends keyof Handlers> = (
  threadId: ThreadId,
  input: Parameters<Handlers[K]>[0],
) => Effect.Effect<Effect.Success<ReturnType<Handlers[K]>>, Effect.Error<ReturnType<Handlers[K]>>>;

/** A thread's device claim holder, or null once it is idle and its claims may be released. */
export interface ThreadActivity {
  readonly threadId: ThreadId;
  readonly holder: { readonly title: string } | null;
}

type HubRoute =
  | { readonly _tag: "NotRunning" }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Screenshot"; readonly hostId: string; readonly deviceId: string }
  | {
      readonly _tag: "Upstream";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      readonly protocols?: ReadonlyArray<string> | undefined;
    };

export class DeviceClient extends Context.Service<
  DeviceClient,
  Pick<
    Service,
    | "testHost"
    | "easAccount"
    | "simlockIdentity"
    | "list"
    | "updateTool"
    | "inspect"
    | "retryHost"
    | "open"
    | "close"
    | "shutdown"
    | "detail"
    | "action"
    | "screenshot"
    | "sessionsForThread"
  > & {
    readonly configure: (input: DeviceConfigureInput) => ReturnType<Service["configure"]>;
    readonly stateStream: ReturnType<typeof DeviceService.stateStream>;
    readonly hubRoute: (hubPath: string, search: string) => Effect.Effect<HubRoute>;
    readonly applySettings: (push: DeviceSettingsPush) => Effect.Effect<void>;
    /** Records which threads may still drive their devices, so device_open can release idle claims. */
    readonly threadActivity: (threads: ReadonlyArray<ThreadActivity>) => Effect.Effect<void>;
    readonly device_list: Tool<"device_list">;
    readonly device_open: (
      threadId: ThreadId,
      workspaceRoot: string | undefined,
      input: Parameters<Handlers["device_open"]>[0],
    ) => ReturnType<Tool<"device_open">>;
    readonly device_screenshot: Tool<"device_screenshot">;
    readonly device_close: Tool<"device_close">;
  }
>()("t3/device/DeviceClient") {}

export const layerRemote = Layer.effect(DeviceClient, makeRemote);

export const layerLocal = Layer.effect(
  DeviceClient,
  Effect.gen(function* () {
    const devices = yield* DeviceService.DeviceService;
    const tools = yield* handlers;
    const holders = new Map<ThreadId, { readonly title: string } | null>();
    const holderLocks = new Map<ThreadId, Semaphore.Semaphore>();
    const holderLock = (threadId: ThreadId) => {
      const existing = holderLocks.get(threadId);
      if (existing) return existing;
      const created = Semaphore.makeUnsafe(1);
      holderLocks.set(threadId, created);
      return created;
    };
    const withCaller = <A, E>(
      effect: Effect.Effect<A, E, DeviceCaller>,
      threadId: ThreadId,
      workspaceRoot?: string,
    ) =>
      Effect.provideService(effect, DeviceCaller, {
        requireDeviceAccess: Effect.succeed(threadId),
        workspaceRoot: () => Effect.succeed(workspaceRoot),
        claimHolder: (holderId) =>
          holders.has(holderId)
            ? Effect.succeed(holders.get(holderId) ?? null)
            : Effect.fail("unknown thread" as const),
        withClaimHolderLock: (holderId, held) => holderLock(holderId).withPermit(held),
      });
    return {
      testHost: devices.testHost,
      easAccount: devices.easAccount,
      simlockIdentity: devices.simlockIdentity,
      configure: (input) => devices.configure(input),
      list: devices.list,
      updateTool: devices.updateTool,
      inspect: devices.inspect,
      retryHost: devices.retryHost,
      open: devices.open,
      close: devices.close,
      shutdown: devices.shutdown,
      detail: devices.detail,
      action: devices.action,
      screenshot: devices.screenshot,
      sessionsForThread: devices.sessionsForThread,
      stateStream: DeviceService.stateStream(devices),
      applySettings: () => Effect.void,
      threadActivity: (threads) =>
        Effect.forEach(
          threads,
          ({ threadId, holder }) =>
            holderLock(threadId).withPermit(Effect.sync(() => holders.set(threadId, holder))),
          { discard: true },
        ),
      device_list: (threadId, input) => withCaller(tools.device_list(input), threadId),
      device_open: (threadId, root, input) => withCaller(tools.device_open(input), threadId, root),
      device_screenshot: (threadId, input) => withCaller(tools.device_screenshot(input), threadId),
      device_close: (threadId, input) => withCaller(tools.device_close(input), threadId),
      hubRoute: Effect.fn("DeviceClient.hubRoute")(function* (hubPath, query) {
        const upstreamSearch = new URLSearchParams(query);
        const ready = yield* devices.currentReadiness(upstreamSearch.get("hostId") ?? undefined);
        if (!ready) return { _tag: "NotRunning" };
        upstreamSearch.delete("wsTicket");
        upstreamSearch.delete("hostId");
        const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
        const screenshotDevice = upstreamSearch.get("device");
        if (
          screenshotDevice &&
          ["/vendor/serve-sim/api/screenshot", "/vendor/serve-emu/api/screenshot"].includes(hubPath)
        ) {
          return { _tag: "Screenshot", hostId: ready.hostId, deviceId: screenshotDevice };
        }
        const routed = ready.upstream ? yield* ready.upstream(hubPath, upstreamSearch) : undefined;
        if (routed === null) return { _tag: "NotFound" };
        return {
          _tag: "Upstream",
          url: routed?.url ?? `${ready.hub.origin}${hubPath}${search}`,
          headers:
            routed?.headers ??
            (ready.hub.token === undefined
              ? undefined
              : { authorization: `Bearer ${ready.hub.token}` }),
          protocols: routed?.protocols,
        };
      }),
    } satisfies DeviceClient["Service"];
  }),
);
