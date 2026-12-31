// oxlint-disable effecttsgo/node-builtin-import -- reads upstream T3 Code sources from Git history.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "@effect/vitest";
import ts from "typescript";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
const virtualRoot = "/repo";
const upstreamToolsPath = "apps/server/src/mcp/toolkits/device/tools.ts";
const devicePackage = "@dotfiles/device";
const devicePackageJsonPath = NodeURL.fileURLToPath(
  import.meta.resolve(`${devicePackage}/package.json`),
);
const devicePackageRoot = NodePath.dirname(devicePackageJsonPath);
const devicePackageExports = (
  JSON.parse(NodeFS.readFileSync(devicePackageJsonPath, "utf8")) as { readonly exports: unknown }
).exports;

/** The source an export's types come from, once its runtime is that source's built copy in `dist/`. */
const exportSource = (exports: unknown, subpath: string) => {
  const target =
    typeof exports === "object" && exports !== null
      ? (exports as Record<string, unknown>)[subpath]
      : undefined;
  const { types, default: runtime } =
    typeof target === "object" && target !== null
      ? (target as { readonly types?: unknown; readonly default?: unknown })
      : {};
  if (
    typeof types !== "string" ||
    !types.startsWith("./") ||
    Object.keys(target ?? {})
      .sort()
      .join() !== "default,types" ||
    runtime !== `./dist/${types.slice(2).replace(/\.ts$/, ".js")}`
  ) {
    throw new Error(
      `${devicePackage} export ${subpath} must run the built copy of the source it types, got ${JSON.stringify(target)}`,
    );
  }
  return `${devicePackage}/${types.slice(2)}`;
};
const installedPinError = (spec: unknown, installedPath: string) => {
  const commit =
    typeof spec === "string"
      ? /^github:dodongo\/agent-device-mcp#([0-9a-f]{40})$/.exec(spec)?.[1]
      : undefined;
  if (commit === undefined) {
    return `${devicePackage} must be pinned to an agent-device-mcp commit, got ${JSON.stringify(spec)}`;
  }
  return installedPath.includes(`+dodongo+agent-device-mcp+tar.gz+${commit.slice(0, 10)}`)
    ? undefined
    : `${devicePackage} at ${installedPath} is not the pinned commit ${commit}; run pnpm install --frozen-lockfile`;
};
const pinnedDevicePackage = (
  JSON.parse(NodeFS.readFileSync(NodePath.join(repoRoot, "apps/server/package.json"), "utf8")) as {
    readonly dependencies: Readonly<Record<string, string>>;
  }
).dependencies[devicePackage];
const forkToolsPath = exportSource(devicePackageExports, "./tools");
const forkSchemasPath = exportSource(devicePackageExports, "./schemas");
const contractsModule = "@t3tools/contracts";
const deviceSchemasModule = `${devicePackage}/schemas`;
const hostWiringFields = new Set(["dependencies"]);
const skippedChainMethods = new Set(["addDependency"]);
const globals = new Set([
  "undefined",
  "globalThis",
  "Array",
  "Boolean",
  "Date",
  "Error",
  "JSON",
  "Map",
  "Math",
  "Number",
  "Object",
  "Promise",
  "Record",
  "RegExp",
  "Set",
  "String",
  "Symbol",
  "URL",
]);

const forkOverrides: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  device_list: {
    description:
      "List iOS Simulators and Android Emulators on every device host, what each host can run, and what is open in this thread's Device panel. Call before `device_open` when you do not know a device id.",
  },
  device_open: {
    description:
      "Open a simulator or emulator for this thread. Pass `deviceId` and `hostId` from `device_list`. Boots it if needed and shows it in the user's Device panel. Returns the `agent-device` CLI call pinned to that device. Drive the device with that CLI.",
  },
  device_screenshot: {
    description:
      "Get a PNG of an open device's screen. For taps and text, use the `agent-device` CLI.",
  },
  device_close: {
    description:
      "Remove a device from this thread's Device panel. `shutdown=true` also turns it off.",
  },
};

const forkPromptDeviations: ReadonlyArray<{
  readonly path: string;
  readonly declaration: string;
  readonly upstreamText: string;
}> = [
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    declaration: "t3CodeOrchestrationSections",
    upstreamText: "upstreamPrompts/t3CodeOrchestrationSections.txt",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    declaration: "T3_CODE_BROWSER_TOOL_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/T3_CODE_BROWSER_TOOL_INSTRUCTIONS.txt",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    declaration: "T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS.txt",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    declaration: "T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS.txt",
  },
  {
    path: "packages/provider-core/src/server/orchestrationInstructions.ts",
    declaration: "deviceToolInstructions",
    upstreamText: "upstreamPrompts/deviceToolInstructions.txt",
  },
  {
    path: "packages/provider-core/src/server/runtimeInstructions.ts",
    declaration: "PULL_REQUEST_LINKING_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/PULL_REQUEST_LINKING_INSTRUCTIONS.txt",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
    declaration: "CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS.txt",
  },
  {
    path: "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
    declaration: "CLAUDE_SEND_TO_USER_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/CLAUDE_SEND_TO_USER_INSTRUCTIONS.txt",
  },
  {
    path: "packages/provider-cursor/src/server/adapter.ts",
    declaration: "CURSOR_BACKGROUND_WAIT_INSTRUCTIONS",
    upstreamText: "upstreamPrompts/CURSOR_BACKGROUND_WAIT_INSTRUCTIONS.txt",
  },
];

