// oxlint-disable effecttsgo/node-builtin-import -- A stand-in cua-driver executable needs a real temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { realTest } from "../../../../testkit/realTest.ts";
import * as CuaDriver from "./cuaDriver.ts";

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cua-driver-"));

afterEach(() => {
  vi.unstubAllEnvs();
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

realTest(it.live)("call reports a timeout separately from a rejection", () =>
  Effect.gen(function* () {
    NodeFS.writeFileSync(
      NodePath.join(directory, "cua-driver"),
      '#!/bin/sh\n[ "$2" = type_text ] && exec sleep 30\nexit 1\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${directory}:/usr/bin:/bin`);
    const driver = yield* CuaDriver.CuaDriver;
    const timedOut = yield* driver.call("type_text", {}, { timeoutMs: 50 }).pipe(Effect.flip);
    const rejected = yield* driver.call("set_value", {}).pipe(Effect.flip);
    expect(timedOut._tag).toBe("CuaCallTimedOut");
    expect(rejected._tag).toBe("OrchestratorMcpFailure");
  }).pipe(Effect.provide(CuaDriver.layerLive)),
);
