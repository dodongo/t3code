import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Representation from "effect/SchemaRepresentation";
import { wireShape } from "./wire-shape.test-support.ts";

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
  const orchestration = await import(NodePath.join(contracts, "orchestrationV2.ts"));
  const secretCard = orchestration.OrchestrationV2TurnItemJson.members.find(
    (schema) =>
      schema.ast._tag === "Objects" &&
      schema.ast.propertySignatures.some(
        ({ name, type }) =>
          name === "type" && type._tag === "Literal" && type.literal === "secret_request",
      ),
  );
  if (!secretCard) throw new Error("The release does not declare a secret request card");
  const secretCardCodec = Representation.toJson(Representation.toRepresentation(secretCard.ast));
  const sourceModules = ["baseSchemas", "keybindings", "secretReference", "secretRequest"];
  const pinnedExports = {};
  for (const file of sourceModules) {
    pinnedExports[file] = Object.keys(await import(NodePath.join(contracts, `${file}.ts`))).sort();
  }
  const wire = `{\n  "release": ${JSON.stringify({ tag, commit })},\n  "methods": ${JSON.stringify(shape.methods)},\n  "roots": ${JSON.stringify(shape.roots)},\n  "secretCard": ${JSON.stringify(secretCardCodec)},\n  "sourceExports": ${JSON.stringify(pinnedExports)},\n  "nodes": [\n    ${shape.nodes.map((node) => JSON.stringify(node)).join(",\n    ")}\n  ]\n}\n`;
  const wirePath = NodePath.join(tree, "wire.json");
  NodeFS.writeFileSync(wirePath, wire);
  run([NodePath.join(cwd, "node_modules/.bin/vp"), "fmt", wirePath]);
  const pinned = NodePath.join(import.meta.dir, "pinned");
  for (const file of sourceModules) {
    const source = NodeFS.readFileSync(NodePath.join(contracts, `${file}.ts`), "utf8");
    NodeFS.writeFileSync(
      NodePath.join(pinned, `${file}.ts`),
      `// T3 mobile iOS release ${tag} (${commit}).\n${source}`,
    );
  }
  NodeFS.renameSync(wirePath, NodePath.join(pinned, "wire.json"));
} finally {
  NodeFS.rmSync(tree, { recursive: true });
}
