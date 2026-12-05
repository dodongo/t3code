// @effect-diagnostics nodeBuiltinImport:off - reads upstream T3 Code sources from Git history.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { parseSync } from "oxc-parser";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const upstreamToolsPath = "apps/server/src/mcp/toolkits/device/tools.ts";
const forkToolsPath = "packages/device/src/tools.ts";
const contractsIndexPath = "packages/contracts/src/index.ts";
const contractFields = ["description", "parameters", "success", "failure", "failureMode"] as const;
const hostWiringAnnotations = new Set(["McpSchema.EnabledWhen"]);

const forkOverrides: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  device_open: {
    description:
      "Open a simulator or emulator for this thread. Pass `deviceId` and `hostId` from `device_list`. Boots it if needed and shows it in the user's Device panel. Returns the `agent-device` CLI call pinned to that device. Drive the device with that CLI.",
  },
};

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<
  string,
  unknown
>;
type Reader = (path: string) => string;
type ContractField = { readonly text: string; readonly value?: string | undefined };

interface ParsedFile {
  readonly source: string;
  readonly imports: Map<string, { readonly module: string; readonly imported: string }>;
  readonly declarations: Map<string, ReadonlyArray<Node>>;
  readonly exportStars: ReadonlyArray<string>;
  readonly program: Node;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

const parseFile = (path: string, source: string): ParsedFile => {
  const { program, errors } = parseSync(path, source);
  if (errors.length > 0) throw new Error(`${path} does not parse: ${errors[0]?.message}`);
  const imports = new Map<string, { module: string; imported: string }>();
  const declarations = new Map<string, Node[]>();
  const declare = (name: string, node: Node) =>
    declarations.set(name, [...(declarations.get(name) ?? []), node]);
  const exportStars: string[] = [];
  for (const raw of program.body as unknown as ReadonlyArray<Node>) {
    if (raw.type === "ImportDeclaration") {
      const module = (raw.source as Node).value as string;
      for (const specifier of raw.specifiers as ReadonlyArray<Node>) {
        const local = ((specifier.local as Node).name as string) ?? "";
        const imported =
          specifier.type === "ImportNamespaceSpecifier"
            ? "*"
            : specifier.type === "ImportDefaultSpecifier"
              ? "default"
              : ((specifier.imported as Node).name as string);
        imports.set(local, { module, imported });
      }
      continue;
    }
    if (raw.type === "ExportAllDeclaration") {
      exportStars.push((raw.source as Node).value as string);
      continue;
    }
    const statement =
      raw.type === "ExportNamedDeclaration" && isNode(raw.declaration) ? raw.declaration : raw;
    if (statement.type === "VariableDeclaration") {
      for (const declarator of statement.declarations as ReadonlyArray<Node>) {
        const id = declarator.id as Node;
        if (id.type === "Identifier" && isNode(declarator.init)) {
          declare(id.name as string, declarator.init);
        }
      }
    } else if (isNode(statement.id) && statement.id.type === "Identifier") {
      declare(statement.id.name as string, statement);
    }
  }
  return { source, imports, declarations, exportStars, program: program as unknown as Node };
};

const skippedKeys = new Set(["type", "start", "end", "range", "loc", "raw", "parent"]);
const plainNameKeys = new Set(["key", "property", "id", "label"]);

const makeCanonicalizer = (read: Reader) => {
  const files = new Map<string, ParsedFile>();
  const declarationText = new Map<string, string>();
  const active = new Set<string>();

  const file = (path: string) => {
    const cached = files.get(path);
    if (cached) return cached;
    const parsed = parseFile(path, read(path));
    files.set(path, parsed);
    return parsed;
  };

  const resolveModule = (from: string, module: string): string | undefined => {
    if (module === "@t3tools/contracts") return contractsIndexPath;
    if (module.startsWith(".")) return NodePath.posix.join(NodePath.posix.dirname(from), module);
    return undefined;
  };

  const findExport = (path: string, name: string, seen: Set<string>): string | undefined => {
    const key = `${path}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const parsed = file(path);
    if (parsed.declarations.has(name)) return declaration(path, name);
    const imported = parsed.imports.get(name);
    if (imported) return importedName(path, imported.module, imported.imported);
    for (const star of parsed.exportStars) {
      const target = resolveModule(path, star);
      const found = target === undefined ? undefined : findExport(target, name, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  };

  const importedName = (from: string, module: string, imported: string): string => {
    const target = resolveModule(from, module);
    if (target === undefined || imported === "*" || imported === "default") {
      return `${module}#${imported}`;
    }
    const found = findExport(target, imported, new Set());
    if (found === undefined) throw new Error(`${target} does not export ${imported}`);
    return found;
  };

  const declaration = (path: string, name: string): string => {
    const key = `${path}#${name}`;
    const cached = declarationText.get(key);
    if (cached !== undefined) return cached;
    if (active.has(key)) return `@${name}`;
    active.add(key);
    const text = `${name}=${canonical(path, file(path).declarations.get(name))}`;
    active.delete(key);
    declarationText.set(key, text);
    return text;
  };

