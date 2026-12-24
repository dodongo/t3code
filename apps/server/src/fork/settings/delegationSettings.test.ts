import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";

const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-fork-settings-test-" })),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("fork settings", (it) => {
  it.effect("persists delegation settings and replaces the whole block on update", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const defaults = { providerByVendor: {}, profiles: {} };
      assert.deepEqual((yield* service.getSettings).delegation, defaults);
      const initial = yield* decodeServerSettingsPatch({
        delegation: {
          providerByVendor: { openai: "pi-primary", google: "antigravity" },
          profiles: {
            worker: {
              model: "openai:amazon-bedrock/global.openai.gpt-test:nightly",
              options: { thinking: "high" },
              fallbacks: [
                { model: "google:gemini-test", options: { thinking: "low" } },
                { model: "openai:other", providerInstanceId: "pi-spare" },
              ],
              excludedModels: ["test-model"],
              deniedSkills: ["git-work", "team:plugin:git-work"],
              checkout: "worktree",
            },
            reviewer: { model: "google:gemini-test", deniedSkills: [], checkout: "shared" },
          },
        },
      });
      yield* service.updateSettings(initial);
      const persisted = yield* fs
        .readFileString(config.settingsPath)
        .pipe(Effect.flatMap(decodeServerSettingsJson));
      assert.deepEqual(persisted.delegation, initial.delegation);
      const replacement = yield* decodeServerSettingsPatch({
        delegation: {
          providerByVendor: { openai: "pi-primary" },
          profiles: {
            worker: {
              model: "openai:amazon-bedrock/global.openai.gpt-test:nightly",
              deniedSkills: [],
              checkout: "shared",
            },
          },
        },
      });
      const updated = yield* service.updateSettings(replacement);
      assert.deepEqual(updated.delegation, replacement.delegation);
      const unrelated = yield* service.updateSettings({ defaultAutoPull: true });
      assert.deepEqual(unrelated.delegation, replacement.delegation);
      yield* service.updateSettings({ delegation: defaults });
      const cleared = yield* fs
        .readFileString(config.settingsPath)
        .pipe(Effect.flatMap(decodeServerSettingsJson));
      assert.deepEqual(cleared.delegation, defaults);
      assert.isTrue(cleared.defaultAutoPull);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reloads delegation instructions with empty maps after an unrelated save", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const delegation = {
        instructions: "Keep changes focused.",
        mainOrchestratorInstructions: "Track follow-ups.",
        providerByVendor: {},
        profiles: {},
      };
      yield* service.updateSettings({ delegation });
      yield* service.updateSettings({ defaultAutoPull: true });
      const reloaded = yield* fs
        .readFileString(config.settingsPath)
        .pipe(Effect.flatMap(decodeServerSettingsJson));
      assert.deepEqual(reloaded.delegation, delegation);
      assert.isTrue(reloaded.defaultAutoPull);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reloads agent policy values from a running server's settings file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const layer = layerServerSettings().pipe(
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            watch: (_path, options) =>
              Stream.unwrap(
                Effect.sync(() => {
                  options?.onReady?.();
                  return Stream.fromQueue(events);
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* service.start;
        assert.deepEqual((yield* service.getSettings).delegation, {
          providerByVendor: {},
          profiles: {},
        });
        const delegation = {
          providerByVendor: {},
          profiles: {
            reviewer: {
              model: "openai:reviewer",
              checkout: "shared",
              deniedSkills: [],
              reviewLoop: {
                maxRounds: 2,
                maxLowScores: 1,
                lowScore: 3,
                approveScore: 5,
                stopInstruction: "Review a smaller change.",
              },
            },
          },
          timeLimit: {
            firstMessageText: "Finish in {minutes} minutes.",
          },
        } as const;
        const changes = yield* service.subscribeChanges;
        const changed = yield* changes.pipe(Stream.runHead, Effect.forkChild);
        yield* fs.writeFileString(settingsPath, JSON.stringify({ delegation }));
        yield* Queue.offer(events, { _tag: "Update", path: "settings.json" });
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(changed);
        assert.deepEqual((yield* service.getSettings).delegation, delegation);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("rejects incomplete or invalid delegation settings in both settings and patches", () =>
    Effect.gen(function* () {
      const valid = { model: "openai:pi-model", deniedSkills: [], checkout: "shared" };
      for (const delegation of [
        { providerByVendor: { other: "pi" }, profiles: {} },
        { providerByVendor: { openai: "not an instance ID" }, profiles: {} },
        { providerByVendor: {}, profiles: { ["a".repeat(65)]: valid } },
        ...[
          { model: "other:pi-model" },
          { model: "openai:" },
          { model: "openai: pi-model" },
          { model: "openai:pi-model " },
          { model: "openai:\0pi-model" },
          { deniedSkills: undefined },
          { checkout: undefined },
          { deniedSkills: ["skill", "skill"] },
          { deniedSkills: ["plugin::skill"] },
          { deniedSkills: ["plugin:*"] },
          { deniedSkills: ["Skill(skill:git-work)"] },
          { options: { thinking: 1024 } },
          { options: { effort: "high" } },
          { fallbacks: [{ model: "other:missing" }] },
          { fallbacks: [{ model: "google:other", options: { effort: "high" } }] },
          { fallbacks: [{ model: "openai:other", deniedSkills: [] }] },
          { fallbacks: [{ model: "openai:other", providerInstanceId: "not an instance" }] },
          { excludedModels: [""] },
        ].map((fields) => ({
          providerByVendor: {},
          profiles: { worker: { ...valid, ...fields } },
        })),
      ]) {
        yield* decodeServerSettings({ delegation }).pipe(Effect.flip);
        yield* decodeServerSettingsPatch({ delegation }).pipe(Effect.flip);
      }
    }),
  );

  it.effect("retains the whole delegation block under nested policy defaults", () => {
    const delegation = {
      providerByVendor: {},
      profiles: {},
    };
    return Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(config.settingsPath, JSON.stringify({ delegation }));

      yield* service.updateProviderInstance({
        operation: "create",
        instanceId: ProviderInstanceId.make("pi-review"),
        instance: { driver: ProviderDriverKind.make("pi") },
      });
      assert.deepInclude(decodeJson(yield* fs.readFileString(config.settingsPath)), {
        delegation,
      });
      assert.deepEqual((yield* service.getSettings).delegation, delegation);
    }).pipe(
      Effect.provide(
        layerServerSettings({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            "delegation.providerByVendor": {
              value: delegation.providerByVendor,
              locked: false,
            },
            "delegation.profiles": { value: delegation.profiles, locked: false },
          },
        }),
      ),
    );
  });
});
