import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { CodexSettings, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { makeCodexStack } from "./codexStack.ts";

const namespace = "mcp__codemode";
const model = "gpt-6.3-astra";
const code = 'return "T3_STACK_" + (6 * 7);';
const receipt = "T3_STACK_42";
const callId = "call_fixture";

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
  result?: { thread?: { id: string }; data?: Array<{ name: string; tools: object }> };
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

it.skipIf(process.env.T3_TEST_CODEX_STACK !== "1")(
  "stock Codex Stack dispatches directly, rejects a missing required bridge, and hides the direct route without omit",
  async () => {
    const binary =
      process.env.T3_TEST_CODEX_BINARY ??
      join(homedir(), ".codex/packages/standalone/current/bin/codex");
    const bridge =
      process.env.T3_TEST_CODEMODE_BINARY ?? join(homedir(), ".agents/core/bin/codemode-mcp");
    await Promise.all([access(binary), access(bridge)]);
    const home = await mkdtemp("/tmp/t3-stack-");
    const state = join(home, "state");
    const codexHome = join(state, "t3-codex");
    const project = join(home, "project");
    const fixtureBinary = join(home, ".codex/packages/standalone/current/bin/codex");
    const fixtureBridge = join(home, ".agents/core/bin/codemode-mcp");
    const catalog = join(codexHome, "catalog.json");
    const instructions = join(codexHome, "instructions.md");
    const observed: AppMessage[] = [];
    const requests: Array<{ input: WireItem[]; tools?: WireItem[] }> = [];
    const fixtureErrors: unknown[] = [];
    const stderr: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/mcp") {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      try {
        expect(req.method).toBe("POST");
        expect(req.url).toBe("/v1/responses");
        expect(req.headers.authorization).toBeUndefined();
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const payload = JSON.parse(Buffer.concat(chunks).toString()) as (typeof requests)[number];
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
    let child: ReturnType<typeof spawn> | undefined;
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Missing fixture port");
      const url = `http://127.0.0.1:${address.port}`;
      await Promise.all(
        [
          codexHome,
          project,
          dirname(fixtureBinary),
          dirname(fixtureBridge),
          join(home, ".local/bin"),
          join(home, ".local/share/mise"),
        ].map((dir) => mkdir(dir, { recursive: true })),
      );
      await Promise.all([
        copyFile(new URL("./testkit/codex-stack-catalog.json", import.meta.url), catalog),
        writeFile(instructions, "Return the scripted fixture result.\n"),
        symlink(resolve(binary), fixtureBinary),
        symlink(resolve(bridge), fixtureBridge),
        symlink(join(homedir(), ".local/bin/mise"), join(home, ".local/bin/mise")),
        symlink(
          join(homedir(), ".local/share/mise/installs"),
          join(home, ".local/share/mise/installs"),
        ),
        symlink(
          join(homedir(), ".local/share/mise/plugins"),
          join(home, ".local/share/mise/plugins"),
        ),
      ]);
      await writeFile(
        join(codexHome, "config.toml"),
        `
model = "${model}"
model_provider = "fixture"
model_catalog_json = ${JSON.stringify(catalog)}
model_instructions_file = ${JSON.stringify(instructions)}
web_search = "disabled"
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Offline fixture"
base_url = "${url}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
[features]
shell_tool = false
unified_exec = false
apps = false
plugins = false
code_mode = false
code_mode_only = false
multi_agent = false
multi_agent_v2 = false
view_image = false
image_generation = false
skip_host_skill_discovery = true
`,
      );
      const instanceId = ProviderInstanceId.make("codex-stack");
      const threadId = ThreadId.make("0bf43c28-05ff-474e-b104-b5652a85afba");
      const stack = (await Effect.runPromise(makeCodexStack))({
        instanceId,
        settings: Schema.decodeSync(CodexSettings)({
          homePath: codexHome,
          binaryPath: fixtureBinary,
        }),
        environment: { HOME: home, XDG_STATE_HOME: state },
      });
      const params = stack?.params({
        threadId,
        mcpSession: {
          environmentId: EnvironmentId.make("local"),
          threadId,
          providerSessionId: "fixture",
          providerInstanceId: instanceId,
          endpoint: `${url}/mcp`,
          authorizationHeader: "Bearer synthetic-fixture",
          browserToolsAvailable: false,
        },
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
      const app = spawn(fixtureBinary, ["app-server"], {
        cwd: project,
        env: {
          HOME: home,
          CODEX_HOME: codexHome,
          XDG_STATE_HOME: state,
          GIT_ALLOW_PROTOCOL: "file",
          npm_config_offline: "true",
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        },
      });
      child = app;
      app.on("error", (error) => fixtureErrors.push(error));
      app.stdin.on("error", (error) => fixtureErrors.push(error));
      app.stderr.on("data", (data: Buffer) => stderr.push(data.toString()));
      createInterface({ input: app.stdout }).on("line", (line) => {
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
      expect(stack?.acceptsConfig((effective as { config?: unknown })?.config)).toBe(true);
      send(
        "thread/start",
        { ...params, ephemeral: true, approvalPolicy: "never", sandbox: "danger-full-access" },
        3,
      );
      const nativeId = (await waitFor("thread/start", (message) => message.id === 3)).result?.thread
        ?.id;
      expect(nativeId).toBeTruthy();
      await waitFor(
        "required codemode ready",
        (message) =>
          message.method === "mcpServer/startupStatus/updated" &&
          message.params?.threadId === nativeId &&
          message.params?.name === "codemode" &&
          message.params?.status === "ready",
      );
      send("mcpServerStatus/list", { threadId: nativeId }, 4);
      const listing = (await waitFor("thread-scoped MCP status", (message) => message.id === 4))
        .result?.data;
      expect(listing?.map(({ name, tools }) => [name, Object.keys(tools)])).toEqual([
        ["codemode", ["codemode"]],
      ]);
      send(
        "turn/start",
        {
          threadId: nativeId,
          input: [
            { type: "text", text: "Run the scripted arithmetic fixture.", text_elements: [] },
          ],
        },
        5,
      );
      await waitFor("turn/start", (message) => message.id === 5);
      const completed = await waitFor(
        "turn/completed",
        (message) => message.method === "turn/completed",
      );
      expect(completed.params?.turn?.status).toBe("completed");
      expect(requests).toHaveLength(2);
      const items = observed
        .filter((message) => message.method === "item/completed")
        .map((message) => message.params?.item);
      expect(items.filter((item) => item?.type === "mcpToolCall")).toMatchObject([
        {
          server: "codemode",
          tool: "codemode",
          arguments: { code },
          status: "completed",
          result: { content: expect.arrayContaining([{ type: "text", text: receipt }]) },
        },
      ]);
      expect(items.filter((item) => item?.type === "commandExecution")).toEqual([]);
      expect(
        items.filter((item) => item?.type === "agentMessage").map((item) => item?.text),
      ).toEqual([receipt]);
      const readyCount = observed.filter(
        (message) =>
          message.method === "mcpServer/startupStatus/updated" &&
          message.params?.name === "codemode" &&
          message.params.status === "ready",
      ).length;
      const serverConfig = params?.config["mcp_servers.codemode"];
      if (!serverConfig || typeof serverConfig !== "object" || Array.isArray(serverConfig)) {
        throw new Error("Missing required codemode configuration");
      }
      send(
        "thread/start",
        {
          ...params,
          ephemeral: true,
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          config: {
            ...params?.config,
            "mcp_servers.codemode": { ...serverConfig, command: join(home, "missing-codemode") },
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
        (message) => message.method === "turn/completed" && message.params?.threadId === controlId,
      );
      expect(controlTurn.params?.turn?.status).toBe("completed");
      expect(requests).toHaveLength(3);
    } catch (cause) {
      throw new Error(
        `Offline Codex Stack trace:\n${JSON.stringify({ observed: observed.filter(({ id }) => id !== 2), stderr, requests: requests.map(({ input, tools }) => ({ tools, input: input.filter(({ type }) => type === "additional_tools" || type === "function_call_output") })) }, (key, value: unknown) => (key === "description" ? undefined : value), 2)}`,
        { cause },
      );
    } finally {
      if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const line of execFileSync("/bin/ps", ["-axww", "-o", "pid=,command="], {
        encoding: "utf8",
      }).split("\n")) {
        const match = /^\s*(\d+)\s+.*codemode-mcp-daemon --socket (\S+)$/.exec(line);
        if (match?.[2]?.startsWith(join(state, "codemode-mcp", "daemon-"))) {
          try {
            process.kill(Number(match[1]), "SIGTERM");
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
          }
        }
      }
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  60_000,
);
