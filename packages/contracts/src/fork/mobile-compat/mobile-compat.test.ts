import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import * as contracts from "../../index.ts";
import * as relay from "../../relay.ts";
import * as settings from "../../settings.ts";
import * as Representation from "effect/SchemaRepresentation";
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
  "secrets.answerRequest error[0].reason": ["file_unsupported"],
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
  const visited = new Set<string>();
  const nodeAt = (nodes: readonly WireNode[], id: number): WireNode => {
    const node = nodes[id];
    if (!node) throw new Error(`Missing wire node ${id}`);
    return node;
  };
  const compare = (oldId: number, newId: number, path: string) => {
    const pair = `${oldId}:${newId}`;
    if (visited.has(pair)) return;
    visited.add(pair);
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
    const newChildren = (after.children ?? []).filter((id) => {
      const node = nodeAt(current.nodes, id);
      return (
        before.kind !== "Union" ||
        node.kind !== "Literal:string" ||
        !known.includes(node.value ?? "")
      );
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
  };
  for (const [name, root] of Object.entries(pinned.roots)) {
    const next = current.roots[name];
    if (next === undefined) differences.add(`${name}: removed`);
    else compare(root, next, name);
  }
  expect([...differences]).toEqual([]);
});

it("decodes the projected browser secret card in the stable mobile wire format", () => {
  const codec = Schema.make<Schema.Codec<unknown>>(
    Representation.fromRepresentation(Representation.fromJson(pinned.secretCard), {
      revivers: [Representation.isIntReviver, Representation.isGreaterThanOrEqualToReviver],
    }).ast,
  );
  const current = contracts.OrchestrationV2TurnItemJson;
  const card = Schema.decodeSync(current)({
    type: "secret_request",
    id: "secret-card",
    threadId: "thread",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "cancelled",
    title: "Secret request",
    label: "Sign-in code",
    reason: "Sign in",
    delivery: "browser",
    secretStatus: "cancelled",
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  if (card.type !== "secret_request") throw new Error("Expected a secret request card");
  const encode = Schema.encodeSync(current);
  const decodePinned = Schema.decodeUnknownSync(codec);
  expect(() => decodePinned(encode(card))).toThrow();
  const { delivery: _delivery, ...wireCard } = card;
  const projected = encode({ ...wireCard, fillsBrowserField: true });
  expect(projected).toMatchObject({ fillsBrowserField: true });
  expect(decodePinned(projected)).toMatchObject({ id: "secret-card", type: "secret_request" });
  expect(decodePinned(projected)).not.toHaveProperty("delivery");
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

it("records the existing stable-mobile incompatibility for unsupported file delivery", () => {
  const error = new contracts.SecretRequestError({ reason: "file_unsupported" });
  const encoded = encodeSecretError(error);
  expect(() => decodePinnedSecretError(encoded)).toThrow();
});
