import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  invalidateLatestProviderVersion,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ModelManifest from "../provider/ModelManifest.ts";
import {
  acquireMachineLock,
  providerUpdateLockKey,
} from "../provider/providerMaintenanceCommandCoordinator.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import {
  makeProviderPins,
  PROVIDER_PIN_LOCK_KEY,
  PROVIDER_PIN_TIMEOUT,
} from "./providerPinCommand.ts";
import {
  DAY_MS,
  encodeReleases,
  type PinnedRelease,
  pinnedReleasesPath,
  readPinnedReleases,
} from "./pinnedReleases.ts";

const MAX_ATTEMPTS = 2;
const STDERR_DETAIL_LIMIT = 2_000;

export type UnsavedReleases = Map<string, PinnedRelease>;

class ProviderPinError extends Schema.TaggedError<ProviderPinError>()("ProviderPinError", {
  message: Schema.String,
}) {}

/**
 * Hands each release that has stayed the latest for a day to `providerPinCommand`, and reports
 * whether that command owns automatic updates. Covers providers that are off in T3 Code. A release
 * that is due waits while `busy`. `unsaved` carries releases the store could not take back to the
 * next sweep.
 */
export const sweepPinnedProviders = Effect.fn("sweepPinnedProviders")(function* <E, R>(
  busy: Effect.Effect<boolean, E, R>,
  unsaved: UnsavedReleases,
) {
  const { getSettings } = yield* Settings.ServerSettingsService;
  const settings = yield* getSettings;
  const [program, ...args] = settings.providerPinCommand;
  if (program === undefined) return false;
  if (!settings.autoUpdateProviders || !settings.enableProviderUpdateChecks) return true;

  const filePath = yield* pinnedReleasesPath;
  const releases: Record<string, PinnedRelease> = {
    ...(yield* readPinnedReleases.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Provider pin releases are unreadable; starting over", {
          filePath,
          detail: error.message,
        }).pipe(Effect.as({})),
      ),
    )),
    ...Object.fromEntries(unsaved),
  };
  const save = Effect.suspend(() =>
    encodeReleases(releases).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.tap(() => Effect.sync(() => unsaved.clear())),
    ),
  );

  const recordFailure = (driver: ProviderDriverKind) =>
    Effect.suspend(() => {
      const attempted = releases[driver];
      if (attempted === undefined) return Effect.void;
      releases[driver] = { ...attempted, failed: true };
      return save;
    });

  const registry = yield* ProviderRegistry.ProviderRegistry;
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const providers = yield* registry.getProviders;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const manifest = yield* ModelManifest.ModelManifest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const pins = yield* makeProviderPins(runner);
  const isRejected = (driver: ProviderDriverKind, version: string) =>
    Effect.map(manifest.current, (current) => {
      const status = ModelManifest.providerCompatibility(current, driver, version)?.status;
      return status === "broken" || status === "unsupported";
    });
  const latestRelease = Effect.fn("latestPinnableRelease")(function* (
    driver: ProviderDriverKind,
    instances: ReadonlyArray<ServerProvider["instanceId"]>,
    fresh: boolean,
  ) {
    const capabilities = yield* Effect.forEach(instances, (instanceId) =>
      registry.getProviderMaintenanceCapabilitiesForInstance(instanceId, driver, { fresh }),
    );
    // The runtime T3 Code installed decides for its provider, whatever other instances run.
    const managed = capabilities.find(({ managedUpdate }) => managedUpdate !== undefined);
    if (managed?.latestRelease) return yield* managed.latestRelease;
    const lookup = !managed && pins.stackLookup(driver, settings.providerPinCommand);
    if (lookup) {
      const version = yield* lookup;
      return version === null ? null : { version, installable: true };
    }
    // Next comes what T3 Code can update; an instance it only reports on may name another channel.
    const updatable = managed ? [managed] : capabilities.filter(({ update }) => update !== null);
    // Before its first install, T3 Code's installer still picks the release over any report-only one.
    const installer = updatable.length
      ? undefined
      : capabilities.find((capability) => capability.latestRelease !== undefined);
    if (installer?.latestRelease) return yield* installer.latestRelease;
    // A known version can be the installed one, so only the installer's lookup names the channel's.
    for (const { latestVersion: known, ...live } of updatable.length ? updatable : capabilities) {
      const channel = known === undefined ? live : { ...live, latestVersion: null };
      const source = channel.refreshLatestVersionSource;
      if (source) yield* latestVersions.cached(source.key, Effect.as(source.run, null));
      yield* invalidateLatestProviderVersion(channel);
      const version = (yield* resolveLatestProviderVersion(channel))?.replace(/^v/, "");
      if (version !== undefined) return { version, installable: true };
    }
    return null;
  });
  const check = Effect.fn("checkPinnedProvider")(function* (driver: ProviderDriverKind) {
    const instances = providers
      .filter((provider) => provider.driver === driver)
      .map((provider) => provider.instanceId);
    const dueRelease = Effect.fn("duePinnedRelease")(function* (fresh: boolean) {
      const release = yield* latestRelease(driver, instances, fresh);
      if (release === null) return undefined;
      const { version, installable } = release;
      const now = yield* Clock.currentTimeMillis;
      const seen = releases[driver];
      const rejected = yield* isRejected(driver, version);
      if (rejected || seen?.version !== version) {
        if (installable && !rejected) {
          releases[driver] = { version, installAt: now + DAY_MS, attempts: 0 };
        } else {
          delete releases[driver];
        }
        yield* save;
        return undefined;
      }
      return !installable || now < seen.installAt || seen.attempts >= MAX_ATTEMPTS
        ? undefined
        : seen;
    });
    if (!(yield* dueRelease(false)) || (yield* busy)) return;
    const install = gate.update(
      instances,
      Effect.gen(function* () {
        // Either may have changed while this waited for another server or for sessions to close.
        const due = yield* dueRelease(true);
        if (!due || (yield* busy)) return;
        yield* registry.prepareUpdate(instances);
        // Saved first: installing a pin can restart this server.
        const now = yield* Clock.currentTimeMillis;
        let started = false;
        let unstarted: PinnedRelease = due;
        const result = yield* Effect.gen(function* () {
          releases[driver] = {
            ...due,
            installAt: now + DAY_MS,
            attempts: due.attempts + 1,
            failed: false,
          };
          yield* save;
          // Preparing and saving take time, so work can have started since the last check.
          if (yield* busy) return undefined;
          // Read last, so turning the command off stops it up to the moment it starts.
          const latest = yield* getSettings;
          if (
            !latest.autoUpdateProviders ||
            !latest.enableProviderUpdateChecks ||
            latest.providerPinCommand.join("\0") !== settings.providerPinCommand.join("\0")
          ) {
            return undefined;
          }
          return yield* runner.run({
            command: program,
            args: [...args, driver, due.version],
            timeout: PROVIDER_PIN_TIMEOUT,
            outputMode: "truncate",
            onSpawn: () => {
              started = true;
            },
          });
        }).pipe(
          Effect.tapError(() =>
            Effect.suspend(() => {
              if (started) return recordFailure(driver);
              unstarted = { ...due, failed: true };
              return Effect.void;
            }),
          ),
          // Only a command that starts uses up an attempt, even if this server stops first.
          Effect.onExit(() => {
            if (started) return Effect.void;
            releases[driver] = unstarted;
            unsaved.set(driver, unstarted);
            return save;
          }),
        );
        if (!result) return;
        const { code, stderr } = result;
        if (code !== 0) {
          yield* recordFailure(driver);
          return yield* new ProviderPinError({
            message: `${program} exited with ${code}: ${stderr.trim().slice(-STDERR_DETAIL_LIMIT)}`,
          });
        }
        releases[driver] = {
          ...due,
          installAt: now,
          attempts: MAX_ATTEMPTS,
          failed: false,
        };
        yield* save;
      }),
      { provider: driver, location: null },
    );
    yield* Effect.scoped(
      acquireMachineLock(providerUpdateLockKey(driver)).pipe(
        Effect.andThen(acquireMachineLock(PROVIDER_PIN_LOCK_KEY)),
        Effect.andThen(install),
      ),
    );
  });
  for (const driver of new Set(providers.map((provider) => provider.driver))) {
    yield* check(driver).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Provider pin update failed", { driver, cause }),
      ),
    );
  }
  return true;
});
