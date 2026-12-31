// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Watches the Node APIs that reach real resources.
import * as NodeModule from "node:module";

import * as Fiber from "effect/Fiber";
import * as Supervisor from "effect/Supervisor";

/** Real timers a test may wait on before it must use a simulated clock. */
export const realWaitLimitMs = 100;

/** The real resources one test, or one file outside its tests, has used. */
export interface RealUse {
  readonly resources: Set<string>;
  waitedMs: number;
}

interface Watcher {
  readonly start: () => RealUse;
  readonly current: () => RealUse;
  readonly resume: (use: RealUse) => void;
}

/** T3 runs this once per worker to find Git, so whichever test comes first would be blamed. */
const cachedHostLookup = "xcode-select";

/** TestClock's own warning timer fires in any test that runs for a second, however simulated. */
const isTestClockWarning = () => {
  const services = Fiber.getCurrent()?.context.mapUnsafe;
  return (
    services?.has(Supervisor.Supervisor.key) === true &&
    services.get(Supervisor.Supervisor.key) === undefined
  );
};

const installed = Symbol.for("t3.fork.realResourceGuard");

/** Fails a test that used a real resource without the `real` tag. */
export function assertSimulated(name: string, use: RealUse): void {
  const used = [...use.resources];
  if (use.waitedMs >= realWaitLimitMs) used.push(`${use.waitedMs} ms of real timers`);
  if (used.length === 0) return;
  throw new Error(
    `${name} used ${used.join(", ")}. Simulate it, or tag the test { tags: ["real"] } to run it after landing.`,
  );
}

/** Records real processes, listening ports, on-disk databases and elapsed timers in this worker. */
export function watchRealResources(): Watcher {
  const holder = globalThis as { [installed]?: Watcher };
  if (holder[installed] !== undefined) return holder[installed];
  let use: RealUse = { resources: new Set(), waitedMs: 0 };

  const require = NodeModule.createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const net = require("node:net");
  const sqlite = process.getBuiltinModule("node:sqlite");
  const processName = (file: unknown, args: readonly unknown[] = []) => {
    const program = String(file).split("/").at(-1);
    return program === cachedHostLookup
      ? null
      : `process ${[program, ...args].join(" ").slice(0, 120)}`;
  };

  const watch = (
    target: any,
    method: string,
    describe: (self: any, args: any[]) => string | null,
  ) => {
    const original = target[method];
    target[method] = function (this: unknown, ...args: unknown[]) {
      const resource = describe(this, args);
      if (resource !== null) use.resources.add(resource);
      return Reflect.apply(original, this, args);
    };
  };
  watch(childProcess.ChildProcess.prototype, "spawn", (_, [options]) =>
    processName(options?.file, options?.args?.slice(1)),
  );
  for (const method of ["spawnSync", "execFileSync", "execSync"])
    watch(childProcess, method, (_, [file, args]) =>
      processName(file, Array.isArray(args) ? args : []),
    );
  watch(net.Server.prototype, "listen", () => "a listening port");
  for (const method of ["exec", "prepare"])
    watch(sqlite.DatabaseSync.prototype, method, (database) =>
      database.isOpen && database.location() ? "an on-disk database" : null,
    );
  NodeModule.syncBuiltinESMExports();

  const setTimer = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((callback: unknown, delay?: number, ...args: unknown[]) => {
    if (typeof callback !== "function" || !(Number(delay) > 0) || isTestClockWarning())
      return Reflect.apply(setTimer, globalThis, [callback, delay, ...args]);
    const owner = use;
    return setTimer(() => {
      owner.waitedMs += Number(delay);
      Reflect.apply(callback, undefined, args);
    }, delay);
  }, setTimer) as typeof globalThis.setTimeout;

  return (holder[installed] = {
    start: () => (use = { resources: new Set(), waitedMs: 0 }),
    current: () => use,
    resume: (next) => {
      use = next;
    },
  });
}
