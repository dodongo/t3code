import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import * as contracts from "../../index.ts";
import * as relay from "../../relay.ts";
import * as settings from "../../settings.ts";
import * as pinnedBaseSchemas from "./pinned/baseSchemas.ts";
import * as pinnedKeybindings from "./pinned/keybindings.ts";
import * as pinnedSecretReference from "./pinned/secretReference.ts";
import * as pinnedSecrets from "./pinned/secretRequest.ts";
import compactPinned from "./pinned/compact-response-wire.json" with { type: "json" };
import pinned from "./pinned/wire.json" with { type: "json" };
import { optInCompactCodecRoots, wireShape, type WireNode } from "./wire-shape.test-support.ts";

const encodeFullSettings = Schema.encodeSync(Schema.toCodecJson(settings.ServerSettings));
const encodeKeybindings = Schema.encodeSync(contracts.ResolvedKeybindingsConfig);
const decodePinnedKeybindings = Schema.decodeUnknownSync(
  pinnedKeybindings.ResolvedKeybindingsConfig,
);
const encodePinnedAnswer = Schema.encodeSync(pinnedSecrets.SecretRequestAnswerInput);
const decodeAnswer = Schema.decodeSync(contracts.SecretRequestAnswerInput);
const encodeSecretError = Schema.encodeSync(contracts.SecretRequestError);
const decodePinnedSecretError = Schema.decodeUnknownSync(pinnedSecrets.SecretRequestError);

const forwardCompatibleKeybindingCommands = [
  "voice.cycle",
  "voice.off",
  "composer.sendAndNextThread",
];
const elevenLabsOnly = ["elevenlabs"];
const sessionKeyBindingErrors = ["session_key_required"];

const knownAddedLiterals: Readonly<Record<string, readonly string[]>> = {
  "index.CloudSpeechProvider": elevenLabsOnly,
  "index.CloudSpeechError.provider": elevenLabsOnly,
  "index.VoiceTranscriptionDestination[1].provider": elevenLabsOnly,
  "index.EnvironmentHttpCommonError[0].reason": sessionKeyBindingErrors,
  "index.EnvironmentRequestInvalidError.reason": sessionKeyBindingErrors,
  "index.OrchestrationV2DomainEvent[18].payload[21].delivery": ["browser"],
  "index.ServerConfig.keybindings[0][0].command": forwardCompatibleKeybindingCommands,
  "index.OrchestrationV2ProjectedTurnItem.item[21].delivery": ["browser"],
  "index.OrchestrationV2ThreadDetailSnapshot.projection.turnItems[0][21].delivery": ["browser"],
  "index.OrchestrationV2ThreadDetailSnapshot.projection.visibleTurnItems[0].item[21].delivery": [
    "browser",
  ],
  "index.OrchestrationV2ThreadProjection.turnItems[0][21].delivery": ["browser"],
  "index.OrchestrationV2ThreadProjection.visibleTurnItems[0].item[21].delivery": ["browser"],
  "index.OrchestrationV2ThreadProjectionJson.turnItems[0][21].delivery": ["browser"],
  "index.OrchestrationV2ThreadProjectionJson.visibleTurnItems[0].item[21].delivery": ["browser"],
  "index.OrchestrationV2TurnItem[21].delivery": ["browser"],
  "index.ServerConfigStreamEvent[0].config.keybindings[0][0].command":
    forwardCompatibleKeybindingCommands,
  "index.ServerConfigStreamEvent[1].payload.keybindings[0][0].command":
    forwardCompatibleKeybindingCommands,
  "server.getConfig response.keybindings[0][0].command": forwardCompatibleKeybindingCommands,
  "server.upsertKeybinding request.command": forwardCompatibleKeybindingCommands,
  "server.upsertKeybinding request.replace[0].command": forwardCompatibleKeybindingCommands,
  "server.upsertKeybinding response.keybindings[0][0].command": forwardCompatibleKeybindingCommands,
  "server.removeKeybinding request.command": forwardCompatibleKeybindingCommands,
  "server.removeKeybinding response.keybindings[0][0].command": forwardCompatibleKeybindingCommands,
  "peerLinks.threadItem response.item[21].delivery": ["browser"],
  "subscribeServerConfig stream item[0].config.keybindings[0][0].command":
    forwardCompatibleKeybindingCommands,
  "subscribeServerConfig stream item[1].payload.keybindings[0][0].command":
    forwardCompatibleKeybindingCommands,
  "orchestration.getTurnItem response.item[21].delivery": ["browser"],
  "orchestration.getThreadProjection response.turnItems[0][21].delivery": ["browser"],
  "orchestration.getThreadProjection response.visibleTurnItems[0].item[21].delivery": ["browser"],
  "orchestration.launchThread response.projection.turnItems[0][21].delivery": ["browser"],
  "orchestration.launchThread response.projection.visibleTurnItems[0].item[21].delivery": [
    "browser",
  ],
};

