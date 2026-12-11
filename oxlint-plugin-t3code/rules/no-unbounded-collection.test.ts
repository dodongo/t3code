import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-unbounded-collection");

describe("t3code/no-unbounded-collection", () => {
  rule.valid(
    "allows static top-level Map initialization",
    `
      const formats = new Map<string, number>();
      formats.set("a", 1);
      export const lookup = (k: string) => formats.get(k);
    `,
  );

  rule.valid(
    "allows module-level Map that prunes entries",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
      };
      export const drop = (k: string) => {
        cache.delete(k);
      };
    `,
  );

  rule.valid(
    "allows module-level Set bounded by size",
    `
      const seen = new Set<string>();
      export const mark = (k: string) => {
        if (seen.size > 100) seen.clear();
        seen.add(k);
      };
    `,
  );

  rule.valid(
    "allows function-local collections",
    `
      export const collect = (items: ReadonlyArray<string>) => {
        const seen = new Set<string>();
        for (const item of items) seen.add(item);
        return seen;
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map grown at runtime without cleanup",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
      };
    `,
  );

  rule.valid(
    "allows module-level Map guarded by a size comparison cap",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        if (cache.size >= 100) return;
        cache.set(k, v);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map whose only size use is a passive read/log",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        console.log(cache.size);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map read via Array.from without eviction",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        return Array.from(cache);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map iterated via for-of or spread without eviction",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        for (const [key] of cache) console.log(key);
        return [...cache];
      };
    `,
  );

  rule.valid(
    "allows module-level Map guarded by a size comparison cap",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        if (cache.size >= 100) return;
        cache.set(k, v);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map whose only size use is a passive read/log",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        console.log(cache.size);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map read via Array.from without eviction",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        return Array.from(cache);
      };
    `,
  );

  rule.invalid(
    "rejects module-level Map iterated via for-of or spread without eviction",
    `
      const cache = new Map<string, number>();
      export const put = (k: string, v: number) => {
        cache.set(k, v);
        for (const [key] of cache) console.log(key);
        return [...cache];
      };
    `,
  );

  rule.invalid(
    "rejects module-level Set grown at runtime without cleanup",
    `
      const seen = new Set<string>();
      export const mark = (k: string) => {
        seen.add(k);
      };
    `,
  );
});
