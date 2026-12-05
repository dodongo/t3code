import * as NodeReadline from "node:readline";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  DeviceConnectionError,
  readDeviceEndpoint,
  waitForDeviceEndpoint,
} from "./deviceEndpoint.ts";

const requestEnvelope = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.optional(Schema.Union([Schema.String, Schema.Number, Schema.Null])),
    method: Schema.String,
  }),
);
const encodeError = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const runDeviceShim = Effect.fn("runDeviceShim")(function* (
  endpointPath: string,
  baseDir: string,
  io: { readonly stdin: NodeJS.ReadableStream; readonly write: (line: string) => void },
) {
  const endpoint = yield* readDeviceEndpoint(endpointPath).pipe(
    Effect.catch(() =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const entrypoint = process.argv[1];
        const child = yield* spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              ...process.execArgv,
              ...(entrypoint === undefined ? [] : [entrypoint]),
              "device",
              "serve",
              "--base-dir",
              baseDir,
            ],
            { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
          ),
        );
        yield* Effect.asVoid(child.unref);
        return yield* waitForDeviceEndpoint(endpointPath);
      }),
    ),
  );
  const url = `http://127.0.0.1:${endpoint.port}/mcp`;
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  yield* Effect.tryPromise({
    catch: (cause) =>
      new DeviceConnectionError({ message: "T3 device server connection failed", cause }),
    try: async (signal) => {
      const input = NodeReadline.createInterface({ input: io.stdin, crlfDelay: Infinity });
      const connection = new AbortController();
      const lease = new AbortController();
      const pending = new Map<Promise<void>, string | number | null | undefined>();
      const failure = Promise.withResolvers<never>();
      void failure.promise.catch(() => {});
      let session: string | undefined;
      const headers = () => ({
        Authorization: `Bearer ${endpoint.token}`,
        Accept: "application/json, text/event-stream",
        ...(session === undefined
          ? {}
          : {
              "Mcp-Session-Id": session,
              "MCP-Protocol-Version": "2025-06-18",
            }),
      });
      const send = async (line: string, initialize: boolean) => {
        const { response, body } = await runPromise(
          Effect.gen(function* () {
            const response = yield* client.execute(
              HttpClientRequest.post(url, { headers: headers() }).pipe(
                HttpClientRequest.bodyText(line, "application/json"),
              ),
            );
            return { response, body: yield* response.text };
          }),
          { signal: connection.signal },
        );
        if (initialize) {
          session = response.headers["mcp-session-id"];
          if (session === undefined) throw new Error("Device server did not create an MCP session");
          void runPromise(
            client
              .get(url, { headers: headers() })
              .pipe(Effect.flatMap((result) => Stream.runDrain(result.stream))),
            { signal: lease.signal },
          )
            .then(() => {
              throw new Error("Device server closed the MCP connection");
            })
            .catch((cause) => {
              if (!lease.signal.aborted) failure.reject(cause);
            });
        }
        if (response.headers["content-type"]?.startsWith("text/event-stream")) {
          for (const event of body.split(/\r?\n\r?\n/)) {
            const data = event
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n");
            if (data.length > 0) io.write(`${data}\n`);
          }
        } else if (body.length > 0) {
          if (body.trimEnd().length > 0) io.write(`${body.trimEnd()}\n`);
        }
      };
      const abort = () => {
        connection.abort();
        input.close();
      };
      signal.addEventListener("abort", abort, { once: true });
      const cleanup = async () => {
        signal.removeEventListener("abort", abort);
        abort();
        try {
          if (session !== undefined) {
            await runPromise(
              client.del(url, { headers: headers() }).pipe(Effect.timeout("2 seconds")),
            );
          }
        } finally {
          lease.abort();
        }
      };
      try {
        const lines = input[Symbol.asyncIterator]();
        while (true) {
          const next = await Promise.race([lines.next(), failure.promise]);
          if (next.done) break;
          const message = await runPromise(Schema.decodeEffect(requestEnvelope)(next.value));
          const initialize = message.method === "initialize";
          const request = send(next.value, initialize);
          pending.set(request, message.id);
          void request.then(() => pending.delete(request), failure.reject);
          if (initialize || message.method === "notifications/initialized") await request;
        }
      } catch (cause) {
        for (const id of pending.values()) {
          if (id !== undefined)
            io.write(
              `${encodeError({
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
    },
  });
});