  const reference = (path: string, name: string) => {
    const parsed = file(path);
    if (parsed.declarations.has(name)) return declaration(path, name);
    const imported = parsed.imports.get(name);
    if (imported) return importedName(path, imported.module, imported.imported);
    return `~${name}`;
  };

  const canonical = (path: string, node: unknown, plainName = false): string => {
    if (Array.isArray(node)) return `[${node.map((item) => canonical(path, item)).join(",")}]`;
    if (!isNode(node)) return JSON.stringify(node) ?? "undefined";
    if (node.type === "Identifier") {
      return plainName ? (node.name as string) : reference(path, node.name as string);
    }
    const parts = Object.keys(node)
      .filter((key) => !skippedKeys.has(key))
      .map(
        (key) =>
          `${key}:${canonical(path, node[key], plainNameKeys.has(key) && node.computed !== true)}`,
      );
    return `${node.type}{${parts.join(",")}}`;
  };

  return { file, canonical };
};

const stringValue = (node: Node | undefined) =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

const toolContract = (read: Reader, path: string) => {
  const { file, canonical } = makeCanonicalizer(read);
  const parsed = file(path);
  const tools = new Map<string, Map<string, ContractField>>();
  for (const init of [...parsed.declarations.values()].flat()) {
    const annotations: Node[] = [];
    let node: Node = init;
    while (
      node.type === "CallExpression" &&
      (node.callee as Node).type === "MemberExpression" &&
      ((node.callee as Node).property as Node).name === "annotate"
    ) {
      annotations.unshift(node);
      node = (node.callee as Node).object as Node;
    }
    if (
      node.type !== "CallExpression" ||
      parsed.source.slice((node.callee as Node).start, (node.callee as Node).end) !== "Tool.make"
    ) {
      continue;
    }
    const [nameNode, configNode] = node.arguments as ReadonlyArray<Node>;
    const name = stringValue(nameNode);
    if (name === undefined || configNode?.type !== "ObjectExpression") {
      throw new Error(`${path}: Tool.make needs a literal name and an object literal`);
    }
    const fields = new Map<string, ContractField>();
    for (const property of configNode.properties as ReadonlyArray<Node>) {
      const key = (property.key as Node).name as string;
      if (!(contractFields as ReadonlyArray<string>).includes(key)) continue;
      const value = property.value as Node;
      fields.set(key, { text: canonical(path, value), value: stringValue(value) });
    }
    const served = annotations
      .map((call) => call.arguments as ReadonlyArray<Node>)
      .filter(([key]) => !hostWiringAnnotations.has(parsed.source.slice(key!.start, key!.end)))
      .map(([key, value]) => `${canonical(path, key)}=${canonical(path, value)}`);
    fields.set("annotations", { text: served.join(";") });
    tools.set(name, fields);
  }
  return tools;
};

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });

const firstDifference = (left: string, right: string) => {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return `upstream …${left.slice(Math.max(0, index - 60), index + 60)}… fork …${right.slice(Math.max(0, index - 60), index + 60)}…`;
};

it("matches T3 Code's device tool contract at the reviewed upstream commit", () => {
  const watch = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "scripts/upstream-watch.json"), "utf8"),
  ) as Record<string, { readonly reviewed: string }>;
  const reviewed = watch.device?.reviewed;
  if (reviewed === undefined) throw new Error("scripts/upstream-watch.json has no device area");
  const upstream = toolContract((path) => git("show", `${reviewed}:${path}`), upstreamToolsPath);
  const fork = toolContract(
    (path) => NodeFS.readFileSync(NodePath.join(repoRoot, path), "utf8"),
    forkToolsPath,
  );

  expect([...fork.keys()].sort()).toEqual([...upstream.keys()].sort());
  const mismatches: string[] = [];
  for (const [name, upstreamFields] of upstream) {
    const forkFields = fork.get(name)!;
    for (const field of new Set([...upstreamFields.keys(), ...forkFields.keys()])) {
      const upstreamField = upstreamFields.get(field);
      const forkField = forkFields.get(field);
      const override = forkOverrides[name]?.[field];
      if (override !== undefined) {
        if (upstreamField?.value !== override) {
          mismatches.push(`${name}.${field}: upstream changed the text this fork overrides`);
        } else if (forkField?.text === upstreamField.text) {
          mismatches.push(`${name}.${field}: matches upstream again; drop its override`);
        }
        continue;
      }
      if (upstreamField?.text !== forkField?.text) {
        mismatches.push(
          `${name}.${field}: ${firstDifference(upstreamField?.text ?? "", forkField?.text ?? "")}`,
        );
      }
    }
  }
  expect(mismatches).toEqual([]);
});

it("defines the device tools only in the device package", () => {
  const definitions = git(
    "grep",
    "--untracked",
    "-l",
    "-E",
    `Tool\\.make\\(\\s*"device_`,
    "--",
    ".",
    ":!.repos",
  )
    .split("\n")
    .filter((line) => line.length > 0);
  expect(definitions).toEqual([forkToolsPath]);
});
