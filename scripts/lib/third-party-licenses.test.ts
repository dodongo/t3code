// @effect-diagnostics nodeBuiltinImport:off - Tests exercise the Node filesystem build boundary.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { generateThirdPartyLicenseManifest } from "./third-party-licenses.js";

const tempDirectories: string[] = [];
const REPOSITORY_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
const DEVICE_TOOL_VERSIONS = JSON.parse(
  await NodeFSP.readFile(
    NodePath.join(REPOSITORY_ROOT, "packages/device/src/deviceToolVersions.json"),
    "utf8",
  ),
) as { readonly "agent-device": string; readonly "expo-device-hub": string };

async function writeJson(path: string, value: unknown): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
}

async function createFixture(): Promise<{
  readonly appManifest: string;
  readonly configFile: string;
  readonly dependencyRoot: string;
  readonly root: string;
}> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3code-licenses-"));
  tempDirectories.push(root);
  const appManifest = NodePath.join(root, "package.json");
  const dependencyRoot = NodePath.join(root, "node_modules", "demo-dependency");
  const configFile = NodePath.join(root, "third-party-licenses.config.json");

  await writeJson(appManifest, {
    name: "fixture-app",
    dependencies: { "demo-dependency": "1.2.3" },
  });
  await writeJson(NodePath.join(dependencyRoot, "package.json"), {
    name: "demo-dependency",
    version: "1.2.3",
    license: "MIT",
    main: "index.js",
    repository: "example/demo-dependency",
  });
  await NodeFSP.writeFile(NodePath.join(dependencyRoot, "index.js"), "export {};\n", "utf8");
  await NodeFSP.writeFile(
    NodePath.join(dependencyRoot, "LICENSE"),
    "Demo MIT license text\n",
    "utf8",
  );
  await NodeFSP.writeFile(NodePath.join(root, "asset-notice.txt"), "Asset notice text\n", "utf8");
  await writeJson(configFile, {
    customNotices: [
      {
        name: "demo-asset",
        license: "CC-BY-4.0",
        noticeFile: "asset-notice.txt",
        bundles: ["assets", "web"],
      },
    ],
    packageOverrides: [],
  });
  return { appManifest, configFile, dependencyRoot, root };
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => NodeFSP.rm(directory, { force: true, recursive: true })),
  );
});

describe("third-party license generation", () => {
  it.each(["web", "mobile"])(
    "uses installer pins for device tool notices in the %s manifest",
    async (bundle) => {
      const fixture = await createFixture();
      await writeJson(fixture.configFile, {
        customNotices: [
          {
            name: "agent-device",
            license: "MIT",
            noticeFile: "asset-notice.txt",
            bundles: ["device-tools"],
            includeInBundles: ["web", "mobile"],
          },
          {
            name: "expo-device-hub",
            license: "MIT",
            noticeFile: "asset-notice.txt",
            version: "0.0.0",
            bundles: ["device-tools"],
            includeInBundles: ["web", "mobile"],
          },
          {
            name: "vendored-asset",
            license: "MIT",
            noticeFile: "asset-notice.txt",
            version: "1.2.3",
            bundles: ["web", "mobile"],
          },
        ],
      });

      const manifest = await generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        packageManifests: [{ bundle, path: fixture.appManifest }],
      });

      expect(manifest.entries.find((entry) => entry.name === "agent-device")).toMatchObject({
        version: DEVICE_TOOL_VERSIONS["agent-device"],
        bundles: ["device-tools"],
      });
      expect(manifest.entries.find((entry) => entry.name === "expo-device-hub")).toMatchObject({
        version: DEVICE_TOOL_VERSIONS["expo-device-hub"],
        bundles: ["device-tools"],
      });
      expect(manifest.entries.find((entry) => entry.name === "vendored-asset")?.version).toBe(
        "1.2.3",
      );
    },
  );

  it("collects production packages and custom asset notices", async () => {
    const fixture = await createFixture();
    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "web", path: fixture.appManifest }],
    });

    expect(manifest).toEqual({
      schemaVersion: 1,
      entries: [
        {
          bundles: ["assets", "web"],
          kind: "custom",
          license: "CC-BY-4.0",
          name: "demo-asset",
          noticeText: "Asset notice text",
          sourceUrl: null,
          version: null,
        },
        {
          bundles: ["web"],
          kind: "package",
          license: "MIT",
          name: "demo-dependency",
          noticeText: "Demo MIT license text",
          sourceUrl: "https://github.com/example/demo-dependency",
          version: "1.2.3",
        },
      ],
    });
  });

  it.each([
    {
      shape: "a JS entry next to its declarations",
      entry: {
        main: "./dist/index.mjs",
        exports: { ".": { types: "./dist/index.d.mts", import: "./dist/index.mjs" } },
      },
      indexFile: null,
    },
    { shape: "only a stylesheet", entry: { main: "", style: "dist/theme.css" }, indexFile: null },
    {
      shape: "only a react-native entry",
      entry: { main: "", "react-native": "lib/index.native.js" },
      indexFile: null,
    },
    { shape: "an index.js behind an empty main", entry: { main: "" }, indexFile: "index.js" },
    { shape: "an index.node addon and no main", entry: {}, indexFile: "index.node" },
  ])("keeps a package that declares types but ships $shape", async ({ entry, indexFile }) => {
    const fixture = await createFixture();
    await writeJson(NodePath.join(fixture.dependencyRoot, "package.json"), {
      name: "demo-dependency",
      version: "1.2.3",
      license: "MIT",
      types: "./dist/index.d.mts",
      ...entry,
      repository: "example/demo-dependency",
    });
    if (indexFile !== "index.js") {
      await NodeFSP.rm(NodePath.join(fixture.dependencyRoot, "index.js"));
    }
    if (indexFile !== null) {
      await NodeFSP.writeFile(NodePath.join(fixture.dependencyRoot, indexFile), "", "utf8");
    }

    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "web", path: fixture.appManifest }],
    });

    expect(manifest.entries.some((entry) => entry.name === "demo-dependency")).toBe(true);
  });

  it("fails when a production package has no distributable notice text", async () => {
    const fixture = await createFixture();
    await NodeFSP.rm(NodePath.join(fixture.dependencyRoot, "LICENSE"));

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow("does not include a license or notice file");
  });

  it("collects nested notices even when a package also has a root license", async () => {
    const fixture = await createFixture();
    await NodeFSP.mkdir(NodePath.join(fixture.dependencyRoot, "dist", "third-party"), {
      recursive: true,
    });
    await NodeFSP.mkdir(NodePath.join(fixture.dependencyRoot, "lib"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(fixture.dependencyRoot, "dist", "third-party", "NOTICE.txt"),
      "Nested notice\n",
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(fixture.dependencyRoot, "lib", "license_header.js"),
      "require('not-a-license');\n",
      "utf8",
    );

    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "web", path: fixture.appManifest }],
    });

    expect(manifest.entries.find((entry) => entry.name === "demo-dependency")?.noticeText).toBe(
      "dist/third-party/NOTICE.txt\n\nNested notice\n\n---\n\nLICENSE\n\nDemo MIT license text",
    );
  });
});
