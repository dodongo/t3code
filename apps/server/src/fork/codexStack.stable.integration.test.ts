// oxlint-disable effecttsgo/node-builtin-import -- Scripted HTTP and stdio wire peers exercise the unmodified Codex executable.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import {
  CodexSettings,
  EnvironmentId,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexClient from "effect-codex-app-server/client";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { makeReplayServerConfig } from "../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../config.ts";
import { CODEX_DRIVER_KIND, makeCodexAdapter } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";
import { makeCodexStack } from "./codexStack.ts";
import { ForkHooks } from "./ForkHooks.ts";

const namespace = "mcp__codemode";
const model = "gpt-6.3-astra";
const code = 'return "T3_STACK_" + (6 * 7);';
const receipt = "T3_STACK_42";
const callId = "call_fixture";
const decodeSettings = Schema.decodeSync(CodexSettings);
const decodeMcpConfig = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const isJsonObject = Schema.is(Schema.JsonObject);
const hostHome = NodeOS.homedir();
const binary =
  process.env.T3_TEST_CODEX_BINARY ??
  NodePath.join(hostHome, ".codex/packages/standalone/current/bin/codex");
const bridge =
  process.env.T3_TEST_CODEMODE_BINARY ?? NodePath.join(hostHome, ".agents/core/bin/codemode-mcp");

class FixtureError extends Schema.TaggedError<FixtureError>()("FixtureError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

const fixtureIO = <A>(message: string, operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: (cause) => new FixtureError({ message, cause }) });

interface WireItem {
  type: string;
  id?: string;
  name?: string;
  namespace?: string;
  call_id?: string;
  output?: unknown;
  tools?: WireItem[];
}

interface AppMessage {
  id?: number;
  method?: string;
  error?: { code: number; message: string };
  result?: { thread?: { id: string }; config?: unknown };
  params?: {
    threadId?: string;
    name?: string;
    status?: string;
    turn?: { status: string };
    item?: {
      type: string;
      server?: string;
      tool?: string;
      arguments?: unknown;
      status?: string;
      result?: { content: Array<{ type: string; text?: string }> };
      content?: Array<{ type: string; text?: string }>;
      text?: string;
    };
  };
}