interface Sources {
  readonly exists: (path: string) => boolean;
  readonly read: (path: string) => string;
}

interface ToolContract {
  readonly fields: ReadonlyMap<string, { readonly text: string; readonly value?: string }>;
  readonly annotations: string;
}

interface Contract {
  readonly tools: ReadonlyMap<string, ToolContract>;
  readonly toolkit: ReadonlyArray<string>;
}

const git = (...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });

const upstreamSourcesByCommit = new Map<string, Sources>();

const upstreamSources = (commit: string): Sources => {
  const cached = upstreamSourcesByCommit.get(commit);
  if (cached !== undefined) return cached;
  const sources = readUpstreamSources(commit);
  upstreamSourcesByCommit.set(commit, sources);
  return sources;
};

const readUpstreamSources = (commit: string): Sources => {
  let listing: string;
  try {
    listing = git("ls-tree", "-r", "--name-only", commit);
  } catch {
    throw new Error(
      `Upstream commit ${commit} is missing from this clone; fetch it with \`git fetch upstream ${commit}\`.`,
    );
  }
  const files = new Set(listing.split("\n").filter((file) => file !== ""));
  const blobs = new Map<string, string>();
  // One `git cat-file` per package: a process per directory makes the check take seconds.
  // The programs read only their root file from the server, so its files are read one directory at a time.
  const packageOf = (file: string) => {
    const parts = file.split("/");
    return parts.length > 2 && !file.startsWith("apps/server/src/")
      ? parts.slice(0, 2).join("/")
      : NodePath.posix.dirname(file);
  };
  const readPackage = (packagePath: string) => {
    const paths = [...files].filter((file) => packageOf(file) === packagePath);
    const output = NodeChildProcess.execFileSync("git", ["cat-file", "--batch"], {
      cwd: repoRoot,
      input: paths.map((file) => `${commit}:${file}\n`).join(""),
      maxBuffer: 512 * 1024 * 1024,
    });
    let offset = 0;
    for (const file of paths) {
      const headerEnd = output.indexOf(10, offset);
      const size = Number(output.toString("utf8", offset, headerEnd).split(" ")[2]);
      blobs.set(file, output.toString("utf8", headerEnd + 1, headerEnd + 1 + size));
      offset = headerEnd + 1 + size + 1;
    }
  };
  return {
    exists: (path) => files.has(path),
    read: (path) => {
      if (!files.has(path)) throw new Error(`${path} is not in upstream ${commit}`);
      if (!blobs.has(path)) readPackage(packageOf(path));
      return blobs.get(path)!;
    },
  };
};

const forkPath = (path: string) =>
  path.startsWith(`${devicePackage}/`)
    ? NodePath.join(devicePackageRoot, path.slice(devicePackage.length + 1))
    : NodePath.join(repoRoot, path);

const forkSources: Sources = {
  exists: (path) => NodeFS.statSync(forkPath(path), { throwIfNoEntry: false })?.isFile() === true,
  read: (path) => NodeFS.readFileSync(forkPath(path), "utf8"),
};

const relativePath = (fileName: string) =>
  fileName.startsWith(`${virtualRoot}/`) ? fileName.slice(virtualRoot.length + 1) : undefined;

const makeProgram = (sources: Sources, rootPath: string) => {
  const outsideServer = (path: string) => path === rootPath || !path.startsWith("apps/server/src/");
  const repoFile = (fileName: string) => {
    const path = relativePath(fileName);
    return path !== undefined &&
      !path.split("/").includes("node_modules") &&
      outsideServer(path) &&
      sources.exists(path)
      ? path
      : undefined;
  };
  const host: ts.CompilerHost = {
    fileExists: (fileName) => repoFile(fileName) !== undefined,
    readFile: (fileName) => {
      const path = repoFile(fileName);
      return path === undefined ? undefined : sources.read(path);
    },
    getSourceFile: (fileName, languageVersion) => {
      const path = repoFile(fileName);
      return path === undefined
        ? undefined
        : ts.createSourceFile(fileName, sources.read(path), languageVersion, true);
    },
    directoryExists: (directory) =>
      relativePath(directory) !== undefined || directory === virtualRoot,
    getDefaultLibFileName: () => `${virtualRoot}/lib.d.ts`,
    getCurrentDirectory: () => virtualRoot,
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile: () => undefined,
  };
  return ts.createProgram(
    [`${virtualRoot}/${rootPath}`],
    {
      noLib: true,
      noEmit: true,
      types: [],
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      paths: {
        [`${contractsModule}/device`]: [`${virtualRoot}/packages/contracts/src/device.ts`],
        [`${contractsModule}/orchestratorMcp`]: [
          `${virtualRoot}/packages/contracts/src/orchestratorMcp.ts`,
        ],
        [contractsModule]: [`${virtualRoot}/packages/contracts/src/index.ts`],
        [deviceSchemasModule]: [`${virtualRoot}/${forkSchemasPath}`],
      },
    },
    host,
  );
};

const isInternalModule = (module: string) =>
  module.startsWith(".") ||
  module.startsWith("@t3tools/") ||
  module.startsWith(`${devicePackage}/`);

