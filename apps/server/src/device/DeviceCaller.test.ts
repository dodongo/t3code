import { expect, it } from "@effect/vitest";
import { DeviceToolkit } from "@dotfiles/device/tools";
import type { Tool } from "effect/ai";
import { screenshotToolkit, standardToolkit } from "./standaloneMcp.ts";

import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./DeviceCaller.ts";

type Contract<T> =
  T extends Tool.Tool<infer Name, infer Config, infer _Requirements, infer Execution>
    ? {
        readonly name: Name;
        readonly execution: Execution;
        readonly parameters: Config["parameters"];
        readonly success: Config["success"];
        readonly failure: Config["failure"];
        readonly failureMode: Config["failureMode"];
      }
    : never;
type Contracts<Tools> = { readonly [Name in keyof Tools]: Contract<Tools[Name]> };
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type Served = typeof DeviceStandardToolkit.tools &
  typeof DeviceScreenshotToolkit.tools & {
    readonly device_screenshot: typeof DeviceScreenshotTool;
  };
type PackageContracts = Contracts<typeof DeviceToolkit.tools>;

const servesPackageContract: Equal<Contracts<Served>, PackageContracts> = true;
const stdioServesPackageContract: Equal<
  Contracts<typeof standardToolkit.tools & typeof screenshotToolkit.tools>,
  PackageContracts
> = true;
const mountsAreDisjoint: Equal<
  keyof typeof DeviceStandardToolkit.tools & keyof typeof DeviceScreenshotToolkit.tools,
  never
> = true;
type ToolsWithoutContract<T> = {
  readonly [Name in keyof T]: [T[Name]] extends [never] ? Name : never;
}[keyof T];
const everyToolHasAContract: Equal<ToolsWithoutContract<PackageContracts>, never> = true;

it("serves the device package's tool contract on the T3 Code mount", () => {
  expect([
    servesPackageContract,
    stdioServesPackageContract,
    mountsAreDisjoint,
    everyToolHasAContract,
  ]).toEqual([true, true, true, true]);
});
