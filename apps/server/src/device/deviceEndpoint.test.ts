// oxlint-disable effecttsgo/node-builtin-import -- the fixture starts Node with proxy settings and captures its network requests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import { expect, it } from "vite-plus/test";

it(
  "probes the loopback endpoint directly even when Node enables the environment proxy",
  { tags: ["real"] },
  async () => {
    const token = "test-device-token".repeat(2);
    const proxyRequests: string[] = [];
    const endpointRequests: (string | undefined)[] = [];
    const proxy = NodeHttp.createServer((request, response) => {
      proxyRequests.push(request.url ?? "");
      response.writeHead(502).end();
    });
    proxy.on("connect", (request, socket) => {
      proxyRequests.push(request.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    const endpoint = NodeHttp.createServer((request, response) => {
      endpointRequests.push(request.headers.authorization);
      response.writeHead(200).end();
    });
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-device-probe-"));
    try {
      const listen = (server: typeof endpoint) =>
        new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
              reject(new Error("Expected a loopback TCP address"));
              return;
            }
            resolve(address.port);
          });
        });
      const port = await listen(endpoint);
      const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
      const path = NodePath.join(directory, "endpoint.json");
      await NodeFSP.writeFile(
        path,
        JSON.stringify({ pid: process.pid, port, token, version: "test" }),
      );
      const probe = await NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          `import * as Effect from "effect/Effect";
         import * as NodeServices from "@effect/platform-node/NodeServices";
         import { readDeviceEndpoint } from "@dotfiles/device/deviceEndpoint";
         await Effect.runPromise(readDeviceEndpoint(process.argv[1]).pipe(Effect.provide(NodeServices.layer)));`,
          path,
        ],
        {
          cwd: NodeURL.fileURLToPath(new URL("../../", import.meta.url)),
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: proxyUrl,
            http_proxy: proxyUrl,
            NO_PROXY: "",
            no_proxy: "",
          },
          timeout: 10_000,
        },
      ).catch((error: unknown) => error);
      expect(proxyRequests).toEqual([]);
      expect(probe).not.toBeInstanceOf(Error);
      expect(endpointRequests).toEqual([`Bearer ${token}`]);
    } finally {
      proxy.close();
      endpoint.close();
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  },
);
