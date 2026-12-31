import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import {
  makePiRpcConnection,
  type PiRpcSpawnOptions,
  type PiRpcConnection,
  type PiRpcRecord,
} from "./rpc.ts";

const child = String.raw`
  const lines = (input, handle) => require('node:readline').createInterface({ input })
    .on('line', line => handle(JSON.parse(line)));
  const emit = record => process.stdout.write(JSON.stringify(record) + '\n');
  const response = ({ id }, data) => ({ type: 'response', id, success: true, data });
  const stdin = [];
  let normal, held;
  lines(process.stdin, record => {
    stdin.push(record.type);
    if (record.type === 'wait') {
      normal = record;
      emit({ type: 'waiting' });
    } else if (record.type === 'release') {
      emit(response(normal, 'normal'));
    } else if (record.id) {
      emit(response(record, { stdin, enabled: process.env.T3_PI_MCP_APPS }));
    }
  });
  if (process.env.T3_PI_MCP_APPS === '1') {
    const { Socket } = require('node:net');
    const input = new Socket({ fd: 3, readable: true, writable: false });
    const output = new Socket({ fd: 4, readable: false, writable: true });
    const reply = record => output.write(JSON.stringify(record) + '\n');
    lines(input, record => {
      if (record.action === 'closeInput') {
        input.once('close', () => emit({ type: 'closed' }));
        input.destroy();
      } else if (record.action === 'closeOutput') {
        output.end();
      } else if (record.action === 'cross') {
        emit(response(record, 'wrong pipe'));
        emit({ type: 'sent' });
        reply(response(normal, 'wrong pipe'));
        reply({ type: 'extension_ui_request', method: 'setStatus', statusKey: 't3-session-cwd', statusText: 'wrong' });
        reply({ type: 'agent_start' });
        held = record;
      } else if (record.action === 'hold') {
        if (held) reply(response(held, 'late'));
        held = record;
        emit({ type: 'held' });
      } else if (record.action === 'reject') {
        reply({ type: 'response', id: record.id, command: record.type, success: false, error: 'denied' });
      } else if (!held) {
        held = record;
      } else {
        reply(response(record, record));
        reply(response(held, held));
        held = undefined;
      }
    });
  }
`;

const launch = (options: Pick<PiRpcSpawnOptions, "mcpApps" | "env"> = { mcpApps: true, env: {} }) =>
  makePiRpcConnection({
    command: process.execPath,
    args: ["-e", child],
    cwd: undefined,
    ...options,
  });
const failedRequest = (connection: PiRpcConnection, record: PiRpcRecord, timeoutMs = 1000) =>
  connection.request(record, timeoutMs).pipe(Effect.asVoid, Effect.flip);
const app = { type: "t3_mcp_app" };
const state = { type: "get_state" };

