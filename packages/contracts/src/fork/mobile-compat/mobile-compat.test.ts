import * as contracts from "./stableExports.test-support.ts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { ResolvedKeybindingsConfig } from "../../keybindings.ts";
import { SecretRequestAnswerInput, SecretRequestError } from "../../secretRequest.ts";

import { WS_METHODS, WsRpcGroup } from "../../rpc.ts";

import {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2OlderSettledThreadsPage,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2Command,
} from "../../orchestrationV2.ts";

import { ServerConfigStreamEvent, ServerConfig } from "../../server.ts";

import { EnvironmentId } from "../../baseSchemas.ts";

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
const encodeKeybindings = Schema.encodeSync(ResolvedKeybindingsConfig);
const decodePinnedKeybindings = Schema.decodeUnknownSync(
  pinnedKeybindings.ResolvedKeybindingsConfig,
);
const encodePinnedAnswer = Schema.encodeSync(pinnedSecrets.SecretRequestAnswerInput);
const decodeAnswer = Schema.decodeSync(SecretRequestAnswerInput);
const encodeSecretError = Schema.encodeSync(SecretRequestError);
const decodePinnedSecretError = Schema.decodeUnknownSync(pinnedSecrets.SecretRequestError);

const forwardCompatibleKeybindingCommands = [
  "composer.sendAndNextThread",
  "thread.popout",
  "chat.citeSelection",
  "thread.previousTurn",
  "thread.nextTurn",
  "thread.recent.next",
  "thread.recent.previous",
  "thread.toggleRead",
];
const elevenLabsOnly = ["elevenlabs"];
const previewOpenFailure = ["preview_open_failed"];
const optInProjectCheckStage = ["check-project"];
const editorsOlderClientsDrop = ["xcode"];
const editorsOlderClientsNeverRequest = ["xcode"];
const errorsForEditorsOlderClientsNeverRequest = ["ExternalLauncherProjectNotFoundError"];
const httpOnlyInvalidRequestReasons = ["session_key_required", "project_not_empty"];

const knownAddedLiterals: Readonly<Record<string, readonly string[]>> = {
  "index.ServerConfig.availableEditors[0]": editorsOlderClientsDrop,
  "index.ServerConfigStreamEvent[0].config.availableEditors[0]": editorsOlderClientsDrop,
  "server.getConfig response.availableEditors[0]": editorsOlderClientsDrop,
  "shell.openInEditor request.editor": editorsOlderClientsNeverRequest,
  "shell.openInEditor error[1].editor": editorsOlderClientsNeverRequest,
  "shell.openInEditor error[2].editor": editorsOlderClientsNeverRequest,
  "shell.openInEditor error[3].editor": editorsOlderClientsNeverRequest,
  "shell.openInEditor error[4].editor": editorsOlderClientsNeverRequest,
  "shell.openInEditor error[6].editor": editorsOlderClientsNeverRequest,
  "subscribeServerConfig stream item[0].config.availableEditors[0]": editorsOlderClientsDrop,
  "index.CloudSpeechProvider": elevenLabsOnly,
  "index.CloudSpeechError.provider": elevenLabsOnly,
  "index.VoiceTranscriptionDestination[1].provider": elevenLabsOnly,
  "index.EnvironmentHttpCommonError[0].reason": httpOnlyInvalidRequestReasons,
  "index.EnvironmentRequestInvalidError.reason": httpOnlyInvalidRequestReasons,
  "index.EnvironmentHttpCommonError[5].reason": previewOpenFailure,
  "index.EnvironmentInternalError.reason": previewOpenFailure,
  "index.WorktreeSetupSnapshot.stages[0].id": optInProjectCheckStage,
  "index.WorktreeSetupStage.id": optInProjectCheckStage,
  "index.WorktreeSetupStageId": optInProjectCheckStage,
  "subscribeWorktreeSetup stream item[0].stages[0].id": optInProjectCheckStage,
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
  "shell.openInEditor error": errorsForEditorsOlderClientsNeverRequest,
};

