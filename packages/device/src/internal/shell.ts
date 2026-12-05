// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HostProcess from "./HostProcess.ts";
import * as Context from "effect/Context";
const routineSpan = { "t3.trace.routine": true } as const;
const WINDOWS_PATH_DELIMITER = ";";
const POSIX_PATH_DELIMITER = ":";

function canExecuteFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface CommandAvailabilityOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
}

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

// Escape dynamic arguments for both cmd.exe and the target's CommandLineToArgvW parsing.
function escapeWindowsShellArg(arg: string): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  // Double up trailing backslashes so the closing quote is not escaped away.
  escaped = escaped.replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

export interface ResolvedSpawnCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
}

export type SpawnExecutableResolver = (
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) => string | undefined | Promise<string | undefined>;

async function resolveSpawnExecutableWithNode(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const candidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );
  const isExecutable = async (candidate: string) => {
    try {
      if (!(await NodeFS.promises.stat(candidate)).isFile()) return false;
      if (platform === "win32") {
        return windowsPathExtensions.includes(path.extname(candidate).toUpperCase());
      }
      await NodeFS.promises.access(candidate, NodeFS.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (command.includes("/") || command.includes("\\")) {
    for (const candidate of candidates) {
      if (await isExecutable(candidate)) return candidate;
    }
    return undefined;
  }

  const pathValue = readEnvPath(env) ?? "";
  for (const pathEntry of pathValue.split(pathDelimiterForPlatform(platform))) {
    // A raw empty component of a nonempty POSIX PATH is the current directory.
    const emptyComponent = pathEntry === "" && pathValue !== "" && platform !== "win32";
    const normalizedPathEntry = emptyComponent ? "." : normalizePathEntry(pathEntry, platform);
    if (normalizedPathEntry.length === 0) continue;
    const names =
      platform === "win32"
        ? await listResolverPathDirectory(normalizedPathEntry, path.isAbsolute)
        : undefined;
    for (const candidate of candidates) {
      if (isAbsentFromListing(names, candidate)) continue;
      const candidatePath = path.join(normalizedPathEntry, candidate);
      // Anchored before the probe: callers may launch it from another cwd or through a wrapper,
      // and the cwd can change while the probe waits.
      let probePath = candidatePath;
      if (emptyComponent) {
        try {
          probePath = path.resolve(candidatePath);
        } catch {
          continue;
        }
      }
      if (await isExecutable(probePath)) return probePath;
    }
  }
  return undefined;
}

const SpawnExecutableResolution = Context.Reference<SpawnExecutableResolver>(
  "@t3tools/device/internal/shell/SpawnExecutableResolution",
  {
    defaultValue: () => resolveSpawnExecutableWithNode,
  },
);

// POSIX PATH entries are literal: whitespace and quotes are part of the directory name.
function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.trim().replace(/^"+|"+$/g, "") : entry;
}

function pathDelimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === "win32" ? WINDOWS_PATH_DELIMITER : POSIX_PATH_DELIMITER;
}

function readEnvPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.PATH ?? env.Path ?? env.path;
}

function resolvePathEnvironmentVariable(env: NodeJS.ProcessEnv): string {
  return readEnvPath(env) ?? "";
}

function resolveWindowsPathExtensions(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const rawValue =
    env.PATHEXT ??
    Object.entries(env).find(
      ([key, value]) => key.toUpperCase() === "PATHEXT" && value !== undefined,
    )?.[1];
  const fallback = [".COM", ".EXE", ".BAT", ".CMD"];
  if (!rawValue) return fallback;

  const parsed: string[] = [];
  for (const entry of rawValue.split(";")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    parsed.push(trimmed.startsWith(".") ? trimmed.toUpperCase() : `.${trimmed.toUpperCase()}`);
  }
  return parsed.length > 0 ? Array.from(new Set(parsed)) : fallback;
}

