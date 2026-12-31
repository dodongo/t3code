import { realTest } from "../../../testkit/realTest.ts";
import { SessionControl } from "../../preview/SessionControl.ts";
import { makeBrowserAutomation } from "./BrowserAutomation.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeNet from "node:net";
import { openBrowserTabRelay } from "./BrowserTabRelay.ts";

const decodeSession = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }));
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

realTest(it.live)(
  "limits the provider to one tab and drops a click revoked during pointer routing",
  () =>
    Effect.gen(function* () {
      const targetId = "one";
      const commands: unknown[] = [];
      let active = true;
      let allowed = "https://example.org/next";
      const { socketPath } = yield* openBrowserTabRelay({
        current: () => active,
        takeNavigation: (url) => {
          if (url !== allowed) return false;
          allowed = "";
          return true;
        },
        url: () => "https://example.org/",
        title: async () => "shared",
        send: async (method, params) => {
          if (method === "T3.getHostWindow")
            return {
              pid: 1,
              exe: "electron",
              started: 1,
              windows: 1,
              window: 2,
              title: "shared",
              targetId,
              bounds: { x: 0, y: 0, width: 12, height: 12 },
            };
          commands.push([method, params]);
          if (params.type === "mouseMoved" && params.x === 2) active = false;
          return {};
        },
      });
      yield* Effect.promise(async () => {
        const socket = NodeNet.createConnection(socketPath);
        try {
          socket.write("proof\n");
          const line = await new Promise<Uint8Array>((resolve, reject) => {
            socket.once("data", resolve);
            socket.once("error", reject);
          });
          const ws = new WebSocket(String(decode(String(line)).endpoint));
          try {
            await new Promise<Event>((resolve, reject) => {
              ws.addEventListener("open", resolve, { once: true });
              ws.addEventListener("error", reject, { once: true });
            });
            let id = 0;
            const call = async (
              method: string,
              params: Schema.JsonObject = {},
              sessionId?: string,
            ) => {
              ws.send(encode({ id: ++id, method, params, sessionId }));
              const event = await new Promise<MessageEvent>((resolve) =>
                ws.addEventListener("message", resolve, { once: true }),
              );
              return decode(event.data);
            };
            expect(await call("Target.attachToTarget", { targetId: "other" })).toHaveProperty(
              "error",
            );
            const attached = await call("Target.attachToTarget", { targetId });
            const session = decodeSession(attached.result).sessionId;
            expect(await call("Target.getTargets")).toMatchObject({
              result: { targetInfos: [{ targetId }] },
            });
            expect(await call("Browser.close", {}, session)).toHaveProperty("error");
            expect(
              await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }, session),
            ).toHaveProperty("error");
            expect(await call("Input.insertText", { text: "x" }, "other")).toHaveProperty("error");
            const url = allowed;
            expect(
              await call("Page.navigate", { url: "file:///etc/passwd" }, session),
            ).toHaveProperty("error");
            expect(await call("Page.navigate", { url }, "other")).toHaveProperty("error");
            expect(await call("Page.navigate", { url, frameId: "other" }, session)).toHaveProperty(
              "result",
            );
            expect(await call("Page.navigate", { url }, session)).toHaveProperty("error");
            const press = (x: number) =>
              call("Input.dispatchMouseEvent", { type: "mousePressed", x, y: 3 }, session);
            expect(await press(1)).toHaveProperty("result");
            expect(await press(2)).toHaveProperty("error");
            expect(await call("Input.insertText", { text: "x" }, session)).toHaveProperty("error");
            expect(commands).toEqual([
              ["Page.navigate", { url }],
              ["Input.dispatchMouseEvent", { type: "mouseMoved", button: "none", x: 1, y: 3 }],
              ["Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 3 }],
              ["Input.dispatchMouseEvent", { type: "mouseMoved", button: "none", x: 2, y: 3 }],
            ]);
          } finally {
            ws.close();
          }
        } finally {
          socket.destroy();
        }
      });
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("detaches the provider's own session before handing the tab back", () =>
  Effect.gen(function* () {
    const make = yield* makeBrowserAutomation("/unused");
    const started = Promise.withResolvers<void>();
    const proof = Promise.withResolvers<void>();
    const detached = Promise.withResolvers<void>();
    const order: string[] = [];
    const provider = make({
      attach: async () => ({
        send: async () => {
          started.resolve();
          return proof.promise;
        },
        detach: async () => {
          order.push("detach");
          await detached.promise;
          order.push("detached");
        },
      }),
      title: async () => "tab",
      url: () => "about:blank",
    });
    const control = new SessionControl("agent", provider.revoke);
    yield* Effect.promise(async () => {
      const action = control.agent("agent", () =>
        provider.execute("agent", { action: "snapshot" }, 5000),
      );
      const failed = expect(action).rejects.toThrow();
      await started.promise;
      const takeover = control.take("viewer").then(() => order.push("viewer"));
      await Promise.resolve();
      expect(order).toEqual(["detach"]);
      proof.resolve();
      detached.resolve();
      await Promise.all([failed, takeover]);
      expect(order).toEqual(["detach", "detached", "viewer"]);
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
