import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as Effect from "effect/Effect";

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /** undefined defers to npm; null means the installer could not determine the latest version. */
  readonly latestVersion?: string | null;
  /**
   * Deferred until update checks are enabled; `null` falls back to
   * `latestVersion`, then npm.
   */
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
  /**
   * Fetches the installer metadata `lookupLatestVersion` reads. It writes to the host, so only an
   * explicit update check runs it, once per `key` for lookups that share an installation. It fails
   * when that metadata may be out of date, but not when the user turned refreshes off.
   */
  readonly refreshLatestVersionSource?: {
    readonly key: string;
    /** The update lock of the installation `run` writes to. */
    readonly lockKey: string;
    readonly run: Effect.Effect<void, Error>;
  };
  /** Separates installer release channels that share an update command. */
  readonly latestVersionCacheKey?: string;
  /** Fail closed when the live version lookup cannot verify what an unpinned updater would install. */
  readonly requireVerifiedLatestVersion?: boolean;
  readonly compareVersions?: (current: string, latest: string) => number;
  /** Resolved executable path for advisories when no update command is proven. */
  readonly installPath?: string;
  /** Names the installation the launched command runs, alike across T3 servers and versions. */
  readonly commandPath?: string;
  /** Displayed for manual updates; never executed by T3 Code. */
  readonly manualCommand?: string;
  /** Updates a runtime T3 Code installed itself, used when there is no `update` command. */
  readonly managedUpdate?: ProviderMaintenanceManagedAction;
  /**
   * The release T3 Code's own installer would leave this host on and whether it can install it, set
   * before the first install too. Null when unreadable.
   */
  readonly latestRelease?: Effect.Effect<{
    readonly version: string;
    readonly installable: boolean;
  } | null>;
  /** True when no package manager or installer T3 Code knows claims the executable. */
  readonly unattributed?: boolean;
}

export interface ProviderMaintenanceManagedAction {
  readonly lockKey: string;
  /**
   * Completes once the new runtime is installed. `onProgress` takes each step's status line.
   * `canStart` is asked about the exact release right before its install starts; false fails the
   * run with nothing installed.
   */
  readonly run: (
    onProgress: (message: string) => Effect.Effect<void>,
    canStart?: (version: string | null) => Effect.Effect<boolean>,
  ) => Effect.Effect<void, Error>;
}

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  /** The provider's environment, including its PATH and custom home. */
  readonly env?: NodeJS.ProcessEnv;
}
