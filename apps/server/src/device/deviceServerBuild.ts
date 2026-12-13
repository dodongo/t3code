// oxlint-disable effecttsgo/node-builtin-import -- source runs hash their own device sources once at load.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import packageJson from "../../package.json" with { type: "json" };

declare const __T3CODE_BUILD_ID__: string | undefined;

export const sourceBuildId = (devicePackage: string) => {
  const directory = new URL(".", import.meta.url);
  const hash = NodeCrypto.createHash("sha256").update(devicePackage);
  for (const name of NodeFS.readdirSync(directory).toSorted()) {
    if (!name.endsWith(".ts") || name.includes(".test")) continue;
    hash.update(name).update(NodeFS.readFileSync(new URL(name, directory)));
  }
  return `source-${hash.digest("hex").slice(0, 16)}`;
};

/** Identifies the device server build, so T3 Code replaces a server from any other build. */
export const deviceServerBuild = `${packageJson.version}+${
  typeof __T3CODE_BUILD_ID__ === "string"
    ? __T3CODE_BUILD_ID__
    : sourceBuildId(packageJson.dependencies["@dotfiles/device"])
}`;
