import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import { groupWelcomeAgents, welcomeGuidesInstance } from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("guides Codex Stack without listing or counting stock Codex", () => {
    const stock = provider("Codex");
    const stack = provider("codex-stack", {
      displayName: "Codex Stack",
      driver: stock.driver,
    });
    const providers = [stock, stack];
    const groups = groupWelcomeAgents(providers, undefined, nameOf, allowAll);
    expect(names(groups.firstClass)).toEqual(["Codex Stack"]);
    expect(groups.found).toEqual([]);
    expect(groups.available).toEqual([]);
    expect(groups.readyCount).toBe(1);
    expect(welcomeGuidesInstance(providers, stack.instanceId, undefined)).toBe(true);
    expect(welcomeGuidesInstance(providers, stock.instanceId, undefined)).toBe(false);
    const settings = {
      providerInstances: { [stack.instanceId]: { driver: stack.driver } },
      projectSettingsOverrides: {},
    };
    expect(groupWelcomeAgents([stock], settings, nameOf, allowAll).firstClass).toEqual([]);
    expect(welcomeGuidesInstance([stock], stock.instanceId, settings)).toBe(false);
  });

  it("offers to turn on Codex Stack instead of guiding a ready standalone Codex", () => {
    const stock = provider("Codex");
    const stack = provider("codex-stack", {
      driver: stock.driver,
      enabled: false,
      status: "disabled",
    });
    const groups = groupWelcomeAgents([stock, stack], undefined, nameOf, allowAll);
    expect(groups.firstClass).toEqual([stack]);
    expect(groups.readyCount).toBe(0);
  });

  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });
});
