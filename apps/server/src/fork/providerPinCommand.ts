import type { ServerProvider } from "@t3tools/contracts/server";
import {
  makeProviderMaintenanceCapabilities,
  PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";

/** The machine lock every run of `providerPinCommand` holds, taken after the provider's own lock. */
export const PROVIDER_PIN_LOCK_KEY = "provider-pin-command";

/** How long one run of `providerPinCommand` may keep its provider from starting work. */
export const PROVIDER_PIN_TIMEOUT = "30 minutes";

/**
 * Routes a provider's one-click update to `providerPinCommand`, when one is set. A runtime T3 Code
 * installed itself keeps its own updater, because no pin selects it.
 */
export const withPinCommand = (
  capabilities: ProviderMaintenanceCapabilities,
  [program, ...args]: ReadonlyArray<string>,
): ProviderMaintenanceCapabilities =>
  program === undefined || capabilities.managedUpdate
    ? capabilities
    : {
        ...capabilities,
        requireVerifiedLatestVersion: true,
        update: makeProviderMaintenanceCapabilities({
          provider: capabilities.provider,
          packageName: null,
          updateExecutable: program,
          updateArgs: [...args, capabilities.provider],
          updateLockKey: PROVIDER_PIN_LOCK_KEY,
        }).update,
      };

/** The pin command for one release, or null when `capabilities` do not update through it. */
export const pinCommandFor = (
  { update }: ProviderMaintenanceCapabilities,
  version: string | null,
): ProviderMaintenanceCommandAction | null => {
  if (update?.lockKey !== PROVIDER_PIN_LOCK_KEY || version === null) return null;
  const release = version.replace(/^v/, "");
  return {
    ...update,
    args: [...update.args, release],
    command: `${update.command} ${release}`,
  };
};

/** Offers an available update as one `providerPinCommand` can install. */
export const offerPinnedUpdate = (
  provider: ServerProvider,
  pinCommand: ReadonlyArray<string>,
): ServerProvider => {
  const advisory = provider.versionAdvisory;
  if (pinCommand.length === 0 || advisory?.status !== "behind_latest") return provider;
  const updatesManagedRuntime = advisory.canUpdate && advisory.updateCommand === null;
  if (updatesManagedRuntime) return provider;
  const capabilities = withPinCommand(
    { provider: provider.driver, packageName: null, update: null },
    pinCommand,
  );
  return {
    ...provider,
    versionAdvisory: {
      ...advisory,
      canUpdate: true,
      canInstallVersion: true,
      updateCommand: pinCommandFor(capabilities, advisory.latestVersion)?.command ?? null,
      message: PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
    },
  };
};