const aliasModule = (declaration: ts.Declaration): string | undefined => {
  const specifier = ts.isImportSpecifier(declaration)
    ? declaration.parent.parent.parent.moduleSpecifier
    : ts.isNamespaceImport(declaration)
      ? declaration.parent.parent.moduleSpecifier
      : ts.isImportClause(declaration)
        ? declaration.parent.moduleSpecifier
        : ts.isExportSpecifier(declaration)
          ? declaration.parent.parent.moduleSpecifier
          : ts.isNamespaceExport(declaration)
            ? declaration.parent.moduleSpecifier
            : undefined;
  return specifier !== undefined && ts.isStringLiteral(specifier) ? specifier.text : undefined;
};

const importedName = (declaration: ts.Declaration, symbol: ts.Symbol) =>
  ts.isImportSpecifier(declaration) || ts.isExportSpecifier(declaration)
    ? (declaration.propertyName ?? declaration.name).text
    : ts.isNamespaceImport(declaration) || ts.isNamespaceExport(declaration)
      ? "*"
      : ts.isImportClause(declaration)
        ? "default"
        : symbol.name;

const isTopLevel = (declaration: ts.Declaration) => {
  const container = ts.isVariableDeclaration(declaration)
    ? declaration.parent.parent.parent
    : declaration.parent;
  return container !== undefined && ts.isSourceFile(container);
};

const isNamePosition = (identifier: ts.Identifier) => {
  const parent = identifier.parent;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === identifier;
  if (ts.isQualifiedName(parent)) return parent.right === identifier;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  return (parent as ts.NamedDeclaration).name === identifier;
};

const tokensOf = (node: ts.Node): string[] => {
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
    return [ts.SyntaxKind[node.operator]];
  }
  if (ts.isTypeOperatorNode(node)) return [ts.SyntaxKind[node.operator]];
  if (ts.isHeritageClause(node)) return [ts.SyntaxKind[node.token]];
  if (ts.isMetaProperty(node)) return [ts.SyntaxKind[node.keywordToken]];
  if (ts.isVariableDeclarationList(node)) {
    return [String(node.flags & ts.NodeFlags.BlockScoped)];
  }
  return [];
};

const makeCanonicalizer = (program: ts.Program) => {
  const checker = program.getTypeChecker();
  const memo = new Map<ts.Symbol, string>();
  const stack: ts.Symbol[] = [];
  let cycleFloor = Number.POSITIVE_INFINITY;

  const resolve = (start: ts.Symbol, where: ts.Node): string => {
    let symbol = start;
    const aliases = new Set<ts.Symbol>();
    while (symbol.flags & ts.SymbolFlags.Alias) {
      if (aliases.has(symbol)) return unsupported(where, `circular re-export of ${symbol.name}`);
      aliases.add(symbol);
      const declaration = symbol.declarations?.[0];
      if (declaration === undefined) throw new Error(`${symbol.name} has no declaration`);
      const module = aliasModule(declaration);
      if (module !== undefined && !isInternalModule(module)) {
        if (
          ts.isNamespaceImport(declaration) &&
          (module === "effect/ai/Tool" || module === "effect/ai/McpSchema")
        ) {
          return `effect/ai#${module.slice("effect/ai/".length)}`;
        }
        return `${module}#${importedName(declaration, symbol)}`;
      }
      const next = checker.getImmediateAliasedSymbol(symbol);
      if (next === undefined || (next.declarations ?? []).length === 0) {
        throw new Error(
          `Cannot resolve ${symbol.name} in ${where.getSourceFile().fileName} through ${module ?? "a local export"}`,
        );
      }
      symbol = next;
    }
    if (symbol.flags & ts.SymbolFlags.ValueModule) {
      return unsupported(where, `use of the module namespace ${symbol.name}; name its export`);
    }
    const declarations = symbol.declarations ?? [];
    if (declarations.some(ts.isBindingElement)) {
      return unsupported(where, `destructured declaration ${symbol.name}`);
    }
    if (declarations.length === 0 || !declarations.every(isTopLevel)) return `~${symbol.name}`;
    const cached = memo.get(symbol);
    if (cached !== undefined) return cached;
    const activeIndex = stack.indexOf(symbol);
    if (activeIndex >= 0) {
      cycleFloor = Math.min(cycleFloor, activeIndex);
      return `@${stack.length - activeIndex}`;
    }
    const index = stack.length;
    stack.push(symbol);
    const outerFloor = cycleFloor;
    cycleFloor = Number.POSITIVE_INFINITY;
    const text = `${symbol.name}=${declarations
      .map((declaration) =>
        ts.isVariableDeclaration(declaration)
          ? `${declaration.type ? canonical(declaration.type) : ""}:${declaration.initializer ? canonical(declaration.initializer) : ""}`
          : canonical(declaration),
      )
      .join("|")}`;
    const innerFloor = cycleFloor;
    stack.pop();
    if (innerFloor >= index) memo.set(symbol, text);
    cycleFloor = Math.min(outerFloor, innerFloor < index ? innerFloor : Number.POSITIVE_INFINITY);
    return text;
  };

  const identifier = (node: ts.Identifier): string => {
    if (isNamePosition(node)) return node.text;
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (symbol !== undefined) return resolve(symbol, node);
    if (globals.has(node.text)) return `~${node.text}`;
    return unsupported(node, `reference ${node.text}; it resolves to no declaration`);
  };

  const namespaceMember = (node: ts.PropertyAccessExpression) => {
    if (!ts.isIdentifier(node.expression)) return undefined;
    const owner = checker.getSymbolAtLocation(node.expression);
    const declaration = owner?.declarations?.[0];
    if (declaration === undefined || !ts.isNamespaceImport(declaration)) return undefined;
    const module = aliasModule(declaration);
    if (module === undefined || !isInternalModule(module)) return undefined;
    const member = checker.getSymbolAtLocation(node.name);
    return member === undefined
      ? unsupported(node, `member ${node.name.text} of ${module}`)
      : resolve(member, node);
  };

  const canonical = (node: ts.Node): string => {
    if (ts.isIdentifier(node)) return identifier(node);
    if (ts.isShorthandPropertyAssignment(node)) {
      return `PropertyAssignment(${node.name.text},${identifier(node.name)})`;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const member = namespaceMember(node);
      if (member !== undefined) return member;
    }
    if (ts.isPrivateIdentifier(node)) return node.text;
    if (
      (node.kind >= ts.SyntaxKind.FirstLiteralToken &&
        node.kind <= ts.SyntaxKind.LastLiteralToken) ||
      (node.kind >= ts.SyntaxKind.FirstTemplateToken &&
        node.kind <= ts.SyntaxKind.LastTemplateToken)
    ) {
      return `${ts.SyntaxKind[node.kind]}:${JSON.stringify((node as ts.LiteralLikeNode).text)}`;
    }
    const children = tokensOf(node);
    node.forEachChild((child) => {
      children.push(canonical(child));
    });
    return `${ts.SyntaxKind[node.kind]}(${children.join(",")})`;
  };

  const staticString = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isParenthesizedExpression(node)) return staticString(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticString(node.left);
      const right = staticString(node.right);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (ts.isIdentifier(node)) {
      let symbol = checker.getSymbolAtLocation(node);
      if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
        symbol = checker.getAliasedSymbol(symbol);
      }
      const declaration = symbol?.valueDeclaration;
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.parent.flags & ts.NodeFlags.Const &&
        declaration.initializer !== undefined
      ) {
        return staticString(declaration.initializer);
      }
    }
    return undefined;
  };

  return { canonical, resolve, staticString, checker };
};

