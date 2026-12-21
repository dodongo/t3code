import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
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
  | {
      readonly kind: "codemode";
      readonly servers?: Readonly<
        Record<string, { readonly command: string; readonly args: readonly string[] }>
      >;
    }
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
    }
);

const isDescriptions = Schema.is(Schema.Array(Schema.String));
const isTextContent = Schema.is(
  Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
);
const isSingleImage = Schema.is(Schema.Tuple([Schema.Struct({ type: Schema.Literal("image") })]));
const encodeMcpConfig = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeArgs = Schema.encodeEffect(
  Schema.fromJsonString(Schema.fromJsonString(Schema.JsonObject)),
);
const decodeEnvelope = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("text"),
      text: Schema.fromJsonString(Schema.fromJsonString(Schema.Struct({ value: Schema.Unknown }))),
    }),
  ]),
);
const callTool = Effect.fn("ExternalMcpToolProvider.callTool")(function* (
  client: Client,
  name: string,
  args: Schema.JsonObject,
) {
  const result = yield* Effect.tryPromise({
    try: (signal) => client.callTool({ name, arguments: args }, undefined, { signal }),
    catch: (cause) => new ExternalMcpError({ stage: "call", cause }),
  });
  if (result.isError) return yield* new ExternalMcpError({ stage: "tool" });
  return result;
});
const codemodeOutputTokens = (16 * 1024 * 1024) / 4;
const codemode = Effect.fn("ExternalMcpToolProvider.codemode")(function* (
  client: Client,
  expression: string,
) {
  const result = yield* callTool(client, "codemode", {
    code: `// @options: {"max_output_tokens": ${codemodeOutputTokens}}\nreturn JSON.stringify(JSON.stringify({value: ${expression}}))`,
  });
  const [
    {
      text: { value },
    },
  ] = yield* decodeEnvelope(result.content).pipe(
    Effect.mapError((cause) => new ExternalMcpError({ stage: "output", cause })),
  );
  return value;
});

