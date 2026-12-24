import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  createProviderVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";

import { offerPinnedUpdate, withPinCommand } from "./providerPinCommand.ts";

const driver = ProviderDriverKind.make("codex");
const manual = makeManualOnlyProviderMaintenanceCapabilities({
  provider: driver,
  packageName: null,
});
const managed: ProviderMaintenanceCapabilities = {
  ...manual,
  managedUpdate: { lockKey: "managed", run: () => Effect.void },
};
const snapshot = (
  latestVersion: string,
  maintenanceCapabilities: ProviderMaintenanceCapabilities = manual,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  versionAdvisory: createProviderVersionAdvisory({
    driver,
    currentVersion: "1.0.0",
    latestVersion,
    maintenanceCapabilities,
  }),
});

it("offers a manual-only provider's new release through the pin command", () => {
  const offered = offerPinnedUpdate(snapshot("1.1.0"), ["pin", "--land"]).versionAdvisory;
  assert.isTrue(offered?.canUpdate);
  assert.isTrue(offered?.canInstallVersion);
  assert.strictEqual(offered?.updateCommand, "pin --land codex 1.1.0");
});

it("offers nothing without a pin command or a newer release", () => {
  for (const [provider, command] of [
    [snapshot("1.1.0"), []],
    [snapshot("1.0.0"), ["pin"]],
  ] as const)
    assert.strictEqual(offerPinnedUpdate(provider, command), provider);
});

it("leaves a runtime T3 Code installed to its own updater", () => {
  const provider = snapshot("1.1.0", managed);
  assert.strictEqual(offerPinnedUpdate(provider, ["pin"]), provider);
  assert.strictEqual(withPinCommand(managed, ["pin"]), managed);
});