const conditionalTextGeneratorUpdatePaths = new Set([
  "index.ServerSettingsPatch.textGenerators[1]",
  "server.updateSettings request.patch.textGenerators[1]",
]);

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
  const current = wireShape(WS_METHODS, WsRpcGroup.requests, schemas);
  const compactCurrent = wireShape(
    WS_METHODS,
    WsRpcGroup.requests,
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
      const acceptsOmittedWorktreeBaseRef =
        path === "orchestration.launchThread request.workspaceStrategy[2].baseRef" &&
        !before.optional &&
        after.optional;
      if (before.optional !== after.optional && !acceptsOmittedWorktreeBaseRef)
        differences.add(`${path}: key optionality changed`);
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
        if (
          (path === "index.OrchestrationV2Command[21].continuation" ||
            path === "orchestration.dispatchCommand request[21].continuation") &&
          node.kind === "Objects" &&
          node.fields?.resumeRunId !== undefined
        ) {
          expect(Object.keys(node.fields).sort()).toEqual(["messageId", "resumeRunId"]);
          for (const field of Object.values(node.fields)) {
            expect(nodeAt(newNodes, field)).toEqual({ kind: "String" });
          }
          return false;
        }
        if (conditionalTextGeneratorUpdatePaths.has(path) && node.kind === "Objects") {
          const update = node.fields?.update;
          if (update !== undefined && Object.keys(node.fields ?? {}).length === 1) {
            const legacy = oldChildren.find((child) => nodeAt(oldNodes, child).kind === "Objects");
            if (legacy === undefined) throw new Error(`Missing legacy generator at ${path}`);
            compare(legacy, update, `${path}.update`, jsonCodec);
            return false;
          }
        }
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
    schema: OrchestrationV2ArchivedShellSnapshot,
    plain: shellSnapshot,
    compact: { schemaVersion: 1, snapshotSequence: 2, compactShell: true },
  },
  {
    name: "thread family",
    schema: OrchestrationV2ThreadFamily,
    plain: { snapshotSequence: 2, threads: [] },
    compact: { snapshotSequence: 2, compactShell: true },
  },
  {
    name: "older settled threads page",
    schema: OrchestrationV2OlderSettledThreadsPage,
    plain: { snapshotSequence: 2, threads: [], counts: [] },
    compact: { snapshotSequence: 2, compactShell: true },
  },
  {
    name: "shell stream snapshot",
    schema: OrchestrationV2ShellStreamItem,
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

it.each([true, false])(
  "keeps linked-environment availability (%s) in full settings replies",
  (enabled) => {
    const full = { ...settings.DEFAULT_SERVER_SETTINGS, linkedEnvironmentsEnabled: enabled };
    const decodeLegacyLinks = Schema.decodeUnknownSync(
      Schema.Struct({ linkedEnvironmentsEnabled: Schema.Boolean }),
    );
    const expected = { linkedEnvironmentsEnabled: enabled };
    const encodeUpdate = Schema.encodeUnknownSync(
      Schema.toCodecJson(settings.ServerSettingsUpdateResult),
    );
    const encodeEvent = Schema.encodeUnknownSync(Schema.toCodecJson(ServerConfigStreamEvent));
    const config = ServerConfig.make({
      environment: {
        environmentId: EnvironmentId.make("env"),
        label: "Env",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd: "/tmp",
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: full,
    });

    const encodeConfig = Schema.encodeSync(Schema.toCodecJson(ServerConfig));
    expect(encodeConfig(config)).toMatchObject({ settings: expected });
    expect(encodeEvent({ version: 1, type: "snapshot", config })).toMatchObject({
      config: { settings: expected },
    });
    expect(decodeLegacyLinks(encodeFullSettings(full))).toEqual(expected);
    expect(decodeLegacyLinks(encodeUpdate(full))).toEqual(expected);
    const event = encodeEvent({ version: 1, type: "settingsUpdated", payload: { settings: full } });
    expect(event).toMatchObject({ payload: { settings: expected } });
    expect(settings.decodeSparseServerSettings(settings.encodeSparseServerSettings(full))).toEqual(
      full,
    );
  },
);

it("accepts the retired mobile toggle without dropping the rest of the patch", () => {
  const request = WsRpcGroup.requests.get(WS_METHODS.serverUpdateSettings);
  if (!request) throw new Error("Missing server.updateSettings");
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(request.payloadSchema));
  for (const linkedEnvironmentsEnabled of [true, false]) {
    expect(decode({ patch: { linkedEnvironmentsEnabled } })).toEqual({
      patch: { linkedEnvironmentsEnabled },
    });
    expect(decode({ patch: { linkedEnvironmentsEnabled, defaultAutoPull: true } })).toEqual({
      patch: { linkedEnvironmentsEnabled, defaultAutoPull: true },
    });
  }
  expect(() => decode({ patch: { linkedEnvironmentsEnabled: "true" } })).toThrow();
});

it("still accepts pinned text generator writes and removals alongside conditional updates", () => {
  const generator = {
    kind: "openaiCompatible",
    label: "Example",
    apiKey: "",
    baseUrl: "https://example.com/v1",
    enabled: true,
  };
  const patch = {
    textGenerators: { legacy: generator, removed: null, conditional: { update: generator } },
  };
  const decode = Schema.decodeUnknownSync(Schema.toCodecJson(settings.ClientServerSettingsPatch));
  expect(decode(patch)).toEqual(patch);
  expect(() =>
    decode({ textGenerators: { conditional: { update: { kind: "openaiCompatible" } } } }),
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
    { command: "composer.sendAndNextThread", shortcut },
    { command: "thread.popout", shortcut },
    { command: "chat.citeSelection", shortcut },
    { command: "thread.previousTurn", shortcut },
    { command: "thread.nextTurn", shortcut },
    { command: "thread.recent.next", shortcut },
    { command: "thread.recent.previous", shortcut },
    { command: "thread.toggleRead", shortcut },
    { command: "composer.sendAlternate", shortcut },
  ] as const;
  const encoded = encodeKeybindings(rules);
  expect(decodePinnedKeybindings(encoded)).toEqual([
    { command: "composer.sendAlternate", shortcut },
  ]);
});

it("accepts stable text continuations alongside resume requests", () => {
  const decode = Schema.decodeUnknownSync(OrchestrationV2Command);
  const update = { type: "thread.metadata.update", commandId: "command", threadId: "thread" };
  expect(decode(update)).toEqual(update);
  for (const continuation of [
    { messageId: "message", text: "Continue" },
    { messageId: "message", resumeRunId: "run" },
  ]) {
    const command = { ...update, continuation };
    expect(decode(command)).toEqual(command);
  }
  expect(() => decode({ ...update, continuation: { messageId: "message" } })).toThrow();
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
  const encoded = encodeSecretError(new SecretRequestError({ reason: "store_failed" }));
  expect(decodePinnedSecretError(encoded).reason).toBe("store_failed");
});
