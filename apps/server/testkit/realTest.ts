import type { TestOptions } from "vite-plus/test";

/**
 * Tags a test that needs a real process, port, clock, browser or on-disk database, so it runs after
 * landing instead of before a push: `realTest(it.effect)("name", () => ...)`.
 */
export const realTest = <
  Register extends (name: string, self: never, options?: number | TestOptions) => void,
>(
  register: Register,
): Register =>
  ((name, self, options) =>
    register(name, self, {
      ...(typeof options === "number" ? { timeout: options } : options),
      tags: ["real"],
    })) as Register;