function resolveCommandCandidates(
  command: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  extname: (path: string) => string,
): ReadonlyArray<string> {
  if (platform !== "win32") return [command];
  const extension = extname(command);
  const normalizedExtension = extension.toUpperCase();

  if (extension.length > 0 && windowsPathExtensions.includes(normalizedExtension)) {
    const commandWithoutExtension = command.slice(0, -extension.length);
    return Array.from(
      new Set([
        command,
        `${commandWithoutExtension}${normalizedExtension}`,
        `${commandWithoutExtension}${normalizedExtension.toLowerCase()}`,
      ]),
    );
  }

  const candidates: string[] = [];
  for (const candidateExtension of windowsPathExtensions) {
    candidates.push(`${command}${candidateExtension}`);
    candidates.push(`${command}${candidateExtension.toLowerCase()}`);
  }
  return Array.from(new Set(candidates));
}

// Explicit paths bypass the cache for new installs; cached misses can otherwise hide binaries for 30 seconds.
const COMMAND_RESOLUTION_CACHE_TTL_NANOS = 30_000_000_000n;
const COMMAND_RESOLUTION_CACHE_MAX_ENTRIES = 512;
const COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR = String.fromCharCode(0);

interface CommandResolutionCacheEntry {
  readonly resolvedPath: string | null;
  readonly expiresAtNanos: bigint;
}

export const CommandResolutionCache = Context.Reference<Map<string, CommandResolutionCacheEntry>>(
  "@t3tools/device/internal/shell/CommandResolutionCache",
  {
    defaultValue: () => new Map(),
  },
);

interface PathDirectoryListing {
  readonly modified: number | null | undefined;
  /** Lowercased entry names; undefined when the directory cannot be listed. */
  readonly names: ReadonlySet<string> | undefined;
  readonly reusable: boolean;
}

const PATH_DIRECTORY_LISTINGS_MAX_ENTRIES = 1024;
// A directory changed within a coarse filesystem's timestamp step (FAT: 2 s) can change again
// without moving its mtime, so its listing serves the lookups waiting on it but is not kept.
const PATH_DIRECTORY_SETTLE_MS = 2_000;
const NO_DIRECTORY_NAMES: ReadonlySet<string> = new Set();

// A listing only speaks for names Windows matches by ASCII case folding. It omits 8.3 aliases
// (`~`), Windows trims a trailing dot, and other characters fold differently than in JS.
const LISTED_NAME_PATTERN = /^[\w.+-]*[\w+-]$/;

function isAbsentFromListing(names: ReadonlySet<string> | undefined, candidate: string): boolean {
  return (
    names !== undefined &&
    LISTED_NAME_PATTERN.test(candidate) &&
    !names.has(candidate.toLowerCase())
  );
}

// The listing must start after the mtime's timestamp step has passed, and a relative entry
// names another directory once the working directory changes.
function isReusableListing(
  directory: string,
  modified: number,
  listedAtMs: number,
  isAbsolute: (path: string) => boolean,
): boolean {
  return isAbsolute(directory) && listedAtMs - modified >= PATH_DIRECTORY_SETTLE_MS;
}

const directoryMtime = (directory: string) =>
  FileSystem.FileSystem.use((fileSystem) => fileSystem.stat(directory)).pipe(
    Effect.map((info) =>
      info.type === "Directory" ? Option.getOrUndefined(info.mtime)?.getTime() : undefined,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : undefined)),
  );

// Timestamp before reading so concurrent additions change the next mtime check; missing listings fall back to direct probes.
const listPathDirectory = Effect.fnUntraced(function* (
  directory: string,
): Effect.fn.Return<PathDirectoryListing, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const modified = yield* directoryMtime(directory);
  if (modified === null) {
    return { modified, names: NO_DIRECTORY_NAMES, reusable: path.isAbsolute(directory) };
  }
  if (modified === undefined) return { modified, names: undefined, reusable: false };
  const listedAtMs = yield* Clock.currentTimeMillis;
  const entries = yield* FileSystem.FileSystem.use((fileSystem) =>
    fileSystem.readDirectory(directory),
  ).pipe(Effect.orElseSucceed(() => undefined));
  return {
    modified,
    names: entries && new Set(entries.map((entry) => entry.toLowerCase())),
    reusable:
      entries !== undefined && isReusableListing(directory, modified, listedAtMs, path.isAbsolute),
  };
});

