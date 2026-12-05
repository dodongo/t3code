import { expect, it } from "@effect/vitest";
import { DeviceToolkit } from "@t3tools/device/tools";
import type { Tool } from "effect/ai";

import { DeviceScreenshotToolkit, DeviceStandardToolkit } from "./DeviceCaller.ts";

type Contract<T> =
  T extends Tool.Tool<infer Name, infer Config, infer _Requirements>
    ? {
        readonly name: Name;
        readonly parameters: Config["parameters"];
        readonly success: Config["success"];
        readonly failure: Config["failure"];
        readonly failureMode: Config["failureMode"];
      }
    : never;
type Contracts<Tools> = { readonly [Name in keyof Tools]: Contract<Tools[Name]> };
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const servesPackageContract: Equal<
  Contracts<typeof DeviceStandardToolkit.tools & typeof DeviceScreenshotToolkit.tools>,
  Contracts<typeof DeviceToolkit.tools>
> = true;

it("serves the device package's tool contract on the T3 Code mount", () => {
  expect(servesPackageContract).toBe(true);
});