const unsupported = (node: ts.Node, what: string): never => {
  const file = node.getSourceFile();
  const { line } = file.getLineAndCharacterOfPosition(node.getStart());
  throw new Error(`${relativePath(file.fileName)}:${line + 1}: unsupported ${what}`);
};

const readContract = (sources: Sources, path: string): Contract => {
  const program = makeProgram(sources, path);
  const file = program.getSourceFile(`${virtualRoot}/${path}`);
  if (file === undefined) throw new Error(`${path} is missing`);
  const { canonical, resolve, staticString, checker } = makeCanonicalizer(program);

  const isToolMake = (call: ts.CallExpression) => {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "make") return false;
    const symbol = checker.getSymbolAtLocation(callee.expression);
    return symbol !== undefined && resolve(symbol, callee) === "effect/ai#Tool";
  };

  const makeCalls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isToolMake(node)) makeCalls.push(node);
    node.forEachChild(visit);
  };
  visit(file);

  const tools = new Map<string, ToolContract>();
  const toolByDeclaration = new Map<string, string>();
  const consumed = new Set<ts.CallExpression>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const annotations: ts.CallExpression[] = [];
      let node = declaration.initializer;
      while (
        node !== undefined &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        !isToolMake(node)
      ) {
        const method = node.expression.name.text;
        if (method === "annotate") annotations.unshift(node);
        else if (!skippedChainMethods.has(method)) break;
        node = node.expression.expression;
      }
      if (node === undefined || !ts.isCallExpression(node) || !isToolMake(node)) continue;
      consumed.add(node);
      const [nameNode, config] = node.arguments;
      if (nameNode === undefined || !ts.isStringLiteral(nameNode)) {
        return unsupported(node, "tool name; use a string literal");
      }
      if (
        config === undefined ||
        !ts.isObjectLiteralExpression(config) ||
        node.arguments.length !== 2
      ) {
        return unsupported(node, "Tool.make arguments; pass a name and an object literal");
      }
      const fields = new Map<string, { text: string; value?: string }>();
      for (const property of config.properties) {
        const entry = ts.isShorthandPropertyAssignment(property)
          ? { key: property.name.text, value: property.name }
          : ts.isPropertyAssignment(property) &&
              (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            ? { key: property.name.text, value: property.initializer }
            : unsupported(property, "Tool.make config entry; use plain keys");
        if (hostWiringFields.has(entry.key)) continue;
        const { key, value } = entry;
        const text = staticString(value);
        fields.set(key, {
          text: text === undefined ? canonical(value) : JSON.stringify(text),
          ...(text === undefined ? {} : { value: text }),
        });
      }
      const served = annotations.flatMap((call) => {
        const [key, value] = call.arguments;
        if (key === undefined || value === undefined || call.arguments.length !== 2) {
          return unsupported(call, "annotate call; pass a key and a value");
        }
        const keyOwner = ts.isPropertyAccessExpression(key)
          ? checker.getSymbolAtLocation(key.expression)
          : undefined;
        const hostWiring =
          ts.isPropertyAccessExpression(key) &&
          key.name.text === "EnabledWhen" &&
          keyOwner !== undefined &&
          resolve(keyOwner, key) === "effect/ai#McpSchema";
        return hostWiring ? [] : [`${canonical(key)}=${canonical(value)}`];
      });
      if (tools.has(nameNode.text)) unsupported(nameNode, `second definition of ${nameNode.text}`);
      tools.set(nameNode.text, { fields, annotations: served.join(";") });
      if (ts.isIdentifier(declaration.name))
        toolByDeclaration.set(declaration.name.text, nameNode.text);
    }
  }
  for (const call of makeCalls) {
    if (!consumed.has(call)) unsupported(call, "Tool.make outside a top-level tool declaration");
  }

  const toolkitDeclaration = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find(
      (declaration) =>
        ts.isIdentifier(declaration.name) && declaration.name.text === "DeviceToolkit",
    );
  const toolkitCall = toolkitDeclaration?.initializer;
  if (toolkitCall === undefined || !ts.isCallExpression(toolkitCall)) {
    throw new Error(`${path} has no DeviceToolkit = Toolkit.make(...)`);
  }
  const toolkit = toolkitCall.arguments.map((argument) => {
    let node: ts.Expression = argument;
    while (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      skippedChainMethods.has(node.expression.name.text)
    ) {
      node = node.expression.expression;
    }
    const tool = ts.isIdentifier(node) ? toolByDeclaration.get(node.text) : undefined;
    return tool ?? unsupported(argument, "DeviceToolkit member; pass a tool declared in this file");
  });

  return { tools, toolkit: toolkit.sort() };
};

