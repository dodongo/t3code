import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import * as contracts from "../../index.ts";
import * as relay from "../../relay.ts";
import * as settings from "../../settings.ts";
import * as pinnedBaseSchemas from "./pinned/baseSchemas.ts";
import * as pinnedKeybindings from "./pinned/keybindings.ts";
import * as pinnedSecretReference from "./pinned/secretReference.ts";
import * as pinnedSecrets from "./pinned/secretRequest.ts";
import pinned from "./pinned/wire.json" with { type: "json" };
import { wireShape, type WireNode } from "./wire-shape.test-support.ts";

const encodeKeybindings = Schema.encodeSync(contracts.ResolvedKeybindingsConfig);
const decodePinnedKeybindings = Schema.decodeUnknownSync(
  pinnedKeybindings.ResolvedKeybindingsConfig,
);
const encodePinnedAnswer = Schema.encodeSync(pinnedSecrets.SecretRequestAnswerInput);
const decodeAnswer = Schema.decodeSync(contracts.SecretRequestAnswerInput);
const encodeSecretError = Schema.encodeSync(contracts.SecretRequestError);
const decodePinnedSecretError = Schema.decodeUnknownSync(pinnedSecrets.SecretRequestError);

const knownAddedLiterals: Readonly<Record<string, readonly string[]>> = {
  "index.OrchestrationV2DomainEvent[18].payload[21].delivery": ["browser"],
  "index.ServerConfig.keybindings[0][0].command": ["voice.cycle", "voice.off"],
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
  "index.ServerConfigStreamEvent[0].config.keybindings[0][0].command": ["voice.cycle", "voice.off"],
  "index.ServerConfigStreamEvent[1].payload.keybindings[0][0].command": [
    "voice.cycle",
    "voice.off",
  ],
  "server.getConfig response.keybindings[0][0].command": ["voice.cycle", "voice.off"],
  "server.upsertKeybinding request.command": ["voice.cycle", "voice.off"],
  "server.upsertKeybinding request.replace[0].command": ["voice.cycle", "voice.off"],
  "server.upsertKeybinding response.keybindings[0][0].command": ["voice.cycle", "voice.off"],
  "server.removeKeybinding request.command": ["voice.cycle", "voice.off"],
  "server.removeKeybinding response.keybindings[0][0].command": ["voice.cycle", "voice.off"],
  "peerLinks.threadItem response.item[21].delivery": ["browser"],
  "subscribeServerConfig stream item[0].config.keybindings[0][0].command": [
    "voice.cycle",
    "voice.off",
  ],
  "subscribeServerConfig stream item[1].payload.keybindings[0][0].command": [
    "voice.cycle",
    "voice.off",
  ],
  "orchestration.getTurnItem response.item[21].delivery": ["browser"],
  "orchestration.getThreadProjection response.turnItems[0][21].delivery": ["browser"],
  "orchestration.getThreadProjection response.visibleTurnItems[0].item[21].delivery": ["browser"],
  "orchestration.launchThread response.projection.turnItems[0][21].delivery": ["browser"],
  "orchestration.launchThread response.projection.visibleTurnItems[0].item[21].delivery": [
    "browser",
  ],
};

const optInMemberTypes: Readonly<Record<string, readonly string[]>> = {
  "index.ServerConfigStreamEvent": ["compactSnapshot"],
  "subscribeServerConfig stream item": ["compactSnapshot"],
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
  expect(current.methods).toMatchObject(pinned.methods);
  const differences = new Set<string>();
  const activePairs = new Set<string>();
  const nodeAt = (nodes: readonly WireNode[], id: number): WireNode => {
    const node = nodes[id];
    if (!node) throw new Error(`Missing wire node ${id}`);
    return node;
  };
  const compare = (oldId: number, newId: number, path: string) => {
    const pair = `${oldId}:${newId}`;
    if (activePairs.has(pair)) return;
    activePairs.add(pair);
    try {
      const before = nodeAt(pinned.nodes, oldId);
      const after = nodeAt(current.nodes, newId);
      if (before.kind !== after.kind || before.value !== after.value) {
        differences.add(`${path}: ${before.value ?? before.kind} → ${after.value ?? after.kind}`);
        return;
      }
      if (before.optional !== after.optional) differences.add(`${path}: key optionality changed`);
      for (const [field, id] of Object.entries(before.fields ?? {})) {
        const next = after.fields?.[field];
        if (next === undefined) differences.add(`${path}.${field}: removed`);
        else compare(id, next, `${path}.${field}`);
      }
      for (const [field, id] of Object.entries(after.fields ?? {})) {
        if (!Object.hasOwn(before.fields ?? {}, field) && !nodeAt(current.nodes, id).optional) {
          differences.add(`${path}.${field}: newly required`);
        }
      }
      const oldChildren = before.children ?? [];
      const known = knownAddedLiterals[path] ?? [];
      const optIn = optInMemberTypes[path] ?? [];
      const newChildren = (after.children ?? []).filter((id) => {
        if (before.kind !== "Union") return true;
        const node = nodeAt(current.nodes, id);
        if (node.kind === "Literal:string") return !known.includes(node.value ?? "");
        const tag = node.fields?.type;
        return tag === undefined || !optIn.includes(nodeAt(current.nodes, tag).value ?? "");
      });

      if (oldChildren.length !== newChildren.length) {
        differences.add(
          `${path}: ${before.kind} member count ${oldChildren.length} → ${newChildren.length}`,
        );
        return;
      }
      for (const [index, id] of oldChildren.entries()) {
        const next = newChildren[index];
        if (next !== undefined) compare(id, next, `${path}[${index}]`);
      }
    } finally {
      activePairs.delete(pair);
    }
  };
  for (const [name, root] of Object.entries(pinned.roots)) {
    const next = current.roots[name];
    if (next === undefined) differences.add(`${name}: removed`);
    else compare(root, next, name);
  }
  expect([...differences]).toEqual([]);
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

it("lets stable mobile drop unknown voice keybindings without rejecting config", () => {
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
    { command: "composer.sendAlternate", shortcut },
  ] as const;
  const encoded = encodeKeybindings(rules);
  expect(decodePinnedKeybindings(encoded)).toEqual([rules[2]]);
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
