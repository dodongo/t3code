import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export const DeviceEndpoint = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Int.check(Schema.isGreaterThan(0)),
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
    token: Schema.String.check(Schema.isMinLength(32)),
    version: Schema.String,
  }),
);

export class DeviceConnectionError extends Schema.TaggedError<DeviceConnectionError>()(
  "DeviceConnectionError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export const deviceEndpointPaths = Effect.fn("deviceEndpointPaths")(function* (stateDir: string) {
  const path = yield* Path.Path;
  const directory = path.join(stateDir, "device");
  return { directory, endpoint: path.join(directory, "endpoint.json") };
});

export const readDeviceEndpoint = Effect.fn("readDeviceEndpoint")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const endpoint = yield* fs
    .readFileString(path)
    .pipe(Effect.flatMap(Schema.decodeEffect(DeviceEndpoint)));
  const client = yield* HttpClient.HttpClient;
  yield* HttpClient.filterStatusOk(client)
    .get(`http://127.0.0.1:${endpoint.port}/mcp`, {
      headers: { Authorization: `Bearer ${endpoint.token}` },
    })
    .pipe(Effect.timeout("500 millis"));
  return endpoint;
});

export const waitForDeviceEndpoint = (path: string) =>
  readDeviceEndpoint(path).pipe(
    Effect.retry(Schedule.spaced("100 millis")),
    Effect.timeout("15 seconds"),
    Effect.mapError(
      (cause) =>
        new DeviceConnectionError({ message: "T3 device server did not become ready", cause }),
    ),
  );
