import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const token = Schema.String.check(Schema.isMinLength(32));
const endpointSchema = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
  token,
  hostToken: Schema.optionalKey(token),
  version: Schema.String,
}).check(Schema.makeFilter((endpoint) => endpoint.hostToken !== endpoint.token));

export type DeviceEndpoint = typeof endpointSchema.Type;

export const deviceEndpointPath = (stateDir: string) =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "device", "endpoint.json"));

export const readDeviceEndpoint = Effect.fn("readDeviceEndpoint")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const endpoint = yield* Schema.decodeEffect(Schema.fromJsonString(endpointSchema))(
    yield* fs.readFileString(path),
  );
  const client = yield* HttpClient.HttpClient;
  yield* HttpClientRequest.get(`http://127.0.0.1:${endpoint.port}/mcp`, {
    headers: { authorization: `Bearer ${endpoint.token}` },
  }).pipe(
    HttpClient.filterStatusOk(client).execute,
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.timeout("500 millis"),
  );
  return endpoint;
}, Effect.provide(NodeHttpClient.layerNodeHttp));