/** Opens one shared connection per trusted source. Pass each feature only its bound functions. Bindings follow validated replacements without interrupting active calls. */
export const openExternalMcpTools = Effect.fn("ExternalMcpToolProvider.open")(function* <
  C extends Contracts,
>(contracts: C, initial: Source<C>) {
  const [{ Client }, { StdioClientTransport }] = yield* Effect.tryPromise({
    try: () =>
      Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/client/stdio.js"),
      ]),
    catch: (cause) => new ExternalMcpError({ stage: "connect", cause }),
  });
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
        ? {
            command: "codemode-mcp",
            args: [
              "--foreground-limit",
              "45",
              ...(source.servers
                ? [
                    "--mcp-config",
                    encodeMcpConfig({
                      mcpServers: source.servers,
                    }),
                  ]
                : []),
            ],
          }
        : { command: source.command, args: [...(source.args ?? [])] }),
      stderr: "ignore",
      ...(gateway ? { maxBufferSize: 64 * 1024 * 1024 } : {}),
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
    const names = new Map<string, string>();
    const declarations = new Map<string, Tool | string>();
    for (const capability of Object.keys(contracts)) {
      const name = source.tools[capability];
      if (typeof name !== "string" || !name || !Object.hasOwn(source.tools, capability))
        return yield* new ExternalMcpError({ stage: "binding" });
      const declaration = tools.get(gateway ? "codemode" : name);
      if (!declaration || (gateway && !/^mcp__\w+__\w+$/.test(name)))
        return yield* new ExternalMcpError({ stage: "binding" });
      names.set(capability, name);
      if (!gateway) declarations.set(name, declaration);
    }
    if (gateway) {
      const unique = new Set(names.values());
      const requests = Array.from(unique, (name) => `describeTool("${name}")`);
      const describe = codemode(client, `await Promise.all([${requests.join(",")}])`);
      let descriptions = yield* describe;
      for (const delay of [50, 100, 200, 400, 800]) {
        if (!source.servers || !Array.isArray(descriptions) || !descriptions.includes(null)) break;
        yield* Effect.sleep(delay);
        descriptions = yield* describe;
      }
      if (!isDescriptions(descriptions)) return yield* new ExternalMcpError({ stage: "binding" });
      let index = 0;
      for (const name of unique) {
        const description = descriptions[index++];
        if (!description) return yield* new ExternalMcpError({ stage: "binding" });
        declarations.set(name, description);
      }
    }
    return { client, gateway, names, declarations };
  });
  const owner = yield* Effect.scope;
  const prepare = Effect.fn("ExternalMcpToolProvider.prepare")(function* (source: Source<C>) {
    const scope = yield* Scope.fork(owner);
    const session = yield* connect(source).pipe(
      Scope.provide(scope),
      Effect.interruptible,
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    return { ...session, scope, references: 1, calls: Semaphore.makeUnsafe(32) };
  });
  let current = yield* Effect.uninterruptible(prepare(initial));
  const replacements = yield* Semaphore.make(1);
  const release = (session: typeof current) =>
    Effect.suspend(() =>
      --session.references === 0 ? Scope.close(session.scope, Exit.void) : Effect.void,
    );
  const acquire = Effect.acquireRelease(
    Effect.sync(() => {
      current.references++;
      return current;
    }),
    release,
  );
  const bind = <K extends keyof C & string>(capability: K) => {
    const contract = Object.hasOwn(contracts, capability) ? contracts[capability] : undefined;
    const decodeInput = contract && Schema.decodeUnknownEffect(contract.input);
    const decodeOutput = contract && Schema.decodeUnknownEffect(contract.output);
    return Effect.fn("ExternalMcpToolProvider.call")(function* (
      input: C[K]["input"]["Type"],
    ): Effect.fn.Return<C[K]["output"]["Type"], ExternalMcpError, Scope.Scope> {
      const { client, gateway, names, scope, calls } = yield* acquire;
      yield* calls.takeScoped(1);
      if (scope.state._tag === "Closed") return yield* new ExternalMcpError({ stage: "closed" });
      const name = names.get(capability);
      if (!name || !decodeInput || !decodeOutput)
        return yield* new ExternalMcpError({ stage: "binding" });
      const args = yield* decodeInput(input, { onExcessProperty: "error" }).pipe(
        Effect.mapError((cause) => new ExternalMcpError({ stage: "input", cause })),
      );
      let value: unknown;
      if (gateway) {
        const encoded = yield* encodeArgs(args).pipe(
          Effect.mapError((cause) => new ExternalMcpError({ stage: "input", cause })),
        );
        const result = yield* codemode(client, `await tools["${name}"](JSON.parse(${encoded}))`);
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
        const result = yield* callTool(client, name, args);
        const content = result.content;
        if (result.structuredContent !== undefined) value = result.structuredContent;
        else if (isTextContent(content)) value = content.map((block) => block.text).join("\n");
        else value = isSingleImage(content) ? content[0] : content;
      }
      return yield* decodeOutput(value).pipe(
        Effect.mapError((cause) => new ExternalMcpError({ stage: "output", cause })),
      );
    }, Effect.scoped);
  };
  const replace = Effect.fn("ExternalMcpToolProvider.replace")(
    function* (source: Source<C>) {
      const next = yield* prepare(source);
      if (next.scope.state._tag === "Closed")
        return yield* new ExternalMcpError({ stage: "closed" });
      const previous = current;
      current = next;
      yield* release(previous);
    },
    Effect.uninterruptible,
    replacements.withPermit,
  );
  return {
    bind,
    discover: Effect.sync(() =>
      Array.from(current.names, ([capability, name]) => ({
        capability,
        name,
        declaration: current.declarations.get(name),
      })),
    ),
    replace,
  };
});
