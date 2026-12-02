import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { DelegationSettings } from "../settings.ts";

const decodeSettings = Schema.decodeUnknownSync(DelegationSettings);

it("DelegationSettings preserves optional gitRepoWorktree booleans", () => {
  const profile = { model: "openai:test", checkout: "shared", deniedSkills: [] };
  const decode = (child: object) =>
    decodeSettings({ providerByVendor: {}, profiles: { child } }).profiles.child?.gitRepoWorktree;
  expect(decode(profile)).toBeUndefined();
  expect(decode({ ...profile, gitRepoWorktree: false })).toBe(false);
  expect(decode({ ...profile, gitRepoWorktree: true })).toBe(true);
  expect(() => decode({ ...profile, gitRepoWorktree: "true" })).toThrow();
});