const makePathDirectoryListings = Cache.makeWith(listPathDirectory, {
  capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
  timeToLive: (exit) =>
    Exit.isSuccess(exit) && exit.value.reusable ? Duration.infinity : Duration.zero,
  requireServicesAt: "lookup",
});

/** Windows PATH directory listings for the process; each use rechecks the directory's mtime. */
const PathDirectoryListings = Context.Reference(
  "@t3tools/device/internal/shell/PathDirectoryListings",
  { defaultValue: () => Effect.runSync(makePathDirectoryListings) },
);

const resolverPathDirectoryListings = new Map<
  string,
  { readonly modified: number; readonly names: ReadonlySet<string> }
>();

// The spawn resolver's counterpart of `PathDirectoryListings`, under the same rules.
async function listResolverPathDirectory(
  directory: string,
  isAbsolute: (path: string) => boolean,
): Promise<ReadonlySet<string> | undefined> {
  let modified: number;
  try {
    const stats = await NodeFS.promises.stat(directory);
    if (!stats.isDirectory()) return undefined;
    modified = stats.mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? NO_DIRECTORY_NAMES : undefined;
  }
  const cached = resolverPathDirectoryListings.get(directory);
  if (cached?.modified === modified) return cached.names;
  resolverPathDirectoryListings.delete(directory);
  // This resolver runs outside Effect, so it has no Clock to read.
  // @effect-diagnostics-next-line globalDate:off
  const listedAtMs = Date.now();
  let names: ReadonlySet<string>;
  try {
    names = new Set((await NodeFS.promises.readdir(directory)).map((entry) => entry.toLowerCase()));
  } catch {
    return undefined;
  }
  if (isReusableListing(directory, modified, listedAtMs, isAbsolute)) {
    if (resolverPathDirectoryListings.size >= PATH_DIRECTORY_LISTINGS_MAX_ENTRIES) {
      const oldest = resolverPathDirectoryListings.keys().next().value;
      if (oldest !== undefined) resolverPathDirectoryListings.delete(oldest);
    }
    resolverPathDirectoryListings.set(directory, { modified, names });
  }
  return names;
}

// An injected resolver or locator may answer differently for the same search, so its
// entries are kept apart from every other resolver's.
let spawnResolverCacheIdCount = 0;
const spawnResolverCacheIds = new WeakMap<SpawnExecutableResolver | XcodeGitLocator, number>();
function spawnResolverCacheId(resolver: SpawnExecutableResolver | XcodeGitLocator): number {
  const known = spawnResolverCacheIds.get(resolver);
  if (known !== undefined) return known;
  const id = spawnResolverCacheIdCount++;
  spawnResolverCacheIds.set(resolver, id);
  return id;
}

