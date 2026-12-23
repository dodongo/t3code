import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";
import {
  invalidateLatestProviderVersion,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import {
  acquireMachineLock,
  providerUpdateLockKey,
} from "../provider/providerMaintenanceCommandCoordinator.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";

const DAY_MS = 86_400_000;
const MAX_ATTEMPTS = 2;
const STDERR_DETAIL_LIMIT = 2_000;

const Releases = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({ version: Schema.String, installAt: Schema.Number, attempts: Schema.Number }),
  ),
);

const encodeReleases = Schema.encodeEffect(Releases);
const decodeReleases = Schema.decodeEffect(Releases);

class ProviderPinError extends Schema.TaggedError<ProviderPinError>()("ProviderPinError", {
  message: Schema.String,
}) {}

/**
 * Hands each release that has stayed the latest for a day to `providerPinCommand`, and reports
 * whether that command owns automatic updates. Covers providers that are off in T3 Code. A release
 * that is due waits while `busy`.
 */
export const sweepPinnedProviders = Effect.fn("sweepPinnedProviders")(function* <E, R>(
  busy: Effect.Effect<boolean, E, R>,
) {
  const { getSettings } = yield* Settings.ServerSettingsService;
  const settings = yield* getSettings;
  const [program, ...args] = settings.providerPinCommand;
  if (program === undefined) return false;
  if (!settings.autoUpdateProviders || !settings.enableProviderUpdateChecks) return true;

  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = (yield* Path.Path).join(
    (yield* ServerConfig).stateDir,
    "provider-pin-releases.json",
  );
  const releases = {
    ...(yield* Effect.gen(function* () {
      if (!(yield* fileSystem.exists(filePath))) return {};
      return yield* decodeReleases(yield* fileSystem.readFileString(filePath));
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Provider pin releases are unreadable; starting over", {
          filePath,
          detail: error.message,
        }).pipe(Effect.as({})),
      ),
    )),
  };
  const save = Effect.suspend(() =>
    encodeReleases(releases).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
    ),
  );

  const registry = yield* ProviderRegistry.ProviderRegistry;
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const providers = yield* registry.getProviders;
  const manifest = yield* ModelManifest.ModelManifest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const isRejected = (driver: ProviderDriverKind, version: string) =>
    Effect.map(manifest.current, (current) => {
      const status = ModelManifest.providerCompatibility(current, driver, version)?.status;
      return status === "broken" || status === "unsupported";
    });
  const checked = new Set<ProviderDriverKind>();
  const check = Effect.fn("checkPinnedProvider")(function* ({
    driver,
    instanceId,
  }: Pick<ServerProvider, "driver" | "instanceId">) {
    const capabilities = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      driver,
    );
    // A known version can be the installed one, so only the installer's lookup names the channel's.
    const { latestVersion: known, ...live } = capabilities;
    const channel = known === undefined ? live : { ...live, latestVersion: null };
    const dueRelease = Effect.gen(function* () {
      yield* invalidateLatestProviderVersion(channel);
      const version = (yield* resolveLatestProviderVersion(channel))?.replace(/^v/, "");
      if (version === undefined) return undefined;
      checked.add(driver);

      if (yield* isRejected(driver, version)) {
        if (driver in releases) {
          delete releases[driver];
          yield* save;
        }
        return undefined;
      }
      const now = yield* Clock.currentTimeMillis;
      const seen = releases[driver];
      if (seen?.version !== version) {
        releases[driver] = { version, installAt: now + DAY_MS, attempts: 0 };
        yield* save;
        return undefined;
      }
      return now < seen.installAt || seen.attempts >= MAX_ATTEMPTS ? undefined : seen;
    });
    if (!(yield* dueRelease) || (yield* busy)) return;
    const instances = providers
      .filter((provider) => provider.driver === driver)
      .map((provider) => provider.instanceId);
    const install = gate.update(
      instances,
      Effect.gen(function* () {
        // Either may have changed while this waited for another server or for sessions to close.
        const due = yield* dueRelease;
        if (!due || (yield* busy)) return;
        yield* registry.prepareUpdate(instances);
        // Saved first: installing a pin can restart this server.
        const now = yield* Clock.currentTimeMillis;
        releases[driver] = { ...due, installAt: now + DAY_MS, attempts: due.attempts + 1 };
        yield* save;
        // Read last, so turning the command off stops it up to the moment it starts.
        const latest = yield* getSettings;
        if (
          !latest.autoUpdateProviders ||
          !latest.enableProviderUpdateChecks ||
          latest.providerPinCommand.join("\0") !== settings.providerPinCommand.join("\0")
        ) {
          releases[driver] = due;
          yield* save;
          return;
        }
        const { code, stderr } = yield* runner.run({
          command: program,
          args: [...args, driver, due.version],
          timeout: "30 minutes",
          outputMode: "truncate",
        });
        if (code !== 0) {
          return yield* new ProviderPinError({
            message: `${program} exited with ${code}: ${stderr.trim().slice(-STDERR_DETAIL_LIMIT)}`,
          });
        }
        releases[driver] = { ...due, installAt: now, attempts: MAX_ATTEMPTS };
        yield* save;
      }),
      { provider: driver, location: null },
    );
    yield* Effect.scoped(
      acquireMachineLock("provider-pin-command").pipe(
        Effect.andThen(acquireMachineLock(providerUpdateLockKey(driver))),
        Effect.andThen(install),
      ),
    );
  });
  for (const provider of providers) {
    if (checked.has(provider.driver)) continue;
    yield* check(provider).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Provider pin update failed", { driver: provider.driver, cause }),
      ),
    );
  }
  return true;
});
