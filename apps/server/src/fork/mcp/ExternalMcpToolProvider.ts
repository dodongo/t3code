import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ScopedRef from "effect/ScopedRef";
import * as Semaphore from "effect/Semaphore";

class ExternalMcpError extends Schema.TaggedError<ExternalMcpError>()("ExternalMcpError", {
  stage: Schema.Literals([
    "closed",
    "connect",
    "discovery",
    "binding",
    "input",
    "call",
    "tool",
    "output",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `External MCP ${this.stage} failed.`;
  }
}

type Contracts = Readonly<
  Record<
    string,
    {
      readonly input: Schema.Decoder<Schema.JsonObject>;
      readonly output: Schema.Decoder<unknown>;
    }
  >
>;

type Source<C extends Contracts> = {
  readonly tools: { readonly [K in keyof C]: string };
} & (
  | { readonly kind: "codemode" }
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
    }
);

const isTextContent = Schema.is(
  Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
);
const isSingleImage = Schema.is(Schema.Tuple([Schema.Struct({ type: Schema.Literal("image") })]));
const encodeArgs = Schema.encodeEffect(
  Schema.fromJsonString(Schema.fromJsonString(Schema.JsonObject)),
);
const decodeEnvelope = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("text"),
      text: Schema.fromJsonString(Schema.Struct({ value: Schema.Json })),
    }),
  ]),
);
const codemode = Effect.fn("ExternalMcpToolProvider.codemode")(function* (
  client: Client,
  expression: string,
) {
  const result = yield* Effect.tryPromise({
    try: (signal) =>
      client.callTool(
        {
          name: "codemode",
          arguments: { code: `return JSON.stringify({value: ${expression}})` },
        },
        undefined,
        { signal },
      ),
    catch: (cause) => new ExternalMcpError({ stage: "call", cause }),
  });
  if (result.isError) return yield* new ExternalMcpError({ stage: "tool" });
  const [
    {
      text: { value },
    },
  ] = yield* decodeEnvelope(result.content).pipe(
    Effect.mapError((cause) => new ExternalMcpError({ stage: "output", cause })),
  );
  return value;
});

/** Opens a scoped, allowlisted provider from trusted server configuration. Replacement drains calls and keeps the old provider on discovery failure. */
export const openExternalMcpTools = Effect.fn("ExternalMcpToolProvider.open")(function* <
  C extends Contracts,
>(contracts: C, initial: Source<C>) {
  const connect = Effect.fn("ExternalMcpToolProvider.connect")(function* (source: Source<C>) {
    const scope = yield* Effect.scope;
    if (scope.state._tag === "Closed") return yield* new ExternalMcpError({ stage: "closed" });
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new Client({ name: "t3-external-tools", version: "1" })),
      (client) => Effect.promise(() => client.close()),
    );
    const gateway = source.kind === "codemode";
    const transport = new StdioClientTransport({
      ...(gateway
        ? { command: "codemode-mcp", args: ["--foreground-limit", "45"] }
        : { command: source.command, args: [...(source.args ?? [])] }),
      stderr: "ignore",
    });
    yield* Effect.tryPromise({
      try: (signal) => client.connect(transport, { signal }),
      catch: (cause) => new ExternalMcpError({ stage: "connect", cause }),
    });
    const tools = yield* Effect.tryPromise({
      try: async (signal) => {
        const available = new Map<string, Tool>();
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor === undefined ? {} : { cursor }, { signal });
          for (const tool of page.tools) available.set(tool.name, tool);
          cursor = page.nextCursor;
          if (cursor !== undefined) {
            if (cursors.has(cursor)) throw new Error("Repeated MCP tools cursor");
            cursors.add(cursor);
          }
        } while (cursor !== undefined);
        return available;
      },
      catch: (cause) => new ExternalMcpError({ stage: "discovery", cause }),
    });
    const bindings = new Map<
      string,
      { readonly name: string; readonly declaration: Tool | string }
    >();
    for (const capability of Object.keys(contracts)) {
      const name = source.tools[capability];
      if (typeof name !== "string" || !name || !Object.hasOwn(source.tools, capability))
        return yield* new ExternalMcpError({ stage: "binding" });
      const tool = tools.get(gateway ? "codemode" : name);
      if (!tool) return yield* new ExternalMcpError({ stage: "binding" });
      if (gateway) {
        if (!/^mcp__\w+__\w+$/.test(name)) return yield* new ExternalMcpError({ stage: "binding" });
        const declaration = yield* codemode(client, `(await describeTool("${name}")) ?? null`);
        if (typeof declaration !== "string" || !declaration)
          return yield* new ExternalMcpError({ stage: "binding" });
        bindings.set(capability, { name, declaration });
      } else {
        bindings.set(capability, { name, declaration: tool });
      }
    }
    return { client, gateway, bindings };
  }, Effect.interruptible);
  const current = yield* ScopedRef.fromAcquire(connect(initial));
  const capacity = 32;
  const calls = yield* Semaphore.make(capacity);
  const call = Effect.fn("ExternalMcpToolProvider.call")(function* <K extends keyof C & string>(
    capability: K,
    input: C[K]["input"]["Type"],
  ): Effect.fn.Return<C[K]["output"]["Type"], ExternalMcpError> {
    const { client, gateway, bindings } = yield* ScopedRef.get(current);
    const binding = bindings.get(capability);
    const contract = contracts[capability];
    if (!binding || !contract) return yield* new ExternalMcpError({ stage: "binding" });
    const { input: inputSchema, output: outputSchema } = contract;
    const args = yield* Schema.decodeUnknownEffect(inputSchema)(input, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError((cause) => new ExternalMcpError({ stage: "input", cause })));
    let value: unknown;
    if (gateway) {
      const encoded = yield* encodeArgs(args).pipe(
        Effect.mapError((cause) => new ExternalMcpError({ stage: "input", cause })),
      );
      const result = yield* codemode(
        client,
        `await tools["${binding.name}"](JSON.parse(${encoded}))`,
      );
      if (
        typeof result === "object" &&
        result !== null &&
        "isError" in result &&
        result.isError === true
      ) {
        return yield* new ExternalMcpError({ stage: "tool" });
      }
      value =
        typeof result === "object" && result !== null && "structuredContent" in result
          ? result.structuredContent
          : result;
    } else {
      const result = yield* Effect.tryPromise({
        try: (signal) =>
          client.callTool({ name: binding.name, arguments: args }, undefined, { signal }),
        catch: (cause) => new ExternalMcpError({ stage: "call", cause }),
      });
      if (result.isError) return yield* new ExternalMcpError({ stage: "tool" });
      const content = result.content;
      if (result.structuredContent !== undefined) value = result.structuredContent;
      else if (isTextContent(content)) value = content.map((block) => block.text).join("\n");
      else value = isSingleImage(content) ? content[0] : content;
    }
    return yield* Schema.decodeUnknownEffect(outputSchema)(value).pipe(
      Effect.mapError((cause) => new ExternalMcpError({ stage: "output", cause })),
    );
  }, calls.withPermit);
  return {
    call,
    discover: Effect.map(ScopedRef.get(current), ({ bindings }) =>
      Array.from(bindings, ([capability, binding]) => ({ capability, ...binding })),
    ),
    replace: (source: Source<C>) =>
      calls.withPermits(capacity)(ScopedRef.set(current, connect(source))),
  };
});