const firstDifference = (left: string, right: string) => {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  const around = (text: string) => text.slice(Math.max(0, index - 60), index + 60);
  return `upstream …${around(left)}… fork …${around(right)}…`;
};

type Overrides = Readonly<Record<string, Readonly<Record<string, string>>>>;

const compareContracts = (upstream: Contract, fork: Contract, overrides: Overrides) => {
  const mismatches: string[] = [];
  const toolkit = (contract: Contract) => contract.toolkit.join(",");
  if (toolkit(fork) !== toolkit(upstream)) {
    mismatches.push(`DeviceToolkit: upstream [${toolkit(upstream)}] fork [${toolkit(fork)}]`);
  }
  const names = (contract: Contract) => [...contract.tools.keys()].sort().join(",");
  if (names(fork) !== names(upstream)) {
    mismatches.push(`tools: upstream [${names(upstream)}] fork [${names(fork)}]`);
  }
  const used = new Set<string>();
  for (const [name, upstreamTool] of upstream.tools) {
    const forkTool = fork.tools.get(name);
    if (forkTool === undefined) continue;
    if (forkTool.annotations !== upstreamTool.annotations) {
      mismatches.push(
        `${name}.annotations: ${firstDifference(upstreamTool.annotations, forkTool.annotations)}`,
      );
    }
    for (const field of new Set([...upstreamTool.fields.keys(), ...forkTool.fields.keys()])) {
      const upstreamField = upstreamTool.fields.get(field);
      const forkField = forkTool.fields.get(field);
      const override = overrides[name]?.[field];
      if (override !== undefined) {
        used.add(`${name}.${field}`);
        if (upstreamField?.value !== override) {
          mismatches.push(`${name}.${field}: upstream changed the text this fork overrides`);
        } else if (forkField?.value === undefined) {
          mismatches.push(`${name}.${field}: an overridden field must be a static string`);
        } else if (forkField.value === override) {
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
  for (const [name, fields] of Object.entries(overrides)) {
    for (const field of Object.keys(fields)) {
      if (!used.has(`${name}.${field}`)) {
        mismatches.push(`${name}.${field}: the override matches no field on both sides`);
      }
    }
  }
  return mismatches;
};

it(
  "matches T3 Code's device tool contract at the reviewed upstream commit",
  { tags: ["real"] },
  () => {
    const watch = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "scripts/upstream-watch.json"), "utf8"),
    ) as Record<string, { readonly reviewed: string }>;
    const reviewed = watch.device?.reviewed;
    if (reviewed === undefined) throw new Error("scripts/upstream-watch.json has no device area");
    expect(
      installedPinError(pinnedDevicePackage, NodeFS.realpathSync(devicePackageRoot)),
    ).toBeUndefined();
    const upstream = readContract(upstreamSources(reviewed), upstreamToolsPath);
    const fork = readContract(forkSources, forkToolsPath);
    expect(compareContracts(upstream, fork, forkOverrides)).toEqual([]);
  },
);

/** A top-level binding's source: a variable's initializer, or a whole function or class. */
const declarationText = (source: string, name: string) => {
  const file = ts.createSourceFile("prompt.ts", source, ts.ScriptTarget.ESNext, true);
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement)) {
      const found = statement.declarationList.declarations.find(
        (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
      );
      if (found !== undefined) return found.initializer?.getText() ?? "";
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    ) {
      return statement.getText();
    }
  }
  return undefined;
};

