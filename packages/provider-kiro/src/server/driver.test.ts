import { assert, describe, it } from "@effect/vitest";
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { KiroSettings } from "../settings.ts";
import { buildKiroAcpSpawnInput } from "./acpSupport.ts";
import { KiroDriver } from "./driver.ts";
=======

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
import { kiroAuthFromWhoami } from "./status.ts";

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });
});
