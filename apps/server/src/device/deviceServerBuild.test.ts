import { expect, it } from "@effect/vitest";

import { sourceBuildId } from "./deviceServerBuild.ts";

it("sourceBuildId: changes when only the device package pin changes", () => {
  expect(sourceBuildId("github:example/dotfiles#a")).not.toBe(
    sourceBuildId("github:example/dotfiles#b"),
  );
});