const comparePromptDeviations = (
  upstream: Sources,
  fork: Sources,
  deviations: typeof forkPromptDeviations,
  recordedText: (file: string) => string,
) =>
  deviations.flatMap(({ path, declaration, upstreamText }) => {
    const current = upstream.exists(path)
      ? declarationText(upstream.read(path), declaration)
      : undefined;
    const redefined =
      fork.exists(path) && declarationText(fork.read(path), declaration) !== undefined;
    return [
      ...(current === undefined
        ? [`${path}#${declaration}: upstream no longer defines it; drop the deviation`]
        : current.trimEnd() === recordedText(upstreamText).trimEnd()
          ? []
          : [
              `${path}#${declaration}: upstream changed the prompt the fork replaces; port it, then update ${upstreamText}`,
            ]),
      ...(redefined
        ? [`${path}#${declaration}: the fork defines it again; drop the deviation`]
        : []),
    ];
  });

it("reads the device package's tools from the source its runtime is built from", () => {
  expect(forkToolsPath).toBe(`${devicePackage}/lib/tools.ts`);
  for (const target of [
    "./lib/tools.ts",
    { types: "./lib/tools.ts", default: "./dist/lib/other.js" },
    { types: "./lib/tools.ts", default: "./lib/tools.ts" },
    { default: "./dist/lib/tools.js" },
    { types: "./lib/tools.ts", node: "./lib/other.js", default: "./dist/lib/tools.js" },
  ]) {
    expect(() => exportSource({ "./tools": target }, "./tools")).toThrow(
      "must run the built copy of the source it types",
    );
  }
  expect(() => exportSource(undefined, "./tools")).toThrow();
  const commit = "e0d303a337f03d92c79419b095f7be3e4db87388";
  const spec = `github:dodongo/agent-device-mcp#${commit}`;
  const store =
    "/repo/node_modules/.pnpm/@dotfiles+device@https+++codeload.github.com+dodongo+agent-device-mcp+tar.gz+";
  expect(installedPinError(spec, `${store}${commit.slice(0, 10)}_1/node_modules`)).toBeUndefined();
  expect(installedPinError(spec, `${store}6fa0215f5e_1/node_modules`)).toMatch(
    "run pnpm install --frozen-lockfile",
  );
  for (const invalid of [
    "file:../device",
    `github:dodongo/other#${commit}`,
    spec.slice(0, -1),
    `${spec}&path:/other`,
  ]) {
    expect(installedPinError(invalid, store)).toMatch(
      "must be pinned to an agent-device-mcp commit",
    );
  }
});

it(
  "records every upstream prompt the fork replaces, with the text it replaces",
  { tags: ["real"] },
  () => {
    const watch = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "scripts/upstream-watch.json"), "utf8"),
    ) as Record<string, { readonly reviewed: string }>;
    expect(
      comparePromptDeviations(
        upstreamSources(watch.prompts!.reviewed),
        forkSources,
        forkPromptDeviations,
        (file) => NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"),
      ),
    ).toEqual([]);
  },
);

const memorySources = (files: Readonly<Record<string, string>>): Sources => ({
  exists: (path) => path in files,
  read: (path) => {
    const file = files[path];
    if (file === undefined) throw new Error(`${path} does not exist`);
    return file;
  },
});

const schemas = `import * as Schema from "effect/Schema";
export const DeviceId = Schema.String.annotate({ description: "Device id." });
export const OpenInput = Schema.Struct({ deviceId: DeviceId });
export type OpenInput = typeof OpenInput.Type;
`;

const tools = (imports: string, parameters: string, extra = "") => `${imports}
import { McpSchema, Tool, Toolkit } from "effect/ai";
export const OpenTool = Tool.make("device_open", {
  description: "Open a device.",
  parameters: ${parameters},
  dependencies: [],${extra}
})
  .annotate(Tool.Title, "Open device")
  .annotate(McpSchema.EnabledWhen, () => true);
export const DeviceToolkit = Toolkit.make(OpenTool);
`;

const namedTools = tools(`import { OpenInput } from "@t3tools/contracts";`, "OpenInput");

const repo = (
  toolsSource: string,
  contracts: Readonly<Record<string, string>> = {},
): Record<string, string> => ({
  "packages/contracts/src/index.ts": `export * from "./device.ts";\n`,
  "packages/contracts/src/device.ts": schemas,
  "tools.ts": toolsSource,
  ...Object.fromEntries(
    Object.entries(contracts).map(([path, source]) => [`packages/contracts/src/${path}`, source]),
  ),
});

const diff = (
  upstream: Readonly<Record<string, string>>,
  fork: Readonly<Record<string, string>>,
  overrides: Overrides = {},
) =>
  compareContracts(
    readContract(memorySources(upstream), "tools.ts"),
    readContract(memorySources(fork), "tools.ts"),
    overrides,
  );

const changedSchemas = schemas.replace("Device id.", "Changed id.");

it("compares direct Effect and contracts imports with barrel imports", () => {
  const direct = namedTools.replace('"@t3tools/contracts"', '"@t3tools/contracts/device"').replace(
    'import { McpSchema, Tool, Toolkit } from "effect/ai";',
    `import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";`,
  );
  expect(diff(repo(namedTools), repo(direct))).toEqual([]);
  expect(diff(repo(namedTools), repo(direct, { "device.ts": changedSchemas }))).toEqual([
    expect.stringMatching(/^device_open\.parameters: .*Changed id/u),
  ]);
});

