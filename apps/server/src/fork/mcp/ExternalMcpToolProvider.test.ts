import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeBrowserAutomation } from "./BrowserAutomation.ts";
import { expect, it, vi } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { openExternalMcpTools } from "./ExternalMcpToolProvider.ts";

const decodeSnapshot = Schema.decodeUnknownEffect(Schema.Struct({ snapshotId: Schema.String }));
const contracts = {
  read: {
    input: Schema.Struct({ key: Schema.String }),
    output: Schema.Struct({ value: Schema.String }),
  },
};

const fixture = `
const lines = require("node:readline").createInterface({ input: process.stdin });
let calls = 0;
let discovering = true;
lines.on("line", async line => {
  const { method, params, id } = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") send({ protocolVersion: params.protocolVersion, capabilities: {tools:{}}, serverInfo:{name:"test",version:"1"} });
  if (method === "tools/list") {
    const tool = name => ({ name, inputSchema: {type:"object"} });
    send(params.cursor ? {tools:[tool("second")]} : {tools:[tool("first"),tool("hidden"),tool("codemode")], nextCursor:"2"});
  }
  if (method === "tools/call") {
    if (params.name === "codemode") {
      const code = params.arguments.code;
      const tokens = JSON.parse(code.split("@options: ")[1]?.split("\\n")[0] ?? "{}").max_output_tokens ?? 4000;
      const tools = { mcp__inline__get_browser_state: () => ({status:"ok",binding_quality:"exact",mutation_allowed:true,target_id:"one",tabs:[{tab_id:"one"}],refs:[{ref:"submit"}]}), mcp__inline__browser_click:()=>({status:"ok"}),mcp__test__echo: ({key}) => key, mcp__test__read: ({key}) => ({key, text:"x".repeat(17000), image:{type:"image", mimeType:"image/png",data:"AQID"}}) };
      const describeTool = name => discovering && name.startsWith("mcp__inline__") ? undefined : name;
      const value = await require("node:vm").runInNewContext("(async () => {"+code+"})()", {tools, describeTool});
      discovering = false;
      const text = value.includes('"type":"image"') ? "[image]" : value.slice(0, tokens * 4);
      return send({content:[{type:"text",text}]});
    }
    calls++;
    const key = params.arguments.key;
    if (key === "text") return send({content:[{type:"text",text:"one"},{type:"text",text:"two"}]});
    send({isError:key === "error", content:[], structuredContent:{value:key === "invalid" ? 1 : params.name + ":" + calls}});
  }
});`;

const source = {
  kind: "stdio",
  command: process.execPath,
  args: ["-e", fixture],
  tools: { read: "first" },
} as const;

it.effect("keeps the working binding on failure and swaps only to an advertised tool", () =>
  Effect.gen(function* () {
    const provider = yield* Effect.scoped(
      Effect.gen(function* () {
        const tools = yield* openExternalMcpTools(contracts, source);
        const read = tools.bind("read");
        expect(yield* tools.discover).toEqual([
          {
            capability: "read",
            name: "first",
            declaration: { name: "first", inputSchema: { type: "object" } },
          },
        ]);
        const extra = { key: "ok", forbidden: true };
        expect((yield* Effect.flip(read(extra))).stage).toBe("input");
        const missing = yield* Effect.flip(
          tools.replace({ ...source, tools: { read: "missing" } }),
        );
        expect(missing.stage).toBe("binding");
        expect((yield* read({ key: "ok" })).value).toBe("first:1");
        yield* tools.replace({ ...source, tools: { read: "second" } });
        expect((yield* read({ key: "ok" })).value).toBe("second:1");
        expect((yield* Effect.flip(read({ key: "error" }))).stage).toBe("tool");
        expect((yield* Effect.flip(read({ key: "invalid" }))).stage).toBe("output");
        return tools;
      }),
    );
    expect((yield* Effect.flip(provider.bind("read")({ key: "ok" }))).stage).toBe("closed");
    expect(
      (yield* Effect.flip(provider.replace({ ...source, command: "/missing-mcp" }))).stage,
    ).toBe("closed");
  }),
);

it.effect("returns the same plain text as a nested Codemode tool", () =>
  Effect.gen(function* () {
    const provider = yield* openExternalMcpTools(
      { read: { input: contracts.read.input, output: Schema.String } },
      source,
    );
    expect(yield* provider.bind("read")({ key: "text" })).toBe("one\ntwo");
  }),
);

