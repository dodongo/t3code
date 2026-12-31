import * as NodeModule from "node:module";

import * as Fiber from "effect/Fiber";
import * as Supervisor from "effect/Supervisor";

/** Total delay of the real timers a test may let fire before it must use a simulated clock. */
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

/** Records real processes, ports, on-disk databases, worker threads and fired timers. */
export function watchRealResources(): Watcher {
  const holder = globalThis as { [installed]?: Watcher };
  if (holder[installed] !== undefined) return holder[installed];
  let use: RealUse = { resources: new Set(), waitedMs: 0 };

  const require = NodeModule.createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const net = require("node:net");
  const timers = require("node:timers");
  const timersPromises = require("node:timers/promises");
  const workerThreads = require("node:worker_threads");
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
  // A worker has its own database and process APIs, so its use is invisible from here.
  workerThreads.Worker = class extends workerThreads.Worker {
    constructor(...args: unknown[]) {
      super(...args);
      use.resources.add("a worker thread");
    }
  };

  const count = (owner: RealUse, delay: unknown) => {
    owner.waitedMs += Number(delay);
  };
  const { setTimeout: wait, setInterval: ticks } = timersPromises;
  timersPromises.setTimeout = async (delay?: number, ...args: unknown[]) => {
    const owner = use;
    const value = await wait(delay, ...args);
    if (Number(delay) > 0) count(owner, delay);
    return value;
  };
  timersPromises.setInterval = async function* (delay?: number, ...args: unknown[]) {
    const owner = use;
    for await (const value of ticks(delay, ...args)) {
      if (Number(delay) > 0) count(owner, delay);
      yield value;
    }
  };
  timersPromises.scheduler.wait = (delay: number, options?: unknown) =>
    timersPromises.setTimeout(delay, undefined, options);
  for (const method of ["setTimeout", "setInterval"]) {
    const original = timers[method];
    const watched = (callback: unknown, delay?: number, ...args: unknown[]) => {
      if (typeof callback !== "function" || !(Number(delay) > 0) || isTestClockWarning())
        return original(callback, delay, ...args);
      const owner = use;
      return original(function (this: unknown) {
        count(owner, delay);
        Reflect.apply(callback, this, args);
      }, delay);
    };
    timers[method] = Object.assign(watched, original);
    Reflect.set(globalThis, method, timers[method]);
  }
  NodeModule.syncBuiltinESMExports();

  return (holder[installed] = {
    start: () => (use = { resources: new Set(), waitedMs: 0 }),
    current: () => use,
    resume: (next) => {
      use = next;
    },
  });
}

/**
 * Gives each test in a file its own record. `endFile` checks every record again, because a timer
 * can fire after its own test ended, while a later test waits for it.
 */
export function trackTests(watcher: Watcher) {
  const fileUse = watcher.start();
  const ended: Array<readonly [name: string, use: RealUse]> = [];
  return {
    startTest: (task: { readonly name: string; readonly concurrent?: boolean | undefined }) => {
      if (task.concurrent)
        throw new Error(
          `${task.name} runs concurrently, so its real resources cannot be told apart. Run it serially, or tag the test { tags: ["real"] } to run it after landing.`,
        );
      watcher.start();
    },
    endTest: (name: string) => {
      const use = watcher.current();
      watcher.resume(fileUse);
      ended.push([name, use]);
      assertSimulated(name, use);
    },
    endFile: () => {
      assertSimulated("Setup shared by this file's tests", fileUse);
      for (const [name, use] of ended) assertSimulated(name, use);
    },
  };
}