const optInConfigEvents = [
  "compactSnapshot",
  "settingsPatched",
  "discoveryUpdated",
  "checkStampsUpdated",
];
const relayErrorsFromHostEnrollmentOrServerPublishing = [
  "RelayAgentActivityPublishRateLimitedError",
  "RelayHostRequestInvalidError",
  "RelayHostRequestNotFoundError",
  "RelayHostRequestConflictError",
  "RelayHostRequestRateLimitedError",
];
const optInShellDeltaEvents = ["cursor", "thread.patched"];
const commandsOlderClientsNeverSend = ["thread.group.set"];
const knownAddedUnionTags: Readonly<Record<string, readonly string[]>> = {
  "index.ServerConfigStreamEvent": optInConfigEvents,
  "subscribeServerConfig stream item": optInConfigEvents,
  "relay.RelayProtectedError": relayErrorsFromHostEnrollmentOrServerPublishing,
  "index.OrchestrationV2ShellStreamItem": optInShellDeltaEvents,
  "orchestration.subscribeShell stream item": optInShellDeltaEvents,
  "index.OrchestrationV2Command": commandsOlderClientsNeverSend,
  "orchestration.dispatchCommand request": commandsOlderClientsNeverSend,
};

const responsesGatedByRequestFlags: Readonly<
  Record<string, { readonly requestFlag: string; readonly memberField: string }>
> = {
  "pullRequests.subscribeRefreshes stream item": { requestFlag: "scoped", memberField: "revision" },
  "vcs.refreshStatus response": { requestFlag: "omitResult", memberField: "omitted" },
};

const modules: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  index: contracts,
  relay,
  settings,
};

it("keeps the release fixture's runtime exports intact", () => {
  const sources = {
    baseSchemas: pinnedBaseSchemas,
    keybindings: pinnedKeybindings,
    secretReference: pinnedSecretReference,
    secretRequest: pinnedSecrets,
  };
  expect(
    Object.fromEntries(
      Object.entries(sources).map(([file, api]) => [file, Object.keys(api).sort()]),
    ),
  ).toEqual(pinned.sourceExports);
});