it.live.skipIf(process.env.T3_TEST_CODEX_STACK !== "1")(
  "stock Codex Stack normalizes the direct turn in T3 and passes the required-child and no-omit controls",
  () =>
    Effect.gen(function* () {
      yield* fixtureIO("Codex or codemode executable is missing", async () => {
        await NodeFSP.access(binary);
        await NodeFSP.access(bridge);
      });
      const home = yield* fixtureIO("Cannot create fixture home", () =>
        NodeFSP.mkdtemp("/tmp/t3-stack-"),
      );
      const state = NodePath.join(home, "state");
      const codexHome = NodePath.join(state, "t3-codex");
      const project = NodePath.join(home, "project");
      const fixtureBinary = NodePath.join(home, ".codex/packages/standalone/current/bin/codex");
      const fixtureBridge = NodePath.join(home, ".agents/core/bin/codemode-mcp");
      const catalog = NodePath.join(codexHome, "catalog.json");
      const instructions = NodePath.join(codexHome, "instructions.md");
      const observed: AppMessage[] = [];
      const adapterObserved: AppMessage[] = [];
      let normalizedTranscript = "";
      const requests: Array<{ input: WireItem[]; tools?: WireItem[] }> = [];
      const fixtureErrors: unknown[] = [];
      const scopedCalls: Array<{ name: string; arguments?: unknown }> = [];
      const authorizationHeader = "Bearer synthetic-fixture";
      const stderr: string[] = [];
      const server = NodeHttp.createServer(async (req, res) => {
        try {
          if (req.url === "/mcp") {
            expect(req.headers.authorization).toBe(authorizationHeader);
            if (req.method === "GET") {
              res.writeHead(405).end();
              return;
            }
          }
          if (req.url === "/v1/responses" && req.headers.upgrade === "websocket") {
            expect(req.headers.authorization).toBeUndefined();
            res.writeHead(426).end();
            return;
          }
          expect(req.method, req.url).toBe("POST");
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const body = Buffer.concat(chunks).toString();
          if (req.url === "/mcp") {
            const message = JSON.parse(body) as {
              id?: number | string;
              method: string;
              params?: { protocolVersion?: string; name?: string; arguments?: unknown };
            };
            if (message.id === undefined) {
              expect(message.method).toBe("notifications/initialized");
              res.writeHead(202).end();
              return;
            }
            let result: unknown;
            switch (message.method) {
              case "initialize":
                result = {
                  protocolVersion: message.params?.protocolVersion,
                  serverInfo: { name: "t3-code-fixture", version: "1" },
                  capabilities: { tools: {} },
                };
                break;
              case "tools/list":
                result = { tools: [{ name: "t3_task_time", inputSchema: { type: "object" } }] };
                break;
              case "tools/call":
                expect(message.params).toMatchObject({ name: "t3_task_time", arguments: {} });
                scopedCalls.push({ name: "t3_task_time", arguments: message.params?.arguments });
                result = { content: [], structuredContent: { task: null } };
                break;
              default:
                throw new FixtureError({
                  message: `Unexpected scoped MCP method: ${message.method}`,
                });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
            return;
          }
          expect(req.url).toBe("/v1/responses");
          expect(req.headers.authorization).toBeUndefined();
          const payload = JSON.parse(body) as (typeof requests)[number];
          requests.push(payload);
          const output = payload.input.find((item) => item.type === "function_call_output");
          const tools = [
            ...(payload.tools ?? []),
            ...payload.input
              .filter((item) => item.type === "additional_tools")
              .flatMap((item) => item.tools ?? []),
          ];
          if (requests.length === 1) {
            expect(tools.filter((tool) => tool.name === namespace)).toMatchObject([
              { type: "namespace", tools: [{ type: "function", name: "codemode" }] },
            ]);
            expect(
              tools
                .flatMap((tool) => (tool.name === namespace ? [] : [tool, ...(tool.tools ?? [])]))
                .filter((tool) => tool.name?.includes("codemode")),
            ).toEqual([]);
            expect(output).toBeUndefined();
          } else if (requests.length === 2) {
            expect(output?.call_id).toBe(callId);
            expect(output?.output).toContainEqual({ type: "input_text", text: receipt });
          } else {
            expect(requests).toHaveLength(3);
            expect(tools.some((tool) => tool.name === namespace)).toBe(false);
            expect(output).toBeUndefined();
          }
          const item =
            output || requests.length === 3
              ? {
                  type: "message",
                  id: "msg_fixture",
                  role: "assistant",
                  status: "completed",
                  content: [
                    {
                      type: "output_text",
                      text: output ? receipt : "No direct codemode",
                      annotations: [],
                    },
                  ],
                }
              : {
                  type: "function_call",
                  id: "fc_fixture",
                  call_id: callId,
                  namespace,
                  name: "codemode",
                  status: "completed",
                  arguments: JSON.stringify({ code }),
                };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.output_item.added", output_index: 0, item },
            { type: "response.output_item.done", output_index: 0, item },
            {
              type: "response.completed",
              response: {
                id: `resp_fixture_${requests.length}`,
                status: "completed",
                output: [item],
              },
            },
          ]) {
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
          res.end();
        } catch (error) {
          fixtureErrors.push(error);
          res.writeHead(400).end("Unexpected offline fixture request");
        }
      });
      let child: ReturnType<typeof NodeChildProcess.spawn> | undefined;
      yield* Effect.gen(function* () {
        const url = yield* fixtureIO("Cannot provision the isolated stack", async () => {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          });
          const address = server.address();
          if (address === null || typeof address === "string")
            throw new Error("Missing fixture port");
          const url = `http://127.0.0.1:${address.port}`;
          for (const directory of [
            codexHome,
            project,
            NodePath.dirname(fixtureBinary),
            NodePath.dirname(fixtureBridge),
            NodePath.join(home, ".local/bin"),
            NodePath.join(home, ".local/share/mise"),
          ]) {
            await NodeFSP.mkdir(directory, { recursive: true });
          }
          await NodeFSP.copyFile(
            new URL("./testkit/codex-stack-catalog.json", import.meta.url),
            catalog,
          );
          await NodeFSP.writeFile(instructions, "Return the scripted fixture result.\n");
          await NodeFSP.symlink(NodePath.resolve(binary), fixtureBinary);
          await NodeFSP.symlink(NodePath.resolve(bridge), fixtureBridge);
          await NodeFSP.symlink(
            NodePath.join(hostHome, ".local/bin/mise"),
            NodePath.join(home, ".local/bin/mise"),
          );
          for (const directory of ["installs", "plugins"]) {
            await NodeFSP.symlink(
              NodePath.join(hostHome, ".local/share/mise", directory),
              NodePath.join(home, ".local/share/mise", directory),
            );
          }
          await NodeFSP.writeFile(
            NodePath.join(codexHome, "config.toml"),
            `
model = "${model}"
model_provider = "openai"
openai_base_url = "${url}/v1"
chatgpt_base_url = "https://chatgpt.com/backend-api/"
model_catalog_json = ${JSON.stringify(catalog)}
model_instructions_file = ${JSON.stringify(instructions)}
web_search = "disabled"
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
check_for_update_on_startup = false
[features]
shell_tool = false
unified_exec = false
apps = false
plugins = false
remote_plugin = false
code_mode = false
code_mode_only = false
multi_agent = false
multi_agent_v2 = false
view_image = false
image_generation = false
skip_host_skill_discovery = true
`,
          );
          return url;
        });
        const instanceId = ProviderInstanceId.make("codex-stack");
        const threadId = ThreadId.make("0bf43c28-05ff-474e-b104-b5652a85afba");
        const environment = {
          HOME: home,
          CODEX_HOME: codexHome,
          XDG_STATE_HOME: state,
          GIT_ALLOW_PROTOCOL: "file",
          npm_config_offline: "true",
          PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
        };
        const settings = decodeSettings({
          homePath: codexHome,
          binaryPath: fixtureBinary,
        });
        const providerSessionId = ProviderSessionId.make("codex-stack-fixture");
        const mcpSession = {
          environmentId: EnvironmentId.make("local"),
          threadId,
          providerSessionId,
          providerInstanceId: instanceId,
          endpoint: `${url}/mcp`,
          authorizationHeader,
          browserToolsAvailable: false,
        };
        const selectStack = yield* makeCodexStack;
        const stack = selectStack({ instanceId, settings, environment });
        if (stack === undefined)
          throw new FixtureError({ message: "Missing Stack fixture profile" });
        const acceptsLoopbackConfig = (value: unknown) => {
          if (!isJsonObject(value) || value.openai_base_url !== `${url}/v1`) return false;
          const { openai_base_url: _fixtureEndpoint, ...officialConfig } = value;
          return !stack.acceptsConfig(value) && stack.acceptsConfig(officialConfig);
        };
        const params = stack.params({
          threadId,
          mcpSession,
          mcpServerNames: { stackReady: true },
          modelSelection: { model },
          runtimePolicy: ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: project,
          }),
          backgroundCompaction: false,
        });
        expect(params?.config["mcp_servers.codemode"]).toBeDefined();
        const nativeId = yield* Effect.gen(function* () {
          const serverConfig = yield* makeReplayServerConfig("codex-stack");
          const hooks = yield* ForkHooks.pipe(Effect.provide(ForkHooks.noop));
          const registry = yield* McpProviderSessions.McpProviderSessions;
          yield* registry.set(mcpSession);
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const adapter = yield* makeCodexAdapter({
            instanceId,
            settings,
            environment,
            clientFactory: {
              open: ({ settings, environment }) =>
                Effect.gen(function* () {
                  const handle = yield* spawner.spawn(
                    ChildProcess.make(settings.binaryPath, ["app-server"], {
                      cwd: project,
                      env: environment,
                      extendEnv: false,
                      forceKillAfter: "1 second",
                    }),
                  );
                  const context = yield* Layer.build(
                    CodexClient.layerChildProcess(handle, {
                      logIncoming: true,
                      logger: ({ stage, payload }) =>
                        Effect.sync(() => {
                          if (
                            stage === "decoded" &&
                            typeof payload === "object" &&
                            payload !== null
                          ) {
                            const message = payload as AppMessage;
                            if (
                              message.method &&
                              [
                                "mcpServer/startupStatus/updated",
                                "item/completed",
                                "turn/completed",
                              ].includes(message.method)
                            ) {
                              adapterObserved.push(message);
                            }
                          }
                        }),
                    }),
                  );
                  return yield* CodexClient.CodexAppServerClient.pipe(Effect.provide(context));
                }).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterOpenSessionError({
                        driver: CODEX_DRIVER_KIND,
                        providerSessionId,
                        cause,
                      }),
                  ),
                ),
            },
            digest: yield* Digest.Digest,
            fileSystem: yield* FileSystem.FileSystem,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
              Effect.provide(CodexSampleUsage.layer),
              Effect.provideService(ServerConfig, serverConfig),
            ),
            serverConfig,
          }).pipe(
            Effect.provideService(ForkHooks, {
              ...hooks,
              codexStack: () => ({ ...stack, acceptsConfig: acceptsLoopbackConfig }),
            }),
          );
          const harness = yield* AdapterHarness.open(adapter, {
            threadId,
            providerSessionId,
            cwd: project,
            runtimeMode: "full-access",
            interactionMode: "default",
            modelSelection: { instanceId, model },
          });
          const thread = yield* harness.ensureThread();
          const nativeId = thread.currentProviderThread().nativeThreadRef?.nativeId;
          expect(nativeId).toBeTruthy();
          const { turn, terminal } = yield* thread.turn("Run the scripted arithmetic fixture.");
          normalizedTranscript = harness.formatEventLog();
          expect(terminal.status).toBe("completed");
          expect(harness.assistantText(turn)).toBe(receipt);
          const items = harness.turnItems(turn);
          expect(items.filter((item) => item.type === "dynamic_tool")).toMatchObject([
            {
              status: "completed",
              toolName: "codemode.codemode",
              input: { code },
              output: expect.arrayContaining([{ type: "text", text: receipt }]),
            },
          ]);
          expect(items.filter((item) => item.type === "command_execution")).toEqual([]);
          expect(
            harness
              .eventsOf("turn_item.updated")
              .filter(
                ({ turnItem }) =>
                  turnItem.type === "dynamic_tool" && turnItem.status === "completed",
              ),
          ).toHaveLength(1);
          yield* harness.assertCanonicalInvariants();
          expect(adapterObserved).toContainEqual(
            expect.objectContaining({
              method: "mcpServer/startupStatus/updated",
              params: expect.objectContaining({
                threadId: nativeId,
                name: "codemode",
                status: "ready",
              }),
            }),
          );
          const upstreamItems = adapterObserved
            .filter(({ method }) => method === "item/completed")
            .map(({ params }) => params?.item);
          expect(upstreamItems.filter((item) => item?.type === "mcpToolCall")).toMatchObject([
            { server: "codemode", tool: "codemode", arguments: { code }, status: "completed" },
          ]);
          expect(upstreamItems.filter((item) => item?.type === "commandExecution")).toEqual([]);
          expect(requests).toHaveLength(2);
          expect(scopedCalls).toEqual([{ name: "t3_task_time", arguments: {} }]);
          return nativeId;
        }).pipe(
          Effect.provide(Layer.merge(AdapterHarness.testLayer(), ServerSettings.layerTest())),
          Effect.scoped,
          Effect.timeout("20 seconds"),
        );
        yield* fixtureIO("Raw app-server control failed", async () => {
          const app = NodeChildProcess.spawn(fixtureBinary, ["app-server"], {
            cwd: project,
            env: {
              HOME: home,
              CODEX_HOME: codexHome,
              XDG_STATE_HOME: state,
              GIT_ALLOW_PROTOCOL: "file",
              npm_config_offline: "true",
              PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
            },
          });
          child = app;
          app.on("error", (error) => fixtureErrors.push(error));
          app.stdin.on("error", (error) => fixtureErrors.push(error));
          app.stderr.on("data", (data: Buffer) => stderr.push(data.toString()));
          NodeReadline.createInterface({ input: app.stdout }).on("line", (line) => {
            try {
              observed.push(JSON.parse(line) as AppMessage);
            } catch (error) {
              fixtureErrors.push(error);
            }
          });
          const waitFor = async (
            label: string,
            matches: (message: AppMessage) => boolean,
            allowError = false,
          ) => {
            let found: AppMessage | undefined;
            await expect
              .poll(
                () => {
                  if (fixtureErrors.length > 0 || app.exitCode !== null) return true;
                  found = observed.find(matches);
                  return found !== undefined;
                },
                { timeout: 12_000, message: label },
              )
              .toBe(true);
            if (fixtureErrors.length > 0) throw fixtureErrors[0];
            if (!found) throw new Error(`Codex exited before ${label}: ${app.exitCode}`);
            if (!allowError) expect(found.error, label).toBeUndefined();
            return found;
          };
          const send = (method: string, params?: object, id?: number) => {
            app.stdin.write(JSON.stringify({ method, params, id }) + "\n");
          };
          send(
            "initialize",
            {
              clientInfo: { name: "t3-stack-fixture", version: "1" },
              capabilities: { experimentalApi: true },
            },
            1,
          );
          await waitFor("initialize", (message) => message.id === 1);
          send("initialized");
          send("config/read", { cwd: project, includeLayers: false }, 2);
          const effective = (await waitFor("config/read", (message) => message.id === 2)).result;
          expect(stack.acceptsConfig(effective?.config)).toBe(false);
          expect(acceptsLoopbackConfig(effective?.config)).toBe(true);
          const readyCount = observed.filter(
            (message) =>
              message.method === "mcpServer/startupStatus/updated" &&
              message.params?.name === "codemode" &&
              message.params.status === "ready",
          ).length;
          const serverConfig = decodeMcpConfig(params?.config["mcp_servers.codemode"]);
          send(
            "thread/start",
            {
              ...params,
              ephemeral: true,
              approvalPolicy: "never",
              sandbox: "danger-full-access",
              config: {
                ...params?.config,
                "mcp_servers.codemode": {
                  ...serverConfig,
                  command: NodePath.join(home, "missing-codemode"),
                },
              },
            },
            6,
          );
          const failedStart = await waitFor(
            "required child failure",
            (message) => message.id === 6,
            true,
          );
          expect(failedStart.result).toBeUndefined();
          expect(failedStart.error?.message).toMatch(
            /required MCP servers failed to initialize: codemode/,
          );
          expect(
            observed.filter(
              (message) =>
                message.method === "mcpServer/startupStatus/updated" &&
                message.params?.name === "codemode" &&
                message.params.status === "ready",
            ),
          ).toHaveLength(readyCount);
          expect(requests).toHaveLength(2);
          const { omit_tools_from: omittedRoutes, ...noOmit } = serverConfig;
          expect(omittedRoutes).toEqual(["deferred", "code_mode"]);
          send(
            "thread/start",
            {
              ...params,
              ephemeral: true,
              approvalPolicy: "never",
              sandbox: "danger-full-access",
              config: { ...params?.config, "mcp_servers.codemode": noOmit },
            },
            7,
          );
          const controlId = (await waitFor("no-omit thread/start", (message) => message.id === 7))
            .result?.thread?.id;
          expect(controlId).toBeTruthy();
          expect(controlId).not.toBe(nativeId);
          await waitFor(
            "no-omit codemode remains ready",
            (message) =>
              message.method === "mcpServer/startupStatus/updated" &&
              message.params?.threadId === controlId &&
              message.params?.name === "codemode" &&
              message.params?.status === "ready",
          );
          send(
            "turn/start",
            {
              threadId: controlId,
              input: [
                { type: "text", text: "Show the baseline model tool catalog.", text_elements: [] },
              ],
            },
            8,
          );
          await waitFor("no-omit turn/start", (message) => message.id === 8);
          const controlTurn = await waitFor(
            "no-omit turn/completed",
            (message) =>
              message.method === "turn/completed" && message.params?.threadId === controlId,
          );
          expect(controlTurn.params?.turn?.status).toBe("completed");
          expect(requests).toHaveLength(3);
          expect(scopedCalls).toHaveLength(1);
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.fail(
            new FixtureError({
              message: `Offline Codex Stack trace:\n${JSON.stringify({ observed: observed.filter(({ id }) => id !== 2), adapterObserved, normalizedTranscript, scopedCalls, stderr, fixtureErrors: fixtureErrors.map((error) => (error instanceof Error ? error.message : error)), requests: requests.map(({ input, tools }) => ({ tools, input: input.filter(({ type }) => type === "additional_tools" || type === "function_call_output") })) }, (key, value: unknown) => (key === "description" ? undefined : value), 2)}`,
              cause,
            }),
          ),
        ),
        Effect.ensuring(
          Effect.promise(async () => {
            if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
              const app = child;
              const exited = new Promise<void>((resolve) => {
                app.once("exit", () => resolve());
              });
              app.kill("SIGKILL");
              await exited;
            }
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            for (const line of NodeChildProcess.execFileSync(
              "/bin/ps",
              ["-axww", "-o", "pid=,command="],
              {
                encoding: "utf8",
              },
            ).split("\n")) {
              const match = /^\s*(\d+)\s+.*codemode-mcp-daemon --socket (\S+)$/.exec(line);
              if (match?.[2]?.startsWith(NodePath.join(state, "codemode-mcp", "daemon-"))) {
                try {
                  process.kill(Number(match[1]), "SIGTERM");
                } catch (error) {
                  if (!(error instanceof Error && "code" in error && error.code === "ESRCH"))
                    throw error;
                }
              }
            }
            await NodeFSP.rm(home, { recursive: true, force: true, maxRetries: 5 });
          }),
        ),
      );
    }),
);