function cacheCommandResolution(
  cache: Map<string, CommandResolutionCacheEntry>,
  cacheKey: string,
  resolvedPath: string | null,
  nowNanos: bigint,
): void {
  if (cache.size >= COMMAND_RESOLUTION_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(cacheKey, {
    resolvedPath,
    expiresAtNanos: nowNanos + COMMAND_RESOLUTION_CACHE_TTL_NANOS,
  });
}

const isExecutableFile = Effect.fnUntraced(function* (
  filePath: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File") return false;

  if (platform === "win32") {
    const extension = path.extname(filePath);
    if (extension.length === 0) return false;
    return windowsPathExtensions.includes(extension.toUpperCase());
  }

  return canExecuteFile(filePath);
});

// Keep case variants: Windows can make PATH directories case-sensitive.
function pathEntriesForPlatform(pathValue: string, platform: NodeJS.Platform): string[] {
  const pathEntries: string[] = [];
  const seenPathEntries = new Set<string>();
  for (const entry of pathValue.split(pathDelimiterForPlatform(platform))) {
    // A raw empty component of a nonempty POSIX PATH is the current directory.
    const pathEntry =
      entry === "" && pathValue !== "" && platform !== "win32"
        ? "."
        : normalizePathEntry(entry, platform);
    if (pathEntry.length === 0 || seenPathEntries.has(pathEntry)) continue;

    seenPathEntries.add(pathEntry);
    pathEntries.push(pathEntry);
  }
  return pathEntries;
}

// Relative POSIX PATH entries resolve against the working directory, so caches keyed by them include it.
// null: a relative entry is present but the working directory cannot be read, so nothing is cached.
function pathSearchCwd(pathValue: string, platform: NodeJS.Platform): string | null | undefined {
  if (platform === "win32") return undefined;
  if (
    pathEntriesForPlatform(pathValue, platform).every((entry) => NodePath.posix.isAbsolute(entry))
  ) {
    return undefined;
  }
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

// Called within the traced command resolvers.
const findOnPath = Effect.fnUntraced(function* (
  pathValue: string,
  commandCandidates: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  isLast: (match: string) => boolean,
  // The caller's snapshot, so a cache key and the search it stores agree on the directory.
  cwd: string | null | undefined,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const pathEntries = pathEntriesForPlatform(pathValue, platform);

  // A match through an empty component is anchored: callers may launch it from another cwd or
  // through a wrapper. A literal "." keeps its relative spelling; the first of the two wins, as
  // in the deduplicated walk.
  const anchorsCwd =
    typeof cwd === "string" &&
    pathValue
      .split(pathDelimiterForPlatform(platform))
      .find((entry) => entry === "" || entry === ".") === "";

  // Only Windows multiplies the candidates per directory; elsewhere a listing saves no probe.
  const listings = platform === "win32" ? yield* PathDirectoryListings : undefined;
  const matches: string[] = [];
  for (const pathEntry of pathEntries) {
    let listing = listings && (yield* Cache.get(listings, pathEntry));
    if (listings && listing?.names && listing.modified !== (yield* directoryMtime(pathEntry))) {
      yield* Cache.invalidate(listings, pathEntry);
      listing = yield* Cache.get(listings, pathEntry);
    }
    for (const candidate of commandCandidates) {
      if (isAbsentFromListing(listing?.names, candidate)) continue;
      // Probe what is returned: other relative entries stay relative, since the cached cwd
      // spelling goes stale when the directory is renamed.
      const match =
        anchorsCwd && pathEntry === "."
          ? path.join(cwd, candidate)
          : path.join(pathEntry, candidate);
      if (yield* isExecutableFile(match, platform, windowsPathExtensions)) {
        matches.push(match);
        if (isLast(match)) return matches;
        break;
      }
    }
  }
  return matches;
});

const resolveCommandPathForPlatform = Effect.fn("shell.resolveCommandPathForPlatform", {
  attributes: routineSpan,
})(function* (
  command: string,
  options: CommandAvailabilityOptions & { readonly platform: NodeJS.Platform },
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const platform = options.platform;
  const env = options.env ?? process.env;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const commandCandidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );

  if (command.includes("/") || command.includes("\\")) {
    for (const candidate of commandCandidates) {
      if (yield* isExecutableFile(candidate, platform, windowsPathExtensions)) {
        return candidate;
      }
    }
    return null;
  }

  const pathValue = resolvePathEnvironmentVariable(env);
  if (pathValue.length === 0) {
    return null;
  }

  const cwd = pathSearchCwd(pathValue, platform);
  const cacheKey = [
    platform,
    pathValue,
    windowsPathExtensions.join(";"),
    command,
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cache = yield* CommandResolutionCache;
  const nowNanos = yield* Clock.monotonicTimeNanos;
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    return cached.resolvedPath;
  }

  const [resolvedPath = null] = yield* findOnPath(
    pathValue,
    commandCandidates,
    platform,
    windowsPathExtensions,
    () => true,
    cwd,
  );
  if (cwd !== null) cacheCommandResolution(cache, cacheKey, resolvedPath, nowNanos);
  return resolvedPath;
});

export const resolveCommandPath = Effect.fn("shell.resolveCommandPath", {
  attributes: routineSpan,
})(function* (command: string, options: CommandAvailabilityOptions = {}) {
  return yield* resolveCommandPathForPlatform(command, {
    env: options.env ?? (yield* HostProcess.Environment),
    platform: yield* HostProcess.Platform,
  });
});

// Git 2.56 x64 uses ucrt64; ARM64 uses clangarm64; older x64/32-bit builds use mingw64/mingw32.
const GIT_FOR_WINDOWS_BUILDS = ["ucrt64", "clangarm64", "mingw64", "mingw32"] as const;

function isFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Bypass the launcher's extra process and kernel-token leak. Retain it when MSYSTEM is set, or git.exe omits hook/helper PATH entries. */
function preferGitForWindowsBinary(
  executable: string,
  env: NodeJS.ProcessEnv,
  isFile: (filePath: string) => boolean = isFileSync,
): string {
  if (env.MSYSTEM) return executable;
  const path = NodePath.win32;
  if (path.basename(executable).toLowerCase() !== "git.exe") return executable;
  const launcherDirectory = path.dirname(executable);
  const launcherFolder = path.basename(launcherDirectory).toLowerCase();
  if (launcherFolder !== "cmd" && launcherFolder !== "bin") return executable;
  const installRoot = path.dirname(launcherDirectory);
  for (const build of GIT_FOR_WINDOWS_BUILDS) {
    const candidate = path.join(installRoot, build, "bin", "git.exe");
    if (isFile(candidate)) return candidate;
  }
  return executable;
}

// npm cmd-shim format for native executables.
const NPM_EXECUTABLE_SHIM_PREFIX = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
];
const NPM_EXECUTABLE_SHIM_RUN = /^"%dp0%\\([^"%]+\.exe)" +%\*$/;