it.effect("keeps large results and nested images intact through Codemode rendering", () =>
  Effect.gen(function* () {
    const connect = Client.prototype.connect;
    const spy = vi.spyOn(Client.prototype, "connect").mockImplementationOnce(function (
      this: Client,
      _,
      options,
    ) {
      return connect.call(
        this,
        new StdioClientTransport({ command: source.command, args: [...source.args] }),
        options,
      );
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    const provider = yield* openExternalMcpTools(
      {
        read: { input: contracts.read.input, output: Schema.Json },
        echo: { input: contracts.read.input, output: Schema.String },
      },
      { kind: "codemode", tools: { read: "mcp__test__read", echo: "mcp__test__echo" } },
    );
    const echo = provider.bind("echo");
    expect(yield* echo({ key: "hello" })).toBe("hello");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(yield* provider.bind("read")({ key: '"\\\n' })).toEqual({
      key: '"\\\n',
      text: "x".repeat(17000),
      image: { type: "image", mimeType: "image/png", data: "AQID" },
    });
  }),
);

it.live("keeps serving calls during replacement startup and shutdown", () =>
  Effect.gen(function* () {
    const provider = yield* openExternalMcpTools(contracts, source);
    const starting = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const connect = Client.prototype.connect;
    const close = Client.prototype.close;
    const opening = vi.spyOn(Client.prototype, "connect").mockImplementationOnce(async function (
      this: Client,
      transport,
      options,
    ) {
      starting.resolve();
      await ready.promise;
      return connect.call(this, transport, options);
    });
    const ending = vi.spyOn(Client.prototype, "close").mockImplementationOnce(async function (
      this: Client,
    ) {
      closing.resolve();
      await closed.promise;
      return close.call(this);
    });
    const read = provider.bind("read");
    try {
      const swap = yield* Effect.forkChild(
        provider.replace({ ...source, tools: { read: "second" } }),
      );
      yield* Effect.promise(() => starting.promise);
      expect(yield* read({ key: "ok" }).pipe(Effect.timeout("2 seconds"))).toEqual({
        value: "first:1",
      });
      ready.resolve();
      yield* Effect.promise(() => closing.promise);
      expect(yield* read({ key: "ok" }).pipe(Effect.timeout("2 seconds"))).toEqual({
        value: "second:1",
      });
      closed.resolve();
      yield* Fiber.join(swap);
    } finally {
      ready.resolve();
      closed.resolve();
      opening.mockRestore();
      ending.mockRestore();
    }
  }),
);

it.live("switches to a ready replacement while a previous call is still running", () =>
  Effect.gen(function* () {
    const provider = yield* openExternalMcpTools(contracts, source);
    const read = provider.bind("read");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const call = Client.prototype.callTool;
    const running = vi.spyOn(Client.prototype, "callTool").mockImplementationOnce(async function (
      this: Client,
      ...args
    ) {
      started.resolve();
      await release.promise;
      return call.apply(this, args);
    });
    try {
      const before = yield* Effect.forkChild(read({ key: "ok" }));
      yield* Effect.promise(() => started.promise);
      const swap = yield* Effect.forkChild(
        provider.replace({ ...source, tools: { read: "second" } }),
      );
      yield* Fiber.join(swap).pipe(Effect.timeout("2 seconds"));
      expect(yield* read({ key: "ok" })).toEqual({ value: "second:1" });
      release.resolve();
      expect(yield* Fiber.join(before)).toEqual({ value: "first:1" });
    } finally {
      release.resolve();
      running.mockRestore();
    }
  }),
);

it.live("reuses one provider per owner until configuration changes or control is revoked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = (yield* Path.Path).join(dir, "browser-provider.json");
    const connect = Client.prototype.connect;
    const spy = vi.spyOn(Client.prototype, "connect").mockImplementation(function (
      this: Client,
      _,
      options,
    ) {
      return connect.call(
        this,
        new StdioClientTransport({ command: source.command, args: [...source.args] }),
        options,
      );
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    const detach = vi.fn(async () => {});
    const automation = (yield* makeBrowserAutomation(dir))({
      url: () => "about:blank",
      title: async () => "shared",
      attach: async () => ({
        detach,
        send: async () => ({
          pid: 1,
          exe: "electron",
          started: 1,
          windows: 1,
          window: 2,
          title: "shared",
          targetId: "one",
          bounds: { x: 0, y: 0, width: 12, height: 12 },
        }),
      }),
    });
    yield* Effect.addFinalizer(() => Effect.promise(automation.revoke));
    const snap = (owner: string) => automation.execute(owner, { action: "snapshot" }, 5000);
    const first = yield* Effect.promise(() => snap("a"));
    const { snapshotId } = yield* decodeSnapshot(first);
    const click = { action: "click", snapshotId, ref: "submit" };
    expect(yield* Effect.promise(() => automation.execute("a", click, 5000))).toEqual({
      status: "ok",
    });
    yield* Effect.promise(() => snap("a"));
    expect(spy).toHaveBeenCalledTimes(1);
    yield* fs.writeFileString(
      path,
      '{"command":"other","args":[],"tools":{"state":"get_browser_state","click":"browser_click","type":"browser_type"}}',
    );
    yield* Effect.promise(() => snap("a"));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(detach).toHaveBeenCalledTimes(1);
    yield* Effect.promise(() => snap("b"));
    expect(spy).toHaveBeenCalledTimes(3);
    yield* Effect.promise(automation.revoke);
    expect(detach).toHaveBeenCalledTimes(3);
    yield* Effect.promise(async () => {
      await expect(automation.execute("a", click, 5000)).rejects.toThrow("Invalid browser action");
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
