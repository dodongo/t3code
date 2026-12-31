import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  createProviderVersionAdvisory,
  makeProviderMaintenanceCapabilities,
  PROVIDER_UPDATE_ACTION_TOAST_MESSAGE,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ModelManifest from "../provider/ModelManifest.ts";
import type { AutoUpdatePending } from "./pinnedReleases.ts";

class StackReleaseError extends Schema.TaggedError<StackReleaseError>()("StackReleaseError", {
  message: Schema.String,
}) {}

const stackTools = new Map([
  ["claudeAgent", "claude"],
  ["antigravity", "agy"],
  ["pi", "npm:@earendil-works/pi-coding-agent"],
  ["codex", "codex"],
]);

const updatesManagedRuntime = (advisory: ServerProvider["versionAdvisory"]) =>
  advisory?.canUpdate && advisory.updateCommand === null;

export const stackReleaseKey = (driver: ServerProvider["driver"]) => `stack-release:${driver}`;

export const makeProviderPins = Effect.fn("makeProviderPins")(function* (
  processRunner?: ProcessRunner.ProcessRunner["Service"],
) {
  const runner = processRunner ?? (yield* ProcessRunner.make());
  const path = yield* Path.Path;
  const manifest = yield* ModelManifest.ModelManifest;
  const versions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const offers = new Map<
    ServerProvider["driver"],
    { readonly version: string | null; readonly autoUpdatePending: boolean }
  >();
  const stackSource = (driver: ServerProvider["driver"], command: ReadonlyArray<string>) => {
    const [program, action, flag] = command;
    const tool = stackTools.get(driver);
    if (
      !tool ||
      !program ||
      !path.isAbsolute(program) ||
      path.basename(program) !== "custom-tools" ||
      action !== "ship" ||
      flag !== "--provider" ||
      command.length !== 3
    )
      return undefined;
    return { cwd: path.dirname(program), tool };
  };
  const stackLookup = (driver: ServerProvider["driver"], command: ReadonlyArray<string>) => {
    const source = stackSource(driver, command);
    if (!source) return undefined;
    return lookup(driver, source.cwd, source.tool).pipe(
      Effect.catch((error) => Effect.logWarning(error.message).pipe(Effect.as(null))),
    );
  };
  const lookup = (driver: ServerProvider["driver"], cwd: string, tool: string) =>
    runner
      .run({
        command: path.join(cwd, "mise"),
        args: ["ls-remote", tool],
        cwd,
        env: { MISE_FETCH_REMOTE_VERSIONS_CACHE: "0s" },
        timeout: "20 seconds",
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new StackReleaseError({
              message: `Stack release lookup failed for ${driver}: ${error.message}`,
            }),
        ),
        Effect.flatMap(({ code, stdout, stdoutTruncated, stdoutInvalidUtf8 }) => {
          if (code !== 0 || stdoutTruncated || stdoutInvalidUtf8)
            return Effect.fail(
              new StackReleaseError({
                message: `Incomplete stack release list for ${driver} (mise exit ${code})`,
              }),
            );
          const releases = stdout
            .split(/\r?\n/)
            .filter((line) => /^\d+\.\d+\.\d+$/.test(line))
            .sort((a, b) => compareSemverVersions(b, a));
          return Effect.map(
            manifest.current,
            (current) =>
              releases.find(
                (release) =>
                  ModelManifest.providerCompatibility(current, driver, release)?.status ===
                  "supported",
              ) ?? null,
          );
        }),
      );
  return {
    stackLookup,
    stackReleases: Effect.fn("stackReleases")(function* (bin: string) {
      yield* manifest.refreshOnDemand;
      const releases = yield* Effect.forEach(
        stackTools,
        ([driver, tool]) =>
          lookup(ProviderDriverKind.make(driver), bin, tool).pipe(
            Effect.flatMap((version) =>
              version === null
                ? Effect.fail(
                    new StackReleaseError({ message: `No supported release found for ${driver}` }),
                  )
                : Effect.succeed([driver, version] as const),
            ),
          ),
        { concurrency: 4 },
      );
      return Object.fromEntries(releases);
    }),
    capabilities: (
      source: ProviderMaintenanceCapabilities,
      command: ReadonlyArray<string>,
    ): ProviderMaintenanceCapabilities => {
      const pinned = withPinCommand(source, command);
      const lookup = !source.managedUpdate && stackLookup(source.provider, command);
      return lookup
        ? {
            ...pinned,
            latestVersion: null,
            latestVersionCacheKey: stackReleaseKey(source.provider),
            lookupLatestVersion: lookup,
          }
        : pinned;
    },
    refresh: Effect.fn("refreshStackRelease")(function* (
      provider: ServerProvider,
      command: ReadonlyArray<string>,
      isAutoUpdatePending: AutoUpdatePending,
    ) {
      if (
        !provider.enabled ||
        !provider.installed ||
        updatesManagedRuntime(provider.versionAdvisory)
      )
        return false;
      const lookup = stackLookup(provider.driver, command);
      if (!lookup) return false;
      const version = yield* versions.cached(stackReleaseKey(provider.driver), lookup, {
        fallbackToStale: true,
      });
      const autoUpdatePending =
        version !== null && (yield* isAutoUpdatePending(provider.driver, version));
      const previous = offers.get(provider.driver);
      if (previous?.version === version && previous.autoUpdatePending === autoUpdatePending)
        return false;
      offers.set(provider.driver, { version, autoUpdatePending });
      return true;
    }),
    offer: (provider: ServerProvider, command: ReadonlyArray<string>) => {
      const advisory = provider.versionAdvisory;
      if (!provider.enabled || !provider.installed || updatesManagedRuntime(advisory))
        return provider;
      const currentVersion =
        provider.installedVersion !== undefined
          ? provider.installedVersion
          : (advisory?.currentVersion ?? provider.version);
      if (!currentVersion || !stackSource(provider.driver, command))
        return offerPinnedUpdate(provider, command);
      const offer = offers.get(provider.driver);
      return offerPinnedUpdate(
        {
          ...provider,
          versionAdvisory: createProviderVersionAdvisory({
            driver: provider.driver,
            currentVersion,
            latestVersion: offer?.version ?? null,
            checkedAt: provider.checkedAt,
            checkFailed: offer?.version === null,
          }),
        },
        command,
        offer?.autoUpdatePending,
      );
    },
  };
});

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
  autoUpdatePending = false,
): ServerProvider => {
  const advisory = provider.versionAdvisory;
  if (pinCommand.length === 0 || advisory?.status !== "behind_latest") return provider;
  if (updatesManagedRuntime(advisory)) return provider;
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
      ...(autoUpdatePending ? { autoUpdatePending } : {}),
    },
  };
};