it("keeps the stable mobile WebSocket methods and wire shapes", () => {
  const schemas: Record<string, Schema.Constraint> = {};
  for (const name of Object.keys(pinned.roots)) {
    const [module, symbol] = name.split(".");
    if (!module || !symbol || !Object.hasOwn(modules, module)) continue;
    const schema = modules[module]?.[symbol];
    expect(Schema.isSchema(schema), name).toBe(true);
    if (Schema.isSchema(schema)) schemas[name] = schema;
  }
  const current = wireShape(contracts.WS_METHODS, contracts.WsRpcGroup.requests, schemas);
  const compactCurrent = wireShape(
    contracts.WS_METHODS,
    contracts.WsRpcGroup.requests,
    schemas,
    optInCompactCodecRoots,
  );
  expect(compactPinned.release).toEqual(pinned.release);
  expect(Object.keys(compactPinned.roots).sort()).toEqual([...optInCompactCodecRoots].sort());
  expect(current.methods).toMatchObject(pinned.methods);
  const differences = new Set<string>();
  const activePairs = new Set<string>();
  const nodeAt = (nodes: readonly WireNode[], id: number): WireNode => {
    const node = nodes[id];
    if (!node) throw new Error(`Missing wire node ${id}`);
    return node;
  };
  const compare = (oldId: number, newId: number, path: string, jsonCodec: boolean) => {
    const pair = `${oldId}:${newId}`;
    if (activePairs.has(pair)) return;
    activePairs.add(pair);
    try {
      const oldNodes: readonly WireNode[] = jsonCodec ? compactPinned.nodes : pinned.nodes;
      const newNodes = jsonCodec ? compactCurrent.nodes : current.nodes;
      const before = nodeAt(oldNodes, oldId);
      const after = nodeAt(newNodes, newId);
      const optIn = responsesGatedByRequestFlags[path];
      if (optIn !== undefined && after.kind === "Union" && after.children?.length === 2) {
        const legacy = after.children.filter(
          (id) => !Object.hasOwn(nodeAt(newNodes, id).fields ?? {}, optIn.memberField),
        );
        const requestRoot = `${path.split(" ")[0]} request`;
        const oldRequest = pinned.roots[requestRoot as keyof typeof pinned.roots];
        const newRequest = current.roots[requestRoot];
        if (oldRequest === undefined || newRequest === undefined)
          throw new Error(`Missing ${requestRoot}`);
        expect(nodeAt(pinned.nodes, oldRequest).fields?.[optIn.requestFlag]).toBeUndefined();
        const flag = nodeAt(current.nodes, newRequest).fields?.[optIn.requestFlag];
        expect(flag === undefined ? undefined : nodeAt(current.nodes, flag).optional).toBe(true);
        if (legacy.length === 1 && legacy[0] !== undefined) {
          compare(oldId, legacy[0], path, jsonCodec);
          return;
        }
      }
      if (before.kind !== after.kind || before.value !== after.value) {
        differences.add(`${path}: ${before.value ?? before.kind} → ${after.value ?? after.kind}`);
        return;
      }
      if (before.optional !== after.optional) differences.add(`${path}: key optionality changed`);
      for (const [field, id] of Object.entries(before.fields ?? {})) {
        const next = after.fields?.[field];
        if (next === undefined) differences.add(`${path}.${field}: removed`);
        else compare(id, next, `${path}.${field}`, jsonCodec);
      }
      for (const [field, id] of Object.entries(after.fields ?? {})) {
        if (!Object.hasOwn(before.fields ?? {}, field) && !nodeAt(newNodes, id).optional) {
          differences.add(`${path}.${field}: newly required`);
        }
      }
      const oldChildren = before.children ?? [];
      const known = knownAddedLiterals[path] ?? [];
      const addedTags = knownAddedUnionTags[path] ?? [];
      const newChildren = (after.children ?? []).filter((id) => {
        if (before.kind !== "Union") return true;
        const node = nodeAt(newNodes, id);
        if (node.kind === "Literal:string") return !known.includes(node.value ?? "");
        const tag = node.fields?.type ?? node.fields?.kind ?? node.fields?._tag;
        return tag === undefined || !addedTags.includes(nodeAt(newNodes, tag).value ?? "");
      });

      if (oldChildren.length !== newChildren.length) {
        differences.add(
          `${path}: ${before.kind} member count ${oldChildren.length} → ${newChildren.length}`,
        );
        return;
      }
      for (const [index, id] of oldChildren.entries()) {
        const next = newChildren[index];
        if (next !== undefined) compare(id, next, `${path}[${index}]`, jsonCodec);
      }
    } finally {
      activePairs.delete(pair);
    }
  };
  for (const [name, root] of Object.entries(pinned.roots)) {
    if (optInCompactCodecRoots.has(name)) continue;
    const next = current.roots[name];
    if (next === undefined) differences.add(`${name}: removed`);
    else compare(root, next, name, false);
  }
  for (const [name, root] of Object.entries(compactPinned.roots)) {
    const next = compactCurrent.roots[name];
    if (next === undefined) differences.add(`${name}: removed`);
    else compare(root, next, name, true);
  }
  expect([...differences]).toEqual([]);
});

