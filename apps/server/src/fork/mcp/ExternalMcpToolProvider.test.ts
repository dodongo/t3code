import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { openExternalMcpTools } from "./ExternalMcpToolProvider.ts";

const contracts = {
  read: {
    input: Schema.Struct({ key: Schema.String }),
    output: Schema.Struct({ value: Schema.String }),
  },
};

const fixture = `
const lines = require("node:readline").createInterface({ input: process.stdin });
let calls = 0;
lines.on("line", line => {
  const { method, params, id } = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") send({ protocolVersion: params.protocolVersion, capabilities: {tools:{}}, serverInfo:{name:"test",version:"1"} });
  if (method === "tools/list") {
    const tool = name => ({ name, inputSchema: {type:"object"} });
    send(params.cursor ? {tools:[tool("second")]} : {tools:[tool("first"),tool("hidden")], nextCursor:"2"});
  }
  if (method === "tools/call") {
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
        expect(yield* tools.discover).toEqual([
          {
            capability: "read",
            name: "first",
            declaration: { name: "first", inputSchema: { type: "object" } },
          },
        ]);
        const extra = { key: "ok", forbidden: true };
        expect((yield* Effect.flip(tools.call("read", extra))).stage).toBe("input");
        const missing = yield* Effect.flip(
          tools.replace({ ...source, tools: { read: "missing" } }),
        );
        expect(missing.stage).toBe("binding");
        expect((yield* tools.call("read", { key: "ok" })).value).toBe("first:1");
        yield* tools.replace({ ...source, tools: { read: "second" } });
        expect((yield* tools.call("read", { key: "ok" })).value).toBe("second:1");
        expect((yield* Effect.flip(tools.call("read", { key: "error" }))).stage).toBe("tool");
        expect((yield* Effect.flip(tools.call("read", { key: "invalid" }))).stage).toBe("output");
        return tools;
      }),
    );
    expect((yield* Effect.flip(provider.call("read", { key: "ok" }))).stage).toBe("call");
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
    expect(yield* provider.call("read", { key: "text" })).toBe("one\ntwo");
  }),
);