function readFileSyncOrUndefined(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/** Resolve shims that only launch native executables so direct spawning keeps them in libuv's kill-on-close job. */
function npmShimExecutable(
  shimPath: string,
  readFile: (filePath: string) => string | undefined = readFileSyncOrUndefined,
  isFile: (filePath: string) => boolean = isFileSync,
): string | undefined {
  const path = NodePath.win32;
  if (path.extname(shimPath).toLowerCase() !== ".cmd") return undefined;
  // Match exactly because preserved SET whitespace can select a different file.
  const lines = readFile(shimPath)
    ?.split(/\r?\n/)
    .filter((line) => line.length > 0);
  if (lines?.length !== NPM_EXECUTABLE_SHIM_PREFIX.length + 1) return undefined;
  if (NPM_EXECUTABLE_SHIM_PREFIX.some((expected, index) => lines[index] !== expected)) {
    return undefined;
  }
  const target = NPM_EXECUTABLE_SHIM_RUN.exec(lines.at(-1)!)?.[1];
  if (target === undefined) return undefined;
  const executable = path.join(path.dirname(shimPath), target);
  return isFile(executable) ? executable : undefined;
}

export type XcodeGitLocator = (env: NodeJS.ProcessEnv) => string | undefined;

// xcrun honors DEVELOPER_DIR and the `xcode-select` choice, as the shim does.
function locateXcodeGitWithXcrun(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const located = NodeChildProcess.execFileSync("/usr/bin/xcrun", ["--find", "git"], {
      encoding: "utf8",
      env,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return NodePath.isAbsolute(located) ? located : undefined;
  } catch {
    return undefined;
  }
}

const XcodeGitLocation = Context.Reference<XcodeGitLocator>(
  "@t3tools/device/internal/shell/XcodeGitLocation",
  { defaultValue: () => locateXcodeGitWithXcrun },
);

const MACOS_GIT_SHIM = "/usr/bin/git";

/**
 * Skip the xcrun shim's per-spawn lookup only when git resolves to /usr/bin/git.
 * User-selected git on PATH still wins, children keep PATH, and lookup failures use `git`.
 */
const resolveMacosGit = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  resolveExecutable: SpawnExecutableResolver,
) {
  const locateXcodeGit = yield* XcodeGitLocation;
  const cache = yield* CommandResolutionCache;
  const pathValue = resolvePathEnvironmentVariable(env);
  const nowNanos = yield* Clock.currentTimeNanos;
  // Read after the clock, so the lookup below starts in the directory the key names.
  const cwd = pathSearchCwd(pathValue, "darwin");
  const cacheKey = [
    "xcode-git",
    String(spawnResolverCacheId(resolveExecutable)),
    String(spawnResolverCacheId(locateXcodeGit)),
    pathValue,
    env.DEVELOPER_DIR ?? "",
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  // An Xcode update or removal deletes the binary; look again instead of failing the spawn.
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    const cachedPath = cached.resolvedPath;
    if (
      cachedPath === null ||
      (yield* Effect.promise(async () => resolveExecutable(cachedPath, "darwin", env))) !==
        undefined
    ) {
      return cachedPath ?? "git";
    }
  }
  const pathGit = yield* Effect.promise(async () => resolveExecutable("git", "darwin", env));
  const located = pathGit === MACOS_GIT_SHIM ? locateXcodeGit(env) : undefined;
  const realGit =
    located !== undefined &&
    (yield* Effect.promise(async () => resolveExecutable(located, "darwin", env))) !== undefined
      ? located
      : // A match anchored to the cwd came through an empty PATH entry, which a child would search
        // again from its own cwd; launch the file that was checked instead of bare `git`.
        typeof cwd === "string" && pathGit === NodePath.posix.join(cwd, "git")
        ? pathGit
        : null;
  // The lookups above await and the cwd can move meanwhile; cache only what the key's cwd found.
  if (cwd !== null && pathSearchCwd(pathValue, "darwin") === cwd) {
    cacheCommandResolution(cache, cacheKey, realGit, nowNanos);
  }
  return realGit ?? "git";
});