it("accepts host wiring changes and a description moved into a const", () => {
  const fork = tools(`import { OpenInput } from "@t3tools/contracts";`, "OpenInput")
    .replace(`description: "Open a device.",`, `description: openHelp,`)
    .replace(`dependencies: [],`, `dependencies: [OpenInput],`)
    .replace(`  .annotate(McpSchema.EnabledWhen, () => true);`, `  .addDependency(OpenInput);`)
    .replace(
      `export const OpenTool`,
      `const openHelp = "Open a " + "device.";\nexport const OpenTool`,
    );
  expect(diff(repo(namedTools), repo(fork))).toEqual([]);
});

it("finds a schema change behind a named import, a namespace import and a named re-export", () => {
  expect(diff(repo(namedTools), repo(namedTools, { "device.ts": changedSchemas }))).toEqual([
    expect.stringMatching(/^device_open\.parameters: .*Changed id/u),
  ]);
  const namespaced = tools(
    `import * as Contracts from "@t3tools/contracts";`,
    "Contracts.OpenInput",
  );
  expect(diff(repo(namespaced), repo(namespaced, { "device.ts": changedSchemas }))).toEqual([
    expect.stringMatching(/^device_open\.parameters: .*Changed id/u),
  ]);
  const shadowed = repo(namedTools, {
    "index.ts": `export * from "./device.ts";\nexport { OpenInput } from "./shadow.ts";\n`,
    "shadow.ts": changedSchemas,
  });
  expect(diff(repo(namedTools), shadowed)).toEqual([
    expect.stringMatching(/^device_open\.parameters: /u),
  ]);
});

it("follows schemas through the device package's schemas export", () => {
  const withSchemas = (fork: Record<string, string>, source: string) => ({
    ...fork,
    [forkSchemasPath]: source,
  });
  const viaPackage = {
    "tools.ts": tools(`import { OpenInput } from "${deviceSchemasModule}";`, "OpenInput"),
  };
  const viaContracts = repo(namedTools, {
    "device.ts": `export * from "${deviceSchemasModule}";\n`,
  });
  for (const fork of [viaPackage, viaContracts]) {
    expect(diff(repo(namedTools), withSchemas(fork, schemas))).toEqual([]);
    expect(diff(repo(namedTools), withSchemas(fork, changedSchemas))).toEqual([
      expect.stringMatching(/^device_open\.parameters: .*Changed id/u),
    ]);
  }
});

it("ignores a private binding that shares a schema's name", () => {
  const fork = repo(namedTools, {
    "index.ts": `export * from "./private.ts";\nexport * from "./device.ts";\n`,
    "private.ts": `const OpenInput = 1;\nexport const used = OpenInput;\n`,
  });
  expect(diff(repo(namedTools), fork)).toEqual([]);
});

it("finds a change inside a reference cycle whichever tool reaches it first", () => {
  const cyclic = `import * as Schema from "effect/Schema";
export const Node: Schema.Schema<unknown> = Schema.suspend(() => Tree).annotate({ description: "Node." });
export const Tree = Schema.Struct({ child: Schema.optional(Node) });
`;
  const twoTools = `import { Node, Tree } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
export const OpenTool = Tool.make("device_open", { parameters: Node });
export const CloseTool = Tool.make("device_close", { parameters: Tree });
export const DeviceToolkit = Toolkit.make(OpenTool, CloseTool);
`;
  const mismatches = diff(
    repo(twoTools, { "device.ts": cyclic }),
    repo(twoTools, { "device.ts": cyclic.replace("Node.", "Changed node.") }),
  );
  expect(mismatches).toContainEqual(expect.stringMatching(/^device_close\.parameters: /u));
});

it("finds a changed operator and a rewired cycle", () => {
  const signed = schemas.replace(
    `Schema.String.annotate`,
    `Schema.Number.check(Schema.isGreaterThan(-1)).annotate`,
  );
  expect(
    diff(
      repo(namedTools, { "device.ts": signed }),
      repo(namedTools, { "device.ts": signed.replace("(-1)", "(+1)") }),
    ),
  ).toEqual([expect.stringMatching(/^device_open\.parameters: /u)]);
  const tree = `import * as Schema from "effect/Schema";
import { Node as Leaf } from "./leaf.ts";
export const Node: Schema.Schema<unknown> = Schema.Struct({ leaf: Schema.suspend(() => Leaf) });
`;
  const leaf = `import * as Schema from "effect/Schema";
import { Node as Tree } from "./device.ts";
export const Node: Schema.Schema<unknown> = Schema.Struct({ next: Schema.suspend(() => Tree) });
`;
  const nodeTools = namedTools.replace(/OpenInput/gu, "Node");
  expect(
    diff(
      repo(nodeTools, { "device.ts": tree, "leaf.ts": leaf }),
      repo(nodeTools, {
        "device.ts": tree,
        "leaf.ts": leaf.replace("suspend(() => Tree)", "suspend(() => Node)"),
      }),
    ),
  ).toEqual([expect.stringMatching(/^device_open\.parameters: /u)]);
});

