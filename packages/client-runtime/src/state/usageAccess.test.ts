<<<<<<< HEAD
import {
  AuthOrchestrationReadScope,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerConfig,
} from "@t3tools/contracts";
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
=======
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
import { describe, expect, it } from "vite-plus/test";

import { resolveUsageAccess, unansweredUsageAccessRequests } from "./usageAccess.ts";

describe("resolveUsageAccess", () => {
  it.each(["offline"] as const)(
    "reports %s connections without a session instead of keeping totals pending",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false }),
      ).toEqual({
        canReadDiagnostics: false,
        isPending: false,
        error: "This environment is not connected.",
      });
    },
  );

<<<<<<< HEAD
  it.each(["connected"] as const)("waits for a session check while %s", (connectionPhase) => {
    expect(resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false })).toEqual({
      canReadDiagnostics: false,
      isPending: true,
      error: null,
    });
  });

||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.each(["connecting", "reconnecting", "connected"] as const)(
    "waits for a session check while %s",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false }),
      ).toEqual({ canReadDiagnostics: false, isPending: true, error: null });
    },
  );

  it("preserves a known grant so disconnected usage can retain its cached summary", () => {
    expect(
      resolveUsageAccess({
        connectionPhase: "offline",
        session: { authenticated: true, scopes: [AuthDiagnosticsReadScope] },
        hasSessionError: false,
      }),
    ).toEqual({ canReadDiagnostics: true, isPending: false, error: null });
  });

=======
  it.each(["connecting", "reconnecting", "connected"] as const)(
    "waits for a session check while %s",
    (connectionPhase) => {
      expect(
        resolveUsageAccess({ connectionPhase, session: null, hasSessionError: false }),
      ).toEqual({ canReadDiagnostics: false, isPending: true, error: null });
    },
  );

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  it("distinguishes a failed check from a resolved grant without diagnostics access", () => {
    const denied = resolveUsageAccess({
      connectionPhase: "connected",
      session: {
        authenticated: true,
        scopes: [AuthOrchestrationReadScope],
        auth: { serverUpdateScope: "environment:maintain" },
      },
      hasSessionError: false,
    });
    const failed = resolveUsageAccess({
      connectionPhase: "connected",
      session: null,
      hasSessionError: true,
    });

    expect(denied).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "This connection does not have access to diagnostics and usage.",
    });
    expect(failed).toEqual({
      canReadDiagnostics: false,
      isPending: false,
      error: "Could not check this connection's access to diagnostics and usage.",
    });
  });
});

describe("unansweredUsageAccessRequests", () => {
  const codex = ProviderInstanceId.make("codex");
  const custom = ProviderInstanceId.make("codex_work");
  const request = (instanceId: ProviderInstanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    provider: "codex" as const,
    paths: [],
  });
  const summary = { accessRequests: [request(codex), request(custom)] };
  const config = (
    providerInstances: Record<string, { driver: string; usageAccess?: "allowed" | "denied" }>,
    providers: ReadonlyArray<{ instanceId: ProviderInstanceId; enabled: boolean }>,
  ) => ({ settings: { providerInstances }, providers }) as unknown as ServerConfig;
  const live = [
    { instanceId: codex, enabled: true },
    { instanceId: custom, enabled: true },
  ];

  it("asks about live agents that have no saved answer", () => {
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: config({}, live) }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([codex, custom]);
  });

  it("drops an agent answered since the summary was scanned", () => {
    const answered = config({ codex: { driver: "codex", usageAccess: "denied" } }, live);
    expect(
      unansweredUsageAccessRequests({ canAnswer: true, summary, config: answered }).map(
        (entry) => entry.instanceId,
      ),
    ).toEqual([custom]);
  });
});
