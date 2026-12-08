import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { optInCompactCodecRoots, wireShape } from "./wire-shape.test-support.ts";

const [, , tag] = process.argv;
if (!tag?.startsWith("mobile-ios-build/production/")) {
  throw new Error("Pass a locally fetched mobile iOS production tag");
}
const packageRoot = NodePath.resolve(import.meta.dir, "../../..");
const cwd = NodePath.resolve(packageRoot, "../..");
const run = (command, stdin) => {
  const result = Bun.spawnSync(command, { cwd, stdin, stderr: "inherit" });
  if (!result.success) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
  return result.stdout;
};
const commit = run(["git", "rev-parse", "--verify", `refs/tags/${tag}^{commit}`])
  .toString()
  .trim();
const tree = NodeFS.mkdtempSync(NodePath.join(packageRoot, ".mobile-compat."));
try {
  const archive = run([
    "git",
    "archive",
    commit,
    "packages/contracts/src",
    "apps/mobile",
    "packages/client-runtime/src",
  ]);
  run(["tar", "-xf", "-", "-C", tree], archive);

  const names = new Map();
  for (const directory of ["apps/mobile", "packages/client-runtime/src"]) {
    for (const entry of NodeFS.readdirSync(NodePath.join(tree, directory), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !/\.[cm]?tsx?$/.test(entry.name) || /\.test\./.test(entry.name))
        continue;
      const source = NodeFS.readFileSync(NodePath.join(entry.parentPath, entry.name), "utf8");
      for (const match of source.matchAll(
        /\bimport\s+(?:type\s+)?\{([^}]+)\}\s*from\s*["']@t3tools\/contracts(?:\/(\w+))?["']/g,
      )) {
        const module = match[2] ?? "index";
        const imports = names.get(module) ?? new Set();
        names.set(module, imports);
        for (const item of (match[1] ?? "").split(",")) {
          const name = item.trim().match(/^(?:type\s+)?(\w+)/)?.[1];
          if (name) imports.add(name);
        }
      }
    }
  }
  const schemas = {};
  const contracts = NodePath.join(tree, "packages/contracts/src");
  for (const [module, imports] of [...names].sort(([left], [right]) => left.localeCompare(right))) {
    const exports = await import(NodePath.join(contracts, `${module}.ts`));
    for (const name of [...imports].sort()) {
      const schema = exports[name];
      if (Schema.isSchema(schema)) schemas[`${module}.${name}`] = schema;
    }
  }
  const { WS_METHODS, WsRpcGroup } = await import(NodePath.join(contracts, "rpc.ts"));
  const shape = wireShape(WS_METHODS, WsRpcGroup.requests, schemas);
  const sourceModules = ["baseSchemas", "keybindings", "secretReference", "secretRequest"];
  const pinnedExports = {};
  for (const file of sourceModules) {
    pinnedExports[file] = Object.keys(await import(NodePath.join(contracts, `${file}.ts`))).sort();
  }
  const pinned = NodePath.join(import.meta.dir, "pinned");
  const writeWire = (file, { nodes, ...metadata }) => {
    const header = { release: { tag, commit }, ...metadata };
    const wire = `{
  ${Object.entries(header)
    .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
    .join(",\n  ")},
  "nodes": [
    ${nodes.map((node) => JSON.stringify(node)).join(",\n    ")}
  ]
}
`;
    const path = NodePath.join(tree, file);
    NodeFS.writeFileSync(path, wire);
    run([NodePath.join(cwd, "node_modules/.bin/vp"), "fmt", path]);
    return path;
  };
  const wirePath = writeWire("wire.json", { ...shape, sourceExports: pinnedExports });
  const { roots, nodes } = wireShape(
    WS_METHODS,
    WsRpcGroup.requests,
    schemas,
    optInCompactCodecRoots,
  );
  const compactWirePath = writeWire("compact-response-wire.json", { roots, nodes });
  for (const file of sourceModules) {
    const source = NodeFS.readFileSync(NodePath.join(contracts, `${file}.ts`), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(pinned, `${file}.ts`),
      `// T3 mobile iOS release ${tag} (${commit}).\n${source}`,
    );
  }
  const entry = NodePath.join(contracts, "mobile-response-codecs.ts");
  NodeFS.writeFileSync(
    entry,
    `
    import * as Schema from "effect/Schema";
    import * as Orchestration from "./orchestrationV2.ts";
    export const detail = Schema.toCodecJson(Orchestration.OrchestrationV2GetTurnItemResult);
    export const stream = Schema.toCodecJson(Orchestration.OrchestrationV2ThreadStreamItem);
    export const snapshot = Schema.toCodecJson(Orchestration.OrchestrationV2ThreadDetailSnapshot);
    export const history = Schema.toCodecJson(Orchestration.OrchestrationV2ThreadHistoryPage);
  `,
  );
  const bundle = NodePath.join(pinned, "response-codecs.json");
  const output = run([
    "bun",
    "build",
    entry,
    "--target=node",
    "--packages=external",
    "--minify-syntax",
    "--minify-identifiers",
  ]);
  const source = output.toString().replace(/^\/\/ .*\.mobile-compat\..*\n/gm, "");
  NodeFS.writeFileSync(bundle, JSON.stringify({ release: { tag, commit }, source }));
  run([NodePath.join(cwd, "node_modules/.bin/vp"), "fmt", bundle]);
  NodeFS.renameSync(wirePath, NodePath.join(pinned, "wire.json"));
  NodeFS.renameSync(compactWirePath, NodePath.join(pinned, "compact-response-wire.json"));
} finally {
  NodeFS.rmSync(tree, { recursive: true });
}
