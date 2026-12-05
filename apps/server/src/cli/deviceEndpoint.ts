// @effect-diagnostics nodeBuiltinImport:off -- Each agent session starts a shim, so discovery loads no Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

export interface DeviceEndpoint {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  /** Absent on endpoints from servers that predate host configuration. */
  readonly hostToken?: string;
  readonly version: string;
}

const isDeviceEndpoint = (value: unknown): value is DeviceEndpoint =>
  typeof value === "object" &&
  value !== null &&
  "pid" in value &&
  "port" in value &&
  "token" in value &&
  "version" in value &&
  typeof value.pid === "number" &&
  Number.isInteger(value.pid) &&
  value.pid > 0 &&
  typeof value.port === "number" &&
  Number.isInteger(value.port) &&
  value.port >= 1 &&
  value.port <= 65535 &&
  typeof value.token === "string" &&
  value.token.length >= 32 &&
  (!("hostToken" in value) ||
    (typeof value.hostToken === "string" &&
      value.hostToken.length >= 32 &&
      value.hostToken !== value.token)) &&
  typeof value.version === "string";

const loopbackAgent = new NodeHttp.Agent({ keepAlive: true });

export const deviceEndpointPath = (stateDir: string) =>
  NodePath.join(stateDir, "device", "endpoint.json");

export const isSuccess = (response: NodeHttp.IncomingMessage) =>
  response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 300;

/** Sends one authenticated request to the device server's MCP route. */
export const requestDeviceServer = (
  endpoint: DeviceEndpoint,
  options: {
    readonly method: string;
    readonly signal: AbortSignal;
    readonly headers?: NodeHttp.OutgoingHttpHeaders;
    readonly body?: string;
  },
) =>
  new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    const request = NodeHttp.request(
      {
        host: "127.0.0.1",
        port: endpoint.port,
        path: "/mcp",
        agent: loopbackAgent,
        method: options.method,
        signal: options.signal,
        headers: { ...options.headers, Authorization: `Bearer ${endpoint.token}` },
      },
      resolve,
    );
    request.once("error", reject);
    request.end(options.body);
  });

export const readText = async (response: NodeHttp.IncomingMessage) => {
  response.setEncoding("utf8");
  let text = "";
  for await (const chunk of response) text += chunk;
  return text;
};

export const readDeviceEndpoint = async (path: string): Promise<DeviceEndpoint> => {
  const endpoint: unknown = JSON.parse(await NodeFSP.readFile(path, "utf8"));
  if (!isDeviceEndpoint(endpoint)) throw new Error(`Invalid T3 device endpoint in ${path}`);
  const response = await requestDeviceServer(endpoint, {
    method: "GET",
    signal: AbortSignal.timeout(500),
  });
  response.resume();
  if (!isSuccess(response)) {
    throw new Error(`T3 device server on port ${endpoint.port} answered ${response.statusCode}`);
  }
  return endpoint;
};

export const waitForDeviceEndpoint = async (
  path: string,
  signal?: AbortSignal,
): Promise<DeviceEndpoint> => {
  const deadline = AbortSignal.timeout(15_000);
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await readDeviceEndpoint(path);
    } catch (cause) {
      if (deadline.aborted) throw new Error("T3 device server did not become ready", { cause });
      await NodeTimersPromises.setTimeout(100, undefined, signal === undefined ? {} : { signal });
    }
  }
};