it("finds a renamed shorthand field and stops on a circular re-export", () => {
  const field = (name: string) => `import * as Schema from "effect/Schema";
import { DeviceId as ${name} } from "./ids.ts";
export const OpenInput = Schema.Struct({ ${name} });
`;
  const ids = `import * as Schema from "effect/Schema";\nexport const DeviceId = Schema.String;\n`;
  expect(
    diff(
      repo(namedTools, { "device.ts": field("deviceId"), "ids.ts": ids }),
      repo(namedTools, { "device.ts": field("id"), "ids.ts": ids }),
    ),
  ).toEqual([expect.stringMatching(/^device_open\.parameters: /u)]);
  const circular = repo(namedTools, {
    "index.ts": `export { OpenInput } from "./a.ts";\n`,
    "a.ts": `export { OpenInput } from "./b.ts";\n`,
    "b.ts": `export { OpenInput } from "./a.ts";\n`,
  });
  expect(() => diff(repo(namedTools), circular)).toThrow(/circular re-export of OpenInput/u);
});

it("compares every Tool.make option except dependencies", () => {
  expect(
    diff(
      repo(namedTools),
      repo(
        tools(
          `import { OpenInput } from "@t3tools/contracts";`,
          "OpenInput",
          "\n  needsApproval: true,",
        ),
      ),
    ),
  ).toEqual([expect.stringMatching(/^device_open\.needsApproval: /u)]);
});

it("fails on forms it cannot compare", () => {
  const computed = namedTools.replace(
    `description: "Open a device.",`,
    `["descr" + "iption"]: "Open a device.",`,
  );
  expect(() => diff(repo(namedTools), repo(computed))).toThrow(
    /unsupported Tool\.make config entry/u,
  );
  const piped = namedTools.replace(
    `  .annotate(McpSchema.EnabledWhen, () => true);`,
    `  .pipe((tool) => tool);`,
  );
  expect(() => diff(repo(namedTools), repo(piped))).toThrow(
    /Tool\.make outside a top-level tool declaration/u,
  );
  const unimported = namedTools.replace(`import { OpenInput } from "@t3tools/contracts";`, "");
  expect(() => diff(repo(namedTools), repo(unimported))).toThrow(/reference OpenInput/u);
  const workspace = tools(`import { OpenInput } from "@t3tools/shared/device";`, "OpenInput");
  expect(() => diff(repo(namedTools), repo(workspace))).toThrow(/Cannot resolve OpenInput/u);
  const duplicate = namedTools.replace(
    "export const DeviceToolkit",
    `export const Again = Tool.make("device_open", { description: "Again." });\nexport const DeviceToolkit`,
  );
  expect(() => diff(repo(namedTools), repo(duplicate))).toThrow(
    /second definition of device_open/u,
  );
});

it("holds an override to the upstream text it replaces", () => {
  const overrides = { device_open: { description: "Open a device." } };
  const forked = repo(namedTools.replace(`"Open a device."`, `"Open a device, then drive it."`));
  expect(diff(repo(namedTools), forked, overrides)).toEqual([]);
  expect(diff(repo(namedTools), repo(namedTools), overrides)).toEqual([
    "device_open.description: matches upstream again; drop its override",
  ]);
  expect(
    diff(repo(namedTools.replace(`"Open a device."`, `"Open it."`)), forked, overrides),
  ).toEqual(["device_open.description: upstream changed the text this fork overrides"]);
  const removed = repo(namedTools.replace(`  description: "Open a device.",\n`, ""));
  expect(diff(repo(namedTools), removed, overrides)).toEqual([
    "device_open.description: an overridden field must be a static string",
  ]);
  expect(
    diff(repo(namedTools), forked, { ...overrides, device_close: { description: "x" } }),
  ).toEqual(["device_close.description: the override matches no field on both sides"]);
});

it("finds an upstream prompt change and a fork prompt in any declaration form", () => {
  const deviation = [{ path: "prompt.ts", declaration: "rules", upstreamText: "rules.txt" }];
  const recorded = () => "`Use the device tools.`";
  const compare = (upstream: string, fork?: string) =>
    comparePromptDeviations(
      memorySources({ "prompt.ts": upstream }),
      memorySources(fork === undefined ? {} : { "prompt.ts": fork }),
      deviation,
      recorded,
    );
  const unchanged = "export const rules = `Use the device tools.`;\n";
  expect(compare(unchanged)).toEqual([]);
  expect(compare(unchanged, "export const other = 1;\n")).toEqual([]);
  expect(compare("export const rules = `Use the device tools first.`;\n")).toEqual([
    "prompt.ts#rules: upstream changed the prompt the fork replaces; port it, then update rules.txt",
  ]);
  expect(compare("export function rules() {\n  return `Use the device tools.`;\n}\n")).toEqual([
    "prompt.ts#rules: upstream changed the prompt the fork replaces; port it, then update rules.txt",
  ]);
  for (const upstream of ["export const other = 1;\n", undefined]) {
    expect(
      comparePromptDeviations(
        memorySources(upstream === undefined ? {} : { "prompt.ts": upstream }),
        memorySources({}),
        deviation,
        recorded,
      ),
    ).toEqual(["prompt.ts#rules: upstream no longer defines it; drop the deviation"]);
  }
  for (const fork of [
    unchanged,
    "export function rules() {\n  return `Use the device tools.`;\n}\n",
    "export class rules {}\n",
  ]) {
    expect(compare(unchanged, fork)).toEqual([
      "prompt.ts#rules: the fork defines it again; drop the deviation",
    ]);
  }
});