const shellSnapshot = { schemaVersion: 1, snapshotSequence: 2, projects: [], threads: [] };

it.each([
  {
    name: "archived shell snapshot",
    schema: contracts.OrchestrationV2ArchivedShellSnapshot,
    plain: shellSnapshot,
    compact: { schemaVersion: 1, snapshotSequence: 2, compactShell: true },
  },
  {
    name: "thread family",
    schema: contracts.OrchestrationV2ThreadFamily,
    plain: { snapshotSequence: 2, threads: [] },
    compact: { snapshotSequence: 2, compactShell: true },
  },
  {
    name: "older settled threads page",
    schema: contracts.OrchestrationV2OlderSettledThreadsPage,
    plain: { snapshotSequence: 2, threads: [], counts: [] },
    compact: { snapshotSequence: 2, compactShell: true },
  },
  {
    name: "shell stream snapshot",
    schema: contracts.OrchestrationV2ShellStreamItem,
    plain: { kind: "snapshot", snapshot: { ...shellSnapshot, archivedThreads: [] } },
    compact: {
      kind: "snapshot",
      snapshot: { schemaVersion: 1, snapshotSequence: 2 },
      compactShell: true,
    },
  },
])("encodes the full $name unless compact shell is selected", ({ schema, plain, compact }) => {
  const codec = Schema.toCodecJson(schema);
  const encode = Schema.encodeUnknownSync(codec);
  const decode = Schema.decodeUnknownSync(codec);
  expect(encode(plain)).toEqual(plain);
  expect(encode({ ...plain, compactShell: true })).toEqual(compact);
  expect(decode(structuredClone(compact))).toEqual(plain);
  expect(() => decode({ compactShell: true })).toThrow();
});

it("encodes full updated settings unless sparse settings are selected", () => {
  const codec = Schema.toCodecJson(settings.ServerSettingsUpdateResult);
  const encode = Schema.encodeUnknownSync(codec);
  const decode = Schema.decodeUnknownSync(codec);
  const full = settings.DEFAULT_SERVER_SETTINGS;
  expect(encode(full)).toEqual(encodeFullSettings(full));
  const sparse = encode({ ...full, sparseWire: true });
  expect(sparse).toEqual({ _tag: "SparseServerSettings", settings: {} });
  expect(decode(sparse)).toEqual(full);
  expect(() =>
    decode({ _tag: "SparseServerSettings", settings: { defaultAutoPull: 17 } }),
  ).toThrow();
});

it("accepts the optional agent worktree preference without changing existing settings", () => {
  const decode = Schema.decodeUnknownSync(settings.DelegationSettings);
  const stable = { providerByVendor: {}, profiles: {} };
  expect(decode(stable)).toEqual(stable);
  expect(decode({ ...stable, agentWorktrees: false })).toEqual({
    ...stable,
    agentWorktrees: false,
  });
});

it("lets stable mobile drop unknown keybinding commands without rejecting config", () => {
  const shortcut = {
    key: "v",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: false,
  };
  const rules = [
    { command: "voice.cycle", shortcut },
    { command: "voice.off", shortcut },
    { command: "composer.sendAndNextThread", shortcut },
    { command: "composer.sendAlternate", shortcut },
  ] as const;
  const encoded = encodeKeybindings(rules);
  expect(decodePinnedKeybindings(encoded)).toEqual([rules[3]]);
});

it("accepts a stable mobile secret request answer", () => {
  const answer = {
    threadId: pinnedSecrets.SecretRequestAnswerInput.fields.threadId.make("thread"),
    turnItemId: pinnedSecrets.SecretRequestAnswerInput.fields.turnItemId.make("secret-card"),
    answer: { type: "decline" },
  } as const;
  const encoded = encodePinnedAnswer(answer);
  expect(decodeAnswer(encoded)).toEqual(answer);
});

it("decodes a file storage failure with the stable mobile secret answer codec", () => {
  const encoded = encodeSecretError(new contracts.SecretRequestError({ reason: "store_failed" }));
  expect(decodePinnedSecretError(encoded).reason).toBe("store_failed");
});
