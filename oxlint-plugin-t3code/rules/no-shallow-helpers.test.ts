import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-shallow-helpers");

describe("t3code/no-shallow-helpers", () => {
  rule.valid(
    "allows reused helper",
    `
      const twice = (x: number) => x * 2;
      export const a = twice(1);
      export const b = twice(2);
    `,
  );

  rule.valid(
    "allows exported helper",
    `
      export const twice = (x: number) => x * 2;
      export const a = twice(1);
    `,
  );

  rule.valid(
    "allows reused private method",
    `
      export class Box {
        #twice(x: number) { return x * 2; }
        a(x: number) { return this.#twice(x); }
        b(x: number) { return this.#twice(x); }
      }
    `,
  );

  rule.invalid(
    "rejects async whole-body thunk awaited by its enclosing function",
    `
      export async function outer(x: number) {
        const dispatch = async () => {
          if (x > 1) return 1;
          if (x > 2) return 2;
          return 0;
        };
        return await dispatch();
      }
    `,
  );

  rule.invalid(
    "rejects generator whole-body thunk yielded by its enclosing function",
    `
      export function* outer(x: number) {
        const dispatch = function* () {
          if (x > 1) return 1;
          if (x > 2) return 2;
          return 0;
        };
        return yield* dispatch();
      }
    `,
  );

  rule.invalid(
    "rejects shallow single-caller private helper",
    `
      const twice = (x: number) => x * 2;
      export const a = (x: number) => twice(x) + 1;
    `,
  );

  rule.invalid(
    "rejects shallow single-caller private #method",
    `
      export class Box {
        #twice(x: number) { return x * 2; }
        run(x: number) { return this.#twice(x) + 1; }
      }
    `,
  );

  rule.invalid(
    "rejects mechanical whole-body zero-arg nested thunk",
    `
      export function outer(x: number) {
        const dispatch = () => {
          if (x > 1) return 1;
          if (x > 2) return 2;
          return 0;
        };
        return dispatch();
      }
    `,
  );
});
