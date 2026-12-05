// @effect-diagnostics nodeBuiltinImport:off -- Each agent session starts a shim, so it loads no Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeSea from "node:sea";

import {
  type DeviceEndpoint,
  deviceEndpointPath,
  isSuccess,
  readDeviceEndpoint,
  readText,
  requestDeviceServer,
  waitForDeviceEndpoint,
} from "./deviceEndpoint.ts";

type RequestId = string | number | null;

export interface DeviceShimInvocation {
  readonly endpointPath: string;
  readonly serveArgs: ReadonlyArray<string>;
  readonly workspaceRoot: string;
}

export interface DeviceShimIo {
  readonly stdin: NodeJS.ReadableStream;
  readonly write: (line: string) => void;
  readonly signal?: AbortSignal;
}

const locationFlags = new Set(["--base-dir", "--dev-url"]);

const expandHome = (input: string, home: string) => {
  if (input === "~") return home;
  if (input.startsWith("~/") || input.startsWith("~\\")) return NodePath.join(home, input.slice(2));
  return input;
};

/**
 * Resolves `t3 device mcp` arguments the way the full CLI does, or returns undefined when only the
 * full CLI can handle them, such as help, other flags, or an invalid URL.
 */
export const resolveDeviceShim = (
  args: ReadonlyArray<string>,
  host: { readonly env: NodeJS.ProcessEnv; readonly home: string; readonly cwd: string },
): DeviceShimInvocation | undefined => {
  const { env, home } = host;
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const separator = arg.indexOf("=");
    const name = separator === -1 ? arg : arg.slice(0, separator);
    const value = separator === -1 ? args[(index += 1)] : arg.slice(separator + 1);
    if (!locationFlags.has(name) || flags.has(name) || value === undefined) return undefined;
    if (separator === -1 && value.startsWith("-")) return undefined;
    flags.set(name, value);
  }
  const rawDevUrl = flags.get("--dev-url") ?? env.VITE_DEV_SERVER_URL;
  if (rawDevUrl !== undefined && !URL.canParse(rawDevUrl)) return undefined;
  const explicitBaseDir = (flags.get("--base-dir") ?? env.T3CODE_HOME)?.trim() || undefined;
  const baseDir =
    explicitBaseDir === undefined
      ? NodePath.join(home, ".t3")
      : NodePath.resolve(expandHome(explicitBaseDir, home));
  const stateDir = NodePath.join(
    baseDir,
    rawDevUrl !== undefined && explicitBaseDir === undefined ? "dev" : "userdata",
  );
  return {
    endpointPath: deviceEndpointPath(stateDir),
    serveArgs: [...flags].map(
      ([name, value]) => `${name}=${name === "--dev-url" ? new URL(value).href : value}`,
    ),
    workspaceRoot: host.cwd,
  };
};