export interface SpawnCommandOptions extends CommandAvailabilityOptions {
  /** Bypass npm cmd-shims; see npmShimExecutable for process-lifetime semantics. */
  readonly bypassNpmShim?: boolean;
}

export const resolveSpawnCommand = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnCommandOptions = {},
): Effect.fn.Return<ResolvedSpawnCommand> {
  const platform = yield* HostProcess.Platform;
  const isMacosGit = platform === "darwin" && command === "git";
  if (platform !== "win32" && !isMacosGit) {
    return { command, args: [...args], shell: false };
  }

  const hostEnvironment = yield* HostProcess.Environment;
  const env =
    options.env === undefined
      ? hostEnvironment
      : options.extendEnv
        ? { ...hostEnvironment, ...options.env }
        : options.env;
  const resolveExecutable = yield* SpawnExecutableResolution;
  if (isMacosGit) {
    return {
      command: yield* resolveMacosGit(env, resolveExecutable),
      args: [...args],
      shell: false,
    };
  }
  // Cache successful PATH lookups. Explicit paths and misses stay uncached so
  // newly installed executables are discoverable immediately.
  const explicitPath = command.includes("/") || command.includes("\\");
  const cache = yield* CommandResolutionCache;
  const cacheKey = [
    "spawn",
    String(spawnResolverCacheId(resolveExecutable)),
    platform,
    resolvePathEnvironmentVariable(env),
    resolveWindowsPathExtensions(env).join(";"),
    env.MSYSTEM ? "msystem" : "",
    command,
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const nowNanos = yield* Clock.currentTimeNanos;
  const cached = explicitPath ? undefined : cache.get(cacheKey);
  let resolvedExecutable: string | null;
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    resolvedExecutable = cached.resolvedPath;
  } else {
    const found = yield* Effect.promise(async () => resolveExecutable(command, platform, env));
    resolvedExecutable = found === undefined ? null : preferGitForWindowsBinary(found, env);
    if (!explicitPath && resolvedExecutable !== null) {
      cacheCommandResolution(cache, cacheKey, resolvedExecutable, nowNanos);
    }
  }
  const resolvedCommand = resolvedExecutable ?? command;
  const extension = NodePath.win32.extname(resolvedCommand).toLowerCase();
  if (extension !== ".cmd" && extension !== ".bat") {
    return { command: resolvedCommand, args: [...args], shell: false };
  }
  const shimExecutable = options.bypassNpmShim ? npmShimExecutable(resolvedCommand) : undefined;
  if (shimExecutable !== undefined) {
    return { command: shimExecutable, args: [...args], shell: false };
  }

  // Build the escaped command line without separate args to avoid Node DEP0190 with shell:true.
  return {
    command: [resolvedCommand, ...args].map(escapeWindowsShellArg).join(" "),
    args: [],
    shell: true,
  };
});

export const isCommandAvailable = Effect.fn("shell.isCommandAvailable")(function* (
  command: string,
  options: CommandAvailabilityOptions = {},
) {
  return (yield* resolveCommandPath(command, options)) !== null;
});