describe("makePiRpcConnection", () => {
  it.live(
    "distinguishes a missing executable from a missing workspace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const missing = path.join(cwd, "unavailable");
        const spawn = (command: string, cwd: string) =>
          makePiRpcConnection({ command, args: [], cwd, env: {} }).pipe(Effect.flip);
        assert.isUndefined((yield* spawn(process.execPath, missing)).processUnavailable);
        assert.isTrue((yield* spawn(missing, cwd)).processUnavailable);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "distinguishes a provider exit during setup from an unanswered request",
    () =>
      Effect.gen(function* () {
        const connection = yield* makePiRpcConnection({
          command: process.execPath,
          args: ["-e", "process.stdin.once('data', () => process.exit(1))"],
          cwd: undefined,
          env: {},
        });
        const failure = yield* failedRequest(connection, state, 5000);
        if (failure._tag !== "PiRpcError") return assert.fail(failure.message);
        assert.equal(failure.processUnavailable, true);
        assert.equal(failure.detail, "pi process exited with code 1");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );
  it.live(
    "matches concurrent fd3 requests to fd4 replies while Pi uses stdin and stdout",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch();
        yield* connection.send({ type: "prompt", message: "ordinary" });
        const results = yield* Effect.all(
          [
            connection.request({ ...app, action: "first\nline", id: "ignored" }, 1000),
            connection.request({ ...app, action: "second" }, 1000),
            connection.request(state, 1000),
          ],
          { concurrency: 3 },
        );
        assert.deepEqual(results, [
          { ...app, action: "first\nline", id: "t3-0" },
          { ...app, action: "second", id: "t3-1" },
          { stdin: ["prompt", "get_state"], enabled: "1" },
        ]);
        const denied = yield* failedRequest(connection, { ...app, action: "reject" });
        assert.equal(denied.message, "Pi RPC t3_mcp_app failed: denied.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "isolates pending IDs and ignores app pipe events and session changes",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch();
        const normal = yield* connection.request({ type: "wait" }, 1000).pipe(Effect.forkChild);
        assert.equal((yield* Queue.take(connection.events))["type"], "waiting");
        const cross = yield* connection
          .request({ ...app, action: "cross" }, 1000)
          .pipe(Effect.forkChild);
        assert.equal((yield* Queue.take(connection.events))["type"], "response");
        assert.equal((yield* Queue.take(connection.events))["type"], "sent");
        yield* connection.request(app, 1000);
        assert.deepInclude(yield* Fiber.join(cross), { action: "cross" });
        assert.isUndefined(connection.sessionCwd);
        assert.equal(yield* Queue.size(connection.events), 0);
        yield* connection.send({ type: "release" });
        assert.equal(yield* Fiber.join(normal), "normal");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "keeps app data off stdin by default and ignores an inherited opt-in",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch({ env: { T3_PI_MCP_APPS: "1" } });
        const failure = yield* failedRequest(connection, app);
        assert.equal(failure._tag, "PiRpcError");
        yield* connection.send(app).pipe(Effect.flip);
        assert.deepEqual(yield* connection.request(state, 1000), { stdin: ["get_state"] });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "fails pending and future app requests on a broken input without stopping Pi",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch();
        const pending = yield* failedRequest(connection, { ...app, action: "closeInput" }).pipe(
          Effect.forkChild,
        );
        assert.equal((yield* Queue.take(connection.events))["type"], "closed");
        const write = yield* failedRequest(connection, app);
        assert.equal(write._tag, "PiRpcError");
        assert.equal((yield* Fiber.join(pending))._tag, "PiRpcError");
        assert.equal((yield* failedRequest(connection, app))._tag, "PiRpcError");
        assert.deepEqual(yield* connection.request(state, 1000), {
          stdin: ["get_state"],
          enabled: "1",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "fails app requests on fd4 EOF without stopping Pi",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch();
        const failure = yield* failedRequest(connection, { ...app, action: "closeOutput" });
        assert.equal(failure._tag, "PiRpcError");
        assert.equal((yield* failedRequest(connection, app))._tag, "PiRpcError");
        assert.deepEqual(yield* connection.request(state, 1000), {
          stdin: ["get_state"],
          enabled: "1",
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );

  it.live(
    "discards late fd4 replies after timeout or interruption and fails outstanding calls on termination",
    () =>
      Effect.gen(function* () {
        const connection = yield* launch();
        const hold = { ...app, action: "hold" };
        const failure = yield* failedRequest(connection, hold, 0);
        assert.equal(failure._tag, "PiRpcTimeoutError");
        assert.equal((yield* Queue.take(connection.events))["type"], "held");
        const cancelled = yield* connection.request(hold).pipe(Effect.forkChild);
        assert.equal((yield* Queue.take(connection.events))["type"], "held");
        yield* Fiber.interrupt(cancelled);
        const pending = yield* failedRequest(connection, hold).pipe(Effect.forkChild);
        assert.equal((yield* Queue.take(connection.events))["type"], "held");
        yield* failedRequest(connection, { ...app, action: "reject" });
        assert.equal(yield* Queue.size(connection.events), 0);
        yield* connection.terminate;
        assert.equal((yield* Fiber.join(pending)).operation, "terminate");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { tags: ["real"] },
  );
});