const startDeviceServer = (invocation: DeviceShimInvocation, signal: AbortSignal | undefined) =>
  new Promise<DeviceEndpoint>((resolve, reject) => {
    const failed = new AbortController();
    const fail = (cause: Error) => {
      failed.abort();
      reject(cause);
    };
    const entry = NodeSea.isSea() ? [] : [...process.execArgv, process.argv[1]!];
    const child = NodeChildProcess.spawn(
      process.execPath,
      [...entry, "device", "serve", ...invocation.serveArgs],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    child.once("error", fail);
    child.once("exit", (code, exitSignal) => {
      if (code !== 0) {
        fail(new Error(`T3 device server exited with ${code ?? exitSignal} before it was ready`));
      }
    });
    waitForDeviceEndpoint(
      invocation.endpointPath,
      AbortSignal.any([failed.signal, ...(signal === undefined ? [] : [signal])]),
    ).then(resolve, reject);
  });

const requestId = (
  line: string,
): { readonly id: RequestId | undefined; readonly method: unknown } => {
  const message: unknown = JSON.parse(line);
  if (typeof message !== "object" || message === null) return { id: undefined, method: undefined };
  const id =
    "id" in message &&
    (typeof message.id === "string" || typeof message.id === "number" || message.id === null)
      ? message.id
      : undefined;
  return { id, method: "method" in message ? message.method : undefined };
};

const isJsonRpcError = (body: string) => {
  try {
    const message: unknown = JSON.parse(body);
    return typeof message === "object" && message !== null && "error" in message;
  } catch {
    return false;
  }
};

const writeBody = (
  body: string,
  contentType: string | undefined,
  write: (line: string) => void,
) => {
  if (contentType?.startsWith("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data.length > 0) write(`${data}\n`);
    }
  } else if (body.trim().length > 0) {
    write(`${body.trimEnd()}\n`);
  }
};

/** Forwards newline-delimited MCP messages from stdin to the shared device server. */
export const runDeviceShim = async (invocation: DeviceShimInvocation, io: DeviceShimIo) => {
  const endpoint = await readDeviceEndpoint(invocation.endpointPath).catch(() =>
    startDeviceServer(invocation, io.signal),
  );
  const connection = new AbortController();
  const lease = new AbortController();
  const input = NodeReadline.createInterface({ input: io.stdin, crlfDelay: Infinity });
  let failed: { readonly cause: unknown } | undefined;
  const fail = (cause: unknown) => {
    failed ??= { cause };
    input.close();
  };
  const pending = new Map<Promise<void>, RequestId | undefined>();
  let session: string | undefined;
  const call = (method: string, signal: AbortSignal, body?: string) =>
    requestDeviceServer(endpoint, {
      method,
      signal,
      ...(body === undefined ? {} : { body }),
      headers: {
        Accept: "application/json, text/event-stream",
        "T3-Device-Workspace-Root": encodeURIComponent(invocation.workspaceRoot),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(session === undefined
          ? {}
          : { "Mcp-Session-Id": session, "MCP-Protocol-Version": "2025-06-18" }),
      },
    });
  const holdLease = async () => {
    const response = await call("GET", lease.signal);
    if (!isSuccess(response)) {
      throw new Error(`T3 device server answered ${response.statusCode}`);
    }
    for await (const _ of response);
    throw new Error("T3 device server closed the MCP connection");
  };
  const send = async (line: string, initialize: boolean) => {
    const response = await call("POST", connection.signal, line);
    const body = await readText(response);
    if (response.statusCode === 400 && isJsonRpcError(body)) return io.write(`${body.trim()}\n`);
    if (!isSuccess(response)) throw new Error(`T3 device server answered ${response.statusCode}`);
    if (initialize) {
      const id = response.headers["mcp-session-id"];
      if (typeof id !== "string") throw new Error("T3 device server did not create an MCP session");
      session = id;
      holdLease().catch((cause: unknown) => {
        if (!lease.signal.aborted) fail(cause);
      });
    }
    writeBody(body, response.headers["content-type"], io.write);
  };
  const stop = () => {
    input.close();
    connection.abort();
  };
  io.signal?.addEventListener("abort", stop, { once: true });
  if (io.signal?.aborted) stop();
  const cleanup = async () => {
    io.signal?.removeEventListener("abort", stop);
    input.close();
    connection.abort();
    try {
      if (session !== undefined) (await call("DELETE", AbortSignal.timeout(2_000))).resume();
    } finally {
      lease.abort();
    }
  };
  try {
    for await (const line of input) {
      if (failed !== undefined) break;
      if (line.trim().length === 0) continue;
      let message: ReturnType<typeof requestId>;
      try {
        message = requestId(line);
      } catch {
        io.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
        );
        continue;
      }
      const initialize = message.method === "initialize";
      const request = send(line, initialize);
      pending.set(request, message.id);
      request.then(() => pending.delete(request), fail);
      if (initialize || message.method === "notifications/initialized") await request;
    }
    if (failed === undefined && io.signal?.aborted !== true) {
      await new Promise<void>((resolve) => {
        io.signal?.addEventListener("abort", () => resolve(), { once: true });
        void Promise.allSettled(pending.keys()).then(() => resolve());
      });
    }
    if (failed !== undefined) throw failed.cause;
  } catch (cause) {
    for (const id of pending.values()) {
      if (id === undefined) continue;
      io.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "T3 device server connection failed" },
        })}\n`,
      );
    }
    await cleanup().catch(() => {});
    throw cause;
  }
  await cleanup();
};

/** Runs the shim on the process's own stdio and reports a failure on stderr. */
export const runDeviceShimCli = async (invocation: DeviceShimInvocation) => {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runDeviceShim(invocation, {
      stdin: process.stdin,
      write: (line) => {
        process.stdout.write(line);
      },
      signal: shutdown.signal,
    });
  } catch (cause) {
    if (shutdown.signal.aborted) return;
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
};
