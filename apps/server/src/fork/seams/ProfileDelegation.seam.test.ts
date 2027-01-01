import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { agentWorkspace } from "../../fork/agentWorktrees/policy.ts";
import { ForkHooks, ForkRefusal } from "../../fork/ForkHooks.ts";
import { layerServerConfig } from "./server-config.test-support.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import {
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { DelegationSettings } from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProfileFallback } from "../orchestration/ProfileFallback.ts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { layerNoRepositoryGit } from "../../../testkit/NoRepositoryGit.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import { type McpInvocationScope, threadLinkFor } from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import {
  layerOrchestratorService,
  parentThreadId,
  childThreadId,
  taskId,
  projectId,
  antigravityInstanceId,
  scope,
  providerSnapshot,
  adapterRegistryLayer,
  parentProjection,
  childProjection,
  driver,
  instanceId,
  modelSelection,
  threadId,
  client,
  liveAdapter,
  delegationUserWords,
  mockDelegationTimeline,
} from "../../mcp/OrchestratorMcpService.test-support.ts";

describe("OrchestratorMcpService delegation profiles and workspaces", () => {
  const opusRoute = { model: "anthropic:claude-opus-5-6", options: { thinking: "high" } } as const;
  const stackTerra = {
    model: "openai:openai-codex/gpt-6.1-terra",
    providerInstanceId: ProviderInstanceId.make("codex-stack"),
    options: { thinking: "high" },
  } as const;
  const bedrockTerra = {
    model: "openai:amazon-bedrock/us.openai.gpt-6.1-terra",
    options: { thinking: "high" },
  } as const;

  it.effect("routes profile defaults and three-vendor overrides through the caller's catalog", () =>
    Effect.gen(function* () {
      const pi = ProviderInstanceId.make("pi-bedrock");
      const defaultPi = ProviderInstanceId.make("pi");
      const claude = ProviderInstanceId.make("claudeAgent");
      const agy = antigravityInstanceId;
      const piReviewer = ProviderInstanceId.make("pi-reviewer");
      const piDisabled = ProviderInstanceId.make("pi-disabled");
      const missingPi = ProviderInstanceId.make("missing-pi");
      const piModel = "amazon-bedrock/openai-test:stable";
      const cwd = "/repo/caller-worktree";
      const providerByVendor = { openai: pi, anthropic: claude, google: agy };
      const worker = {
        model: `openai:${piModel}`,
        options: { thinking: "high" },
        checkout: "shared",
        deniedSkills: [],
      } as const;
      const delegation = {
        providerByVendor,
        profiles: {
          worker,
          restricted: { ...worker, deniedSkills: ["private:skill"] },
          reviewer: {
            model: "openai:review-model",
            providerInstanceId: piReviewer,
            checkout: "shared",
            deniedSkills: [],
          },
          google: { ...worker, model: "google:gemini-test", deniedSkills: ["private:skill"] },
        },
      } satisfies DelegationSettings;
      const models = (
        slug: string,
        id: string,
        aliases: ReadonlyArray<string> = [],
        levels = ["high", "low"],
      ) => [
        {
          slug,
          name: slug,
          aliases,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                type: "select" as const,
                role: "reasoning" as const,
                id,
                label: "Thinking",
                options: levels.map((value) => ({ id: value, label: value })),
              },
            ],
          },
        },
      ];
      const piModels = models(piModel, "thinking", ["openai-alias"]);
      const ftModels: Array<ServerProvider["models"][number]> = [];
      const providers = [
        {
          ...providerSnapshot({ instanceId: defaultPi, driver: ProviderDriverKind.make("pi") }),
          models: ftModels,
        },
        {
          ...providerSnapshot({
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            model: "global-model",
          }),
          workspaceSnapshots: [
            {
              cwd,
              checkedAt: "2026-09-13T00:00:00.000Z",
              slashCommands: [],
              skills: [],
              models: piModels,
            },
          ],
        },
        {
          ...providerSnapshot({
            instanceId: claude,
            driver: ProviderDriverKind.make("claudeAgent"),
          }),
          models: [...models("claude-test", "effort"), ...models("claude-opus-5-6", "effort")],
        },
        {
          ...providerSnapshot({ instanceId: agy, driver: ProviderDriverKind.make("antigravity") }),
          models: models("gemini-test", "live-thinking"),
        },
        {
          ...providerSnapshot({ instanceId: piReviewer, driver: ProviderDriverKind.make("pi") }),
          models: models("review-model", "thinking", ["review-alias"]),
        },
        providerSnapshot({
          instanceId: piDisabled,
          driver: ProviderDriverKind.make("pi"),
          enabled: false,
        }),
      ];
      const inheritedSelection = {
        instanceId: pi,
        model: piModel,
        options: [{ id: "thinking", value: "low" }],
      };
      const caller = { ...scope, thread: { ...scope.thread!, providerInstanceId: pi } };
      const remote = {
        task: "Check the linked machine.",
        userWords: delegationUserWords,
        target: { environmentId: EnvironmentId.make("peer"), model: "peer-model" },
      };
      type Delegation = Extract<OrchestrationV2ServerCommand, { type: "delegated_task.request" }>;
      const dispatched: Delegation[] = [];
      let callerProfile: string | undefined;
      const refreshed: ProviderInstanceId[] = [];
      const rootThreadId = ThreadId.make("thread:preferences-main");
      let nested = false;
      let rootReads = 0;
      const task = (command: Delegation) => ({
        id: taskId,
        threadId: parentThreadId,
        origin: "app_owned" as const,
        childThreadId,
        driver: providers.find(
          (provider) => provider.instanceId === command.modelSelection.instanceId,
        )?.driver,
        providerInstanceId: command.modelSelection.instanceId,
        model: command.modelSelection.model,
        status: "running",
        result: null,
      });
      const settingsLayer = ServerSettings.layerTest({
        delegation,
        providerInstances: {
          [pi]: { driver: "pi", enabled: true },
          [claude]: { driver: "claudeAgent", enabled: true },
          [agy]: { driver: "antigravity", enabled: true },
          [defaultPi]: { driver: "pi", enabled: true },
          [piReviewer]: { driver: "pi", enabled: true },
          [piDisabled]: { driver: "pi", enabled: false },
        },
      });
      const serviceLayer = layerOrchestratorService.pipe(
        Layer.provide(layerServerConfig),
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              ...mockDelegationTimeline(),
              getThreadRecords: (threadId) =>
                Effect.sync(() => {
                  if (threadId === rootThreadId) {
                    rootReads++;
                    return parentProjection([], inheritedSelection);
                  }
                  const latest = dispatched.at(-1);
                  if (threadId === childThreadId)
                    return {
                      ...childProjection,
                      thread: {
                        ...childProjection.thread,
                        modelSelection: latest?.modelSelection ?? inheritedSelection,
                      },
                    };
                  const parent = parentProjection(
                    latest === undefined ? [] : [task(latest)],
                    inheritedSelection,
                  );
                  return {
                    ...parent,
                    thread: {
                      ...parent.thread,
                      worktreePath: cwd,
                      ...(nested
                        ? {
                            lineage: {
                              rootThreadId,
                              parentThreadId: rootThreadId,
                              relationshipToParent: "subagent" as const,
                            },
                          }
                        : {}),
                      runtimeMode: "approval-required",
                      ...(callerProfile === undefined ? {} : { delegationProfile: callerProfile }),
                    },
                    runs: parent.runs.map((run) => ({ ...run, providerInstanceId: pi })),
                  };
                }),
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type !== "delegated_task.request")
                    throw new Error(`Unexpected command ${command.type}`);
                  dispatched.push(command);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task(command) } }],
                  } as never;
                }),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed(providers),
              refreshInstance: (id) =>
                Effect.sync(() => {
                  refreshed.push(id);
                  return providers;
                }),
              refreshWorkspaceSnapshot: ({ cwd: scanned, instanceId }) => {
                assert.equal(scanned, cwd);
                return Effect.succeed(
                  providers.map((provider) =>
                    provider.instanceId === pi && instanceId === pi
                      ? {
                          ...provider,
                          workspaceSnapshots: [],
                          models: [...piModels, ...models("discovered-model", "thinking")],
                        }
                      : provider,
                  ),
                );
              },
            }),
            adapterRegistryLayer([pi, defaultPi, claude, agy, piReviewer]),
            Layer.mock(ProjectService.ProjectService)({ workspaceScanDirectory: Effect.succeed }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({
              delegate: (_, input) => {
                assert.isUndefined(input.profile);
                assert.deepEqual(input.target, remote.target);
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "provider_unavailable",
                    message: "Provider unavailable on peer",
                  }),
                );
              },
            }),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ),
        ),
        Layer.provideMerge(settingsLayer),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const settings = yield* ServerSettings.ServerSettingsService;
        const capabilities = yield* service.capabilities(caller, { search: "no-matching-model" });
        assert.deepEqual(capabilities.providerByVendor, providerByVendor);
        assert.deepEqual(
          capabilities.profiles?.map((profile) => [profile.name, profile.canRunChildTask]),
          [
            ["google", true],
            ["restricted", false],
            ["reviewer", true],
            ["worker", true],
          ],
        );
        assert.equal(capabilities.profiles?.[1]?.deniedSkillCount, 1);
        assert.deepEqual(capabilities.profiles?.[1]?.deniedSkills, ["private:skill"]);
        assert.isTrue(capabilities.providers.every((provider) => provider.models.length === 0));
        const selectedProfile = yield* service.capabilities(caller, { profile: "worker" });
        assert.deepEqual(
          selectedProfile.profiles?.map(({ name }) => name),
          ["worker"],
        );

        const start = (input: Partial<OrchestratorMcpDelegateTaskInput>) =>
          service.delegateTask(caller, {
            task: "Review the changes.",
            userWords: delegationUserWords,
            profile: "worker",
            ...input,
          });
        for (const { input, instanceId, model, options } of [
          {
            input: {},
            instanceId: pi,
            model: piModel,
            options: [{ id: "thinking", value: "high" }],
          },
          {
            input: { target: { model: "openai:openai-alias" } },
            instanceId: pi,
            model: "openai-alias",
            options: [{ id: "thinking", value: "high" }],
          },
          {
            input: { target: { model: "anthropic:claude-test" } },
            instanceId: claude,
            model: "claude-test",
            options: [{ id: "effort", value: "high" }],
          },
          {
            input: { target: { thinking: "low", providerInstanceId: undefined } },
            instanceId: pi,
            model: piModel,
            options: [{ id: "thinking", value: "low" }],
          },
          {
            input: { target: { model: "anthropic:claude-test", thinking: "low" } },
            instanceId: claude,
            model: "claude-test",
            options: [{ id: "effort", value: "low" }],
          },
          {
            input: { profile: "restricted", target: { model: "google:gemini-test" } },
            instanceId: agy,
            model: "gemini-test",
            options: [{ id: "live-thinking", value: "high" }],
          },
          {
            input: { profile: "reviewer", target: { model: "openai:review-alias" } },
            instanceId: piReviewer,
            model: "review-alias",
            options: [],
          },
          {
            input: { profile: "reviewer", target: { model: "anthropic:claude-test" } },
            instanceId: claude,
            model: "claude-test",
            options: [],
          },
        ]) {
          const child = yield* start(input);
          assert.equal(child.providerInstanceId, instanceId);
          assert.equal(child.model, model);
          assert.deepEqual(child.options, options);
        }
        assert.isTrue(dispatched.every((command) => command.workspaceStrategy === undefined));
        assert.isUndefined(dispatched.at(-1)?.modelSelection.options);

        for (const input of [
          { isolation: "shared" },
          { target: { providerInstanceId: pi } },
          { target: { driverKind: ProviderDriverKind.make("pi") } },
          { target: { options: [] } },
          { target: { projectId } },
          { target: { environmentId: EnvironmentId.make("remote") } },
          { profile: "unknown" },
        ] satisfies ReadonlyArray<Partial<OrchestratorMcpDelegateTaskInput>>) {
          assert.equal((yield* start(input).pipe(Effect.flip)).code, "invalid_request");
        }
        assert.equal(
          (yield* start({ runtimeMode: "full-access" }).pipe(Effect.flip)).code,
          "runtime_mode_escalation_denied",
        );
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              restricted: {
                ...delegation.profiles.restricted,
                fallbacks: [{ model: "google:gemini-test" }],
              },
            },
          },
        });
        const supported = yield* service.capabilities(caller, { profile: "restricted" });
        assert.equal(supported.profiles?.[0]?.selectedFallback?.instanceId, agy);
        const enforced = yield* start({ profile: "restricted" });
        assert.equal(enforced.providerInstanceId, agy);
        assert.include(enforced.notice ?? "", "cannot enforce a skill deny list");
        assert.notInclude(enforced.notice ?? "", "private:skill");
        assert.equal(dispatched.at(-1)?.delegationProfile, "restricted");
        assert.deepEqual(dispatched.at(-1)?.deniedSkills, ["private:skill"]);
        const unsupported = yield* start({
          profile: "restricted",
          target: { model: "anthropic:claude-test" },
        }).pipe(Effect.flip);
        assert.equal(unsupported.code, "provider_unavailable");

        yield* settings.updateSettings({
          delegation: { ...delegation, mainProfiles: ["reviewer", "restricted"] },
        });
        assert.deepEqual(
          (yield* service.capabilities(caller, {})).profiles?.map(({ name }) => name),
          ["restricted", "reviewer"],
        );
        yield* service.delegateTask(caller, {
          task: "Review the changes.",
          userWords: delegationUserWords,
        });
        assert.equal(dispatched.at(-1)?.delegationProfile, "reviewer");
        const peerFailure = yield* service.delegateTask(caller, remote).pipe(Effect.flip);
        assert.equal(peerFailure.message, "Provider unavailable on peer");
        for (const input of [
          { ...remote, profile: "reviewer" },
          { ...remote, target: { environmentId: caller.environmentId } },
        ]) {
          assert.equal(
            (yield* service.delegateTask(caller, input).pipe(Effect.flip)).code,
            "invalid_request",
          );
        }
        const mainWorker = yield* start({}).pipe(Effect.flip);
        assert.equal(mainWorker.code, "invalid_request");
        assert.include(mainWorker.message, "reviewer, restricted");
        callerProfile = "restricted";
        assert.lengthOf((yield* service.capabilities(caller, {})).profiles ?? [], 4);
        yield* start({});
        assert.equal(dispatched.at(-1)?.delegationProfile, "worker");

        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              restricted: { ...delegation.profiles.restricted!, allowedProfiles: ["worker"] },
              worker: { ...delegation.profiles.worker!, allowedProfiles: [] },
            },
          },
        });
        assert.deepEqual(
          (yield* service.capabilities(caller, {})).profiles?.map(({ name }) => name),
          ["worker"],
        );
        yield* service.delegateTask(caller, {
          task: "Implement slice.",
          userWords: delegationUserWords,
        });
        assert.equal(dispatched.at(-1)?.delegationProfile, "worker");
        assert.equal(
          (yield* service.delegateTask(caller, remote).pipe(Effect.flip)).code,
          "invalid_request",
        );
        const disallowedChild = yield* start({ profile: "reviewer" }).pipe(Effect.flip);
        assert.equal(disallowedChild.code, "invalid_request");
        assert.include(
          disallowedChild.message,
          "restricted delegates only with the profiles worker",
        );

        callerProfile = "worker";
        assert.deepEqual((yield* service.capabilities(caller, {})).profiles, []);
        const cannotDelegate = yield* service
          .delegateTask(caller, { task: "Subtask.", userWords: delegationUserWords })
          .pipe(Effect.flip);
        assert.equal(cannotDelegate.code, "invalid_request");
        assert.include(cannotDelegate.message, "worker may not delegate tasks");
        assert.include(
          (yield* service.delegateTask(caller, remote).pipe(Effect.flip)).message,
          "worker may not delegate tasks",
        );

        callerProfile = undefined;
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              reviewer: {
                ...delegation.profiles.reviewer,
                reviewLoop: { maxRounds: 1, lowScore: 3, maxLowScores: 1 },
              },
            },
          },
        });
        const missingHead = yield* start({ profile: "reviewer" }).pipe(Effect.flip);
        assert.equal(missingHead.code, "invalid_request");
        assert.include(missingHead.message, "HEAD:");
        yield* start({
          profile: "reviewer",
          task: "# Task: Check this change\nHEAD: " + "a".repeat(40),
        });
        yield* settings.updateSettings({ delegation });

        const wrongModel = yield* start({ target: { model: "openai:review-model" } }).pipe(
          Effect.flip,
        );
        assert.equal(wrongModel.code, "model_unavailable");
        assert.deepEqual(refreshed, [pi]);
        const unadvertisedThinking = yield* start({ target: { thinking: "max" } }).pipe(
          Effect.flip,
        );
        assert.equal(unadvertisedThinking.code, "model_unavailable");
        assert.include(unadvertisedThinking.message, "does not advertise thinking max");
        assert.deepEqual(refreshed, [pi, pi]);
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              worker: {
                ...worker,
                model: "openai:openai-alias",
                excludedModels: ["openai-test:stable"],
                fallbacks: [
                  { model: "google:gemini-test", options: { thinking: "max" } },
                  { model: "anthropic:claude-test", options: { thinking: "high" } },
                ],
              },
            },
          },
        });
        const alternate = yield* start({});
        assert.equal(alternate.providerInstanceId, claude);
        assert.deepEqual(alternate.options, [{ id: "effort", value: "high" }]);
        assert.include(alternate.notice ?? "", `excludes ${piModel}`);
        assert.include(alternate.notice ?? "", "does not advertise thinking max");
        assert.deepEqual(
          (yield* service.capabilities(caller, { profile: "worker" })).profiles?.[0]
            ?.selectedFallback,
          {
            instanceId: claude,
            model: "claude-test",
            options: [{ id: "effort", value: "high" }],
          },
        );
        assert.deepEqual(refreshed, [pi, pi, agy]);
        const missingModel = { ...worker, model: "openai:unavailable" } as const;
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              worker: {
                ...missingModel,
                fallbacks: [
                  { model: "openai:also-unavailable" },
                  { model: "openai:discovered-model" },
                ],
              },
              reviewer: missingModel,
            },
          },
        });
        const discovered = yield* start({});
        assert.equal(discovered.model, "discovered-model");
        assert.deepEqual(refreshed, [pi, pi, agy, pi]);
        nested = true;
        const listed = (yield* service.capabilities(caller, {})).profiles;
        assert.deepEqual(
          listed
            ?.filter(({ name }) => name === "reviewer" || name === "worker")
            .map((profile) => profile.selectedFallback),
          [inheritedSelection, inheritedSelection],
        );
        assert.equal(rootReads, 1);
        nested = false;
        yield* settings.updateSettings({ delegation });

        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              providerInstances: { [pi]: { enabled: false }, [piReviewer]: { enabled: false } },
            },
          },
        });
        const disabledReviewer = yield* start({ profile: "reviewer" }).pipe(Effect.flip);
        assert.equal(disabledReviewer.code, "provider_unavailable");
        assert.include(disabledReviewer.message, "pi-reviewer is disabled for this project");
        const disabled = yield* start({}).pipe(Effect.flip);
        assert.equal(disabled.code, "provider_unavailable");
        assert.include(disabled.message, "disabled for this project");
        const disabledProfile = yield* service.capabilities(caller, { profile: "worker" });
        assert.deepEqual(disabledProfile.profiles?.[0]?.constraints, [
          "Provider instance pi-bedrock is disabled for this project.",
        ]);
        assert.equal(disabled.message, disabledProfile.profiles?.[0]?.constraints[0]);
        assert.deepEqual(refreshed, [pi, pi, agy, pi]);

        yield* settings.updateSettings({
          delegation: { ...delegation, providerByVendor: { openai: claude } },
        });
        const mismatch = yield* start({}).pipe(Effect.flip);
        assert.equal(mismatch.code, "provider_unavailable");
        assert.include(mismatch.message, "requires pi");
        const unmapped = yield* start({ target: { model: "google:gemini-test" } }).pipe(
          Effect.flip,
        );
        assert.equal(unmapped.code, "provider_unavailable");
        assert.include(unmapped.message, "No provider instance is mapped for google");

        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            providerByVendor: { openai: ProviderInstanceId.make("missing-pi") },
          },
        });
        const missing = yield* start({}).pipe(Effect.flip);
        assert.equal(missing.code, "provider_unavailable");
        assert.include(missing.message, "missing-pi is not registered");

        for (const [providerInstanceId, expectedCode, expectedMessage] of [
          [missingPi, "provider_unavailable", "missing-pi is not registered"],
          [piDisabled, "provider_unavailable", "pi-disabled is disabled"],
          [claude, "invalid_request", "requires pi"],
        ] as const) {
          yield* settings.updateSettings({
            delegation: {
              ...delegation,
              profiles: {
                ...delegation.profiles,
                reviewer: { ...delegation.profiles.reviewer, providerInstanceId },
              },
            },
          });
          const invalidReviewer = yield* start({ profile: "reviewer" }).pipe(Effect.flip);
          assert.equal(invalidReviewer.code, expectedCode);
          assert.include(invalidReviewer.message, expectedMessage);
          const unavailable = yield* service.capabilities(caller, { profile: "reviewer" });
          const { constraints, ...listed } = unavailable.profiles![0]!;
          assert.deepEqual(listed, {
            name: "reviewer",
            model: "openai:review-model",
            providerInstanceId,
            options: {},
            checkout: "shared",
            deniedSkillCount: 0,
            deniedSkills: [],
            canRunChildTask: false,
          });
          assert.lengthOf(constraints, 1);
          assert.include(invalidReviewer.message, constraints.join(""));
        }
        assert.lengthOf(dispatched, 15);

        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [pi]: { enabled: true } } },
          },
        });
        const stack = ProviderInstanceId.make("codex-stack");
        const authored = {
          ...worker,
          providerInstanceId: stack,
          fallbacks: [{ model: worker.model, options: worker.options }],
        };
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: { ...delegation.profiles, worker: authored },
          },
        });
        const invalidStack = yield* start({}).pipe(Effect.flip);
        assert.equal(invalidStack.code, "invalid_request");
        const invalidCapability = (yield* service.capabilities(caller, { profile: "worker" }))
          .profiles?.[0];
        assert.equal(invalidCapability?.providerInstanceId, stack);
        assert.isFalse(invalidCapability?.canRunChildTask);
        assert.deepEqual(invalidCapability?.constraints, [invalidStack.message]);

        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              worker: { ...authored, model: "openai:openai-codex/gpt-5.4" },
            },
          },
        });
        const fallback = yield* start({});
        assert.equal(fallback.providerInstanceId, pi);
        assert.include(fallback.notice ?? "", "fallback 1");
        const pinnedStack = yield* start({ target: { model: "openai:openai-codex/gpt-5.4" } }).pipe(
          Effect.flip,
        );
        assert.equal(pinnedStack.code, "model_unavailable");
        assert.include(pinnedStack.message, "openai-codex/gpt-5.4 is not advertised");
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            mainProfiles: ["ft-reviewer"],
            profiles: { ...delegation.profiles, "ft-reviewer": worker },
          },
        });
        const downgraded = yield* start({ profile: "ft-reviewer" }).pipe(Effect.flip);
        assert.include(downgraded.message, "Terra High");
        const ft = { ...worker, ...stackTerra, fallbacks: [bedrockTerra] };
        const configure = (route: DelegationSettings["profiles"][string]) =>
          settings.updateSettings({
            delegation: {
              mainProfiles: ["ft-reviewer"],
              providerByVendor: { openai: defaultPi, anthropic: claude },
              profiles: { "ft-reviewer": route },
            },
          });
        yield* configure(ft);
        const empty = yield* service.capabilities(caller, { profile: "ft-reviewer" });
        assert.deepEqual(empty.profiles?.[0]?.selectedFallback, inheritedSelection);
        const terraSlug = "amazon-bedrock/us.openai.gpt-6.1-terra";
        ftModels.push(
          ...models(
            "amazon-bedrock/global.openai.gpt-6.1-terra",
            "thinking",
            [terraSlug],
            ["high"],
          ),
        );
        const alias = yield* service.capabilities(caller, { profile: "ft-reviewer" });
        assert.deepEqual(alias.profiles?.[0]?.selectedFallback, inheritedSelection);
        ftModels.push(...models(terraSlug, "thinking", [], ["high", "max"]));
        const evidence = yield* start({ profile: "ft-reviewer" });
        assert.equal(evidence.providerInstanceId, defaultPi);
        assert.include(evidence.notice ?? "", "fallback 1");
        assert.deepEqual(dispatched.at(-1)?.modelSelection.options, [
          { id: "thinking", value: "high" },
        ]);
        const override = yield* start({
          profile: "ft-reviewer",
          target: { model: opusRoute.model, thinking: "high" },
        }).pipe(Effect.flip);
        assert.equal(override.code, "invalid_request");
        for (const route of [
          { ...worker, ...opusRoute, fallbacks: [] },
          { ...ft, fallbacks: [stackTerra, opusRoute] },
          {
            ...worker,
            model: stackTerra.model,
            options: stackTerra.options,
            fallbacks: [stackTerra, opusRoute],
          },
          { ...ft, fallbacks: [{ ...bedrockTerra, options: { thinking: "max" } }] },
          { ...ft, options: { thinking: "max" } },
          { ...ft, fallbacks: [{ ...opusRoute, options: { thinking: "low" } }] },
          { ...ft, fallbacks: [opusRoute, bedrockTerra] },
          { ...ft, fallbacks: [bedrockTerra, opusRoute, stackTerra] },
        ] as const) {
          yield* configure(route);
          const refused = yield* start({ profile: "ft-reviewer" }).pipe(Effect.flip);
          assert.include(refused.message, "Terra High");
        }
        yield* settings.updateSettings({
          delegation: {
            ...delegation,
            mainProfiles: ["worker"],
            profiles: {
              worker: {
                ...worker,
                model: "openai:missing",
                fallbacks: [opusRoute],
                excludedModels: ["claude-opus-5-6", piModel],
              },
            },
          },
        });
        const exhausted = yield* start({}).pipe(Effect.flip);
        assert.include(exhausted.message, "excludes claude-opus-5-6");
      }).pipe(Effect.provide(serviceLayer));
    }),
  );

  const makeDelegationFixture = Effect.fnUntraced(function* (
    allowWorkspacePreparation: boolean,
    trial?: {
      readonly profile: DelegationSettings["profiles"][string];
      readonly profileName?: "ft-reviewer" | "coworker";
      readonly parentSelection?: ModelSelection;
      readonly checkingBackup?: (
        settings: ServerSettings.ServerSettingsService["Service"],
      ) => Effect.Effect<void>;
      readonly refuse: (
        selection: ModelSelection,
      ) =>
        | "auth"
        | "selection"
        | "after-prompt"
        | "open"
        | "probe"
        | "prepare"
        | "policy"
        | "other instance"
        | "uncertain"
        | undefined;
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parentCwd = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-delegation-parent-" });
    const pi = ProviderInstanceId.make("pi");
    const otherPi = ProviderInstanceId.make("pi_other");
    const beforeProviderRead = yield* Ref.make(Effect.void);
    const afterSettingsRead = yield* Ref.make(Effect.void);
    const piDriver = ProviderDriverKind.make("pi");
    const antigravity = {
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
    };
    const projectId = ProjectId.make("project:mcp-cwd");
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const stack = { instanceId: ProviderInstanceId.make("codex-stack"), driver };
    const opened: ModelSelection[] = [];
    const prepared: ModelSelection[] = [];
    const prompted: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const instrument = (provider: typeof claude): ReturnType<typeof liveAdapter> => {
      const adapter = liveAdapter(provider);
      if (!trial) return adapter;
      const { driver } = adapter;
      return {
        ...adapter,
        supportsSkillDenyList: driver === piDriver,
        openSession: Effect.fnUntraced(function* (input) {
          if (input.threadId === threadId) return yield* adapter.openSession(input);
          opened.push(input.modelSelection);
          const refusal = trial.refuse(input.modelSelection);
          const setupError = new ProviderSetupError({
            instanceId: refusal === "other instance" ? otherPi : input.modelSelection.instanceId,
            operation: refusal === "policy" ? "verify_skill_deny_list" : "runtime",
            detail: "Execution unavailable",
          });
          if (refusal === "probe" || refusal === "policy") {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              cause: setupError,
              detail: setupError.detail,
            });
          }
          if (refusal === "open" || refusal === "other instance" || refusal === "uncertain") {
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              cause: refusal === "uncertain" ? new Error(setupError.detail) : setupError,
            });
          }
          if (refusal === "auth") {
            return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver,
              providerSessionId: input.providerSessionId,
              requiresSignIn: true,
            });
          }
          const session = yield* adapter.openSession(input);
          return {
            ...session,
            ensureThread: Effect.fnUntraced(function* (ensure) {
              if (ensure.prepareModel) prepared.push(ensure.modelSelection);
              if (refusal === "prepare") {
                return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: ensure.threadId,
                  cause: setupError,
                });
              }
              if (refusal === "selection") {
                return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: ensure.threadId,
                  selectionRefused: true,
                });
              }
              return yield* session.ensureThread(ensure);
            }),
            startTurn: Effect.fnUntraced(function* (turn) {
              prompted.push(turn);
              if (refusal === "after-prompt") {
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: turn.threadId,
                  providerThreadId: turn.providerThread.id,
                  runId: turn.runId,
                });
              }
              return yield* session.startTurn(turn);
            }),
          } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
        }),
      };
    };
    const sharedProfile = {
      checkout: "shared",
      model: "openai:gpt-5.4",
      deniedSkills: [],
    } as const;
    const advisor = {
      ...sharedProfile,
      persistent: true,
      model: "openai:gpt-6-sol",
      options: { thinking: "xhigh" },
    } as const;
    const initialSettings = {
      providerInstances: {
        ...(trial?.profileName ? { [stack.instanceId]: { driver, enabled: true } } : {}),
        [claude.instanceId]: { driver: "claudeAgent", enabled: true },
        [pi]: { driver: "pi", enabled: true },
        [otherPi]: { driver: "pi", enabled: true },
        [antigravity.instanceId]: { driver: "antigravity", enabled: true },
      },
      delegation: {
        providerByVendor: {
          openai: pi,
          ...(trial ? { anthropic: claude.instanceId, google: antigravity.instanceId } : {}),
        },
        profiles: {
          [trial?.profileName ?? "shared"]: trial?.profile ?? sharedProfile,
          worktree: { ...sharedProfile, checkout: "worktree" },
          advisor,
          antigravity: {
            ...advisor,
            providerInstanceId: antigravity.instanceId,
            model: "google:gemini-4-neon-high",
            options: { thinking: "high" },
          },
          reviewer: { ...sharedProfile, persistent: true },
          transient: { ...sharedProfile, persistent: false },
        },
      },
    } satisfies Parameters<typeof ServerSettings.layerTest>[0];
    const savedSettings = ServerSettings.layerTest(initialSettings);
    const providerSnapshot = Effect.succeed(
      [
        { instanceId, driver },
        ...(trial?.profileName ? [stack] : []),
        { instanceId: pi, driver: piDriver },
        { instanceId: otherPi, driver: piDriver },
        antigravity,
        claude,
      ].map((provider): ServerProvider => ({
        ...provider,
        ...(provider === stack ? { supportedRuntimeModes: ["full-access"] as const } : {}),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-09-13T00:00:00.000Z",
        models: [
          modelSelection.model,
          "gpt-6-sol",
          "gpt-6-astra",
          "gemini-4-neon",
          "gemini-4-pro",
          "openai-codex/gpt-6.2-sol",
          ...(provider === stack ? ["gpt-6.2-sol"] : []),
          "amazon-bedrock/gpt-6.1-sol",
          ...(trial?.profileName
            ? ["amazon-bedrock/us.openai.gpt-6.1-terra", "gpt-6.1-terra"]
            : []),
          "claude-opus-5-6",
          "claude-opus-5-5",
        ].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                type: "select",
                id:
                  provider === antigravity
                    ? "thought_level"
                    : provider === claude
                      ? "effort"
                      : provider === stack
                        ? "reasoningEffort"
                        : "thinking",
                label: "Thinking",
                role: "reasoning",
                options: [
                  { id: "medium", label: "Medium" },
                  ...(provider === claude ||
                  (provider.instanceId === pi && slug.startsWith("openai-codex/"))
                    ? [{ id: "low", label: "Low" }]
                    : []),
                  ...(slug.endsWith("-terra") ? [{ id: "high", label: "High" }] : []),
                  provider === antigravity || provider === claude
                    ? { id: "high", label: "High" }
                    : { id: "xhigh", label: "Extra High" },
                ],
              },
            ],
          },
        })),
        slashCommands: [],
        skills: [],
      })),
    );
    const adapters = ProviderAdapterRegistry.layerFromAdapters([
      instrument({ instanceId, driver }),
      ...(trial?.profileName ? [instrument(stack)] : []),
      instrument({ instanceId: pi, driver: piDriver }),
      liveAdapter({ instanceId: otherPi, driver: piDriver }),
      instrument(antigravity),
      instrument(claude),
    ]);
    const orchestrationLayer = ProviderReplayHarness.layerWithRegistry(
      { name: "mcp-cwd" },
      adapters,
      {
        databaseLayer: Sqlite.layerMemory,
        settings: initialSettings,
        runEffectWorker: false,
        workspace: parentCwd,
        vcsProcessLayer: layerNoRepositoryGit,
      },
    );
    const settingsFileProblem = yield* Ref.make<
      Effect.Success<
        ServerSettings.ServerSettingsService["Service"]["getSettingsSnapshot"]
      >["problem"]
    >(Option.none());
    const settings = Layer.effect(
      ServerSettings.ServerSettingsService,
      ServerSettings.ServerSettingsService.pipe(
        Effect.map((service) => ({
          ...service,
          getSettingsSnapshot: Effect.gen(function* () {
            const settings = yield* service.getSettings;
            const problem = yield* Ref.get(settingsFileProblem);
            yield* Ref.getAndSet(afterSettingsRead, Effect.void).pipe(Effect.flatten);
            return { settings, problem };
          }),
          getSettings: service.getSettings.pipe(
            Effect.tap(() => Ref.getAndSet(afterSettingsRead, Effect.void).pipe(Effect.flatten)),
          ),
        })),
      ),
    ).pipe(Layer.provide(savedSettings));
    const branches = new Map<string, string>();
    const gitLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
      execute: ({ args, cwd, operation }) => {
        const command = args.join(" ");
        const branch = branches.get(cwd);
        const output = (stdout: string) =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: stdout + "\n",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        if (command === "rev-parse --is-inside-work-tree") {
          return branch === undefined
            ? Effect.fail(
                new GitCommandError({
                  operation,
                  command,
                  cwd,
                  exitCode: 128,
                  reason: "not_a_repository",
                  detail: "fatal: not a git repository",
                }),
              )
            : output("true");
        }
        if (branch !== undefined && command === "symbolic-ref --quiet HEAD") {
          return output("refs/heads/" + branch);
        }
        if (branch !== undefined && command === "branch --show-current") return output(branch);
        return Effect.die(`Unexpected Git command in ${cwd}: ${command}`);
      },
    });
    const serviceLayer = OrchestratorMcpService.layer.pipe(
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(layerServerConfig),
      Layer.provideMerge(gitLayer),
      Layer.provideMerge(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(orchestrationLayer),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
          Layer.provide(settings),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          adapters,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            isNonGitProject: () => Effect.succeed(true),
            childWorktreeRepositories: () => Effect.undefined,
            prepareRun: () =>
              allowWorkspacePreparation
                ? Effect.void
                : Effect.die("A delegate in an existing folder must skip setup"),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            refreshWorkspaceSnapshot: () => providerSnapshot,
            refreshInstance: () => providerSnapshot,
            getProviders: providerSnapshot.pipe(
              Effect.tap(() => Ref.getAndSet(beforeProviderRead, Effect.void).pipe(Effect.flatten)),
            ),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedNone,
            workspaceScanDirectory: Effect.succeed,
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ),
      ),
    );
    const context = yield* Layer.build(serviceLayer.pipe(Layer.provideMerge(settings)));
    return yield* Effect.gen(function* () {
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const orchestration = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const startParent = (parentThreadId: ThreadId, selection: ModelSelection = modelSelection) =>
        Effect.gen(function* () {
          yield* orchestration.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${parentThreadId}:create`),
            threadId: parentThreadId,
            projectId,
            title: "Parent",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "parent-branch",
            worktreePath: parentCwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestration.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${parentThreadId}:start`),
            threadId: parentThreadId,
            messageId: MessageId.make(`${parentThreadId}:message`),
            text: delegationUserWords[0],
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const { providerThreads } = yield* orchestration.getThreadProjection(parentThreadId);
          const providerSessionId = providerThreads[0]?.providerSessionId;
          assert.isString(providerSessionId);
          return {
            ...client,
            requestNamespace: `provider-session:${parentThreadId}`,
            client: undefined,
            thread: {
              threadId: parentThreadId,
              providerSessionId: providerSessionId!,
              providerInstanceId: selection.instanceId,
            },
          } satisfies McpInvocationScope;
        });
      const scope = yield* startParent(threadId, trial?.parentSelection);
      const complete = ({ childThreadId, childRunId, taskId }: OrchestratorMcpDelegateTaskResult) =>
        Effect.gen(function* () {
          if (childThreadId === null) return yield* Effect.die("Expected a delegated child.");
          const parentThreadId = scope.thread.threadId;
          const parent = yield* orchestration.getThreadProjection(parentThreadId);
          const child = yield* orchestration.getThreadProjection(childThreadId);
          const run = child.runs.find(({ id }) => id === childRunId)!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`${taskId}:child-completed`),
                type: "run.updated",
                threadId: childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
              {
                id: EventId.make(`${taskId}:task-completed`),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  ...parent.subagents.find(({ id }) => id === taskId)!,
                  status: "completed",
                  result: "Reviewed.",
                  completedAt: now,
                },
              },
            ],
          });
        });
      return {
        complete,
        git,
        branches,
        fs,
        path,
        parentCwd,
        orchestration,
        worker,
        service,
        scope,
        sessions,
        sink,
        executor,
        startParent,
        serverSettings,
        advisor,
        otherPi,
        beforeProviderRead,
        afterSettingsRead,
        settingsFileProblem,
        opened,
        prepared,
        prompted,
      };
    }).pipe(Effect.provide(context));
  }, Effect.provide(NodeServices.layer));

  const delegationFixture = makeDelegationFixture(false);

  const codexRoute = {
    model: "openai:openai-codex/gpt-6.2-sol",
    options: { thinking: "xhigh" },
  } as const;
  const bedrockRoute = {
    model: "openai:amazon-bedrock/gpt-6.1-sol",
    options: { thinking: "medium" },
  } as const;
  const launchProfile = {
    ...codexRoute,
    checkout: "shared",
    deniedSkills: [],
    timeLimitMinutes: 1,
    fixedTimeLimitMinutesByModel: { "claude-opus-5-6": 3 },
    fallbacks: [codexRoute, bedrockRoute, opusRoute],
  } as const;
  const trialFixture = (trial: NonNullable<Parameters<typeof makeDelegationFixture>[1]>) =>
    makeDelegationFixture(false, trial).pipe(
      Effect.provideService(ForkHooks, {
        agentWorkspace: ForkHooks.keepAgentWorktree,
        beforeAgentRun: ForkHooks.allowAgentRun,
        beforeQueuedDelivery: () => Effect.void,
        runtimeInstructions: () => Effect.undefined,
        profileFallback: () =>
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            return yield* makeProfileFallback(({ model }) =>
              model.startsWith("amazon-bedrock/") && trial.checkingBackup
                ? trial.checkingBackup(settings).pipe(Effect.as(undefined))
                : Effect.undefined,
            );
          }),
      }),
    );
  const startRequest = { task: "Inspect", userWords: delegationUserWords, profile: "shared" };

  it.effect("delegateTask: reroutes a fresh profile across harnesses before a single prompt", () =>
    Effect.gen(function* () {
      const { service, scope, orchestration, worker, opened, prepared, prompted } =
        yield* trialFixture({
          profile: launchProfile,
          refuse: ({ instanceId }) => (instanceId === "pi" ? "selection" : undefined),
        });
      const task = yield* service.delegateTask(scope, { ...startRequest, timeLimitSeconds: 90 });
      yield* worker.drain();
      assert.lengthOf(prompted, 1);
      yield* orchestration.streamStoredEvents.pipe(
        Stream.filter(
          ({ event }) =>
            event.threadId === task.childThreadId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running",
        ),
        Stream.runHead,
      );
      const child = yield* orchestration.getThreadProjection(task.childThreadId!);
      const parent = yield* orchestration.getThreadProjection(scope.thread.threadId);
      assert.deepEqual(
        opened.map(({ model }) => model),
        ["openai-codex/gpt-6.2-sol", "amazon-bedrock/gpt-6.1-sol", "claude-opus-5-6"],
      );
      assert.deepEqual(prepared, opened);
      assert.equal(prompted[0]?.modelSelection.instanceId, "claudeAgent");
      assert.deepEqual(prompted[0]?.modelSelection.options, [{ id: "effort", value: "high" }]);
      assert.include(prompted[0]!.message.text, "3 minutes");
      assert.notInclude(prompted[0]!.message.text, "90 seconds");
      assert.equal(child.messages[0]?.timeLimitSeconds, 180);
      assert.lengthOf(child.messages, 1);
      assert.lengthOf(child.runs, 1);
      assert.equal(child.runs[0]?.status, "running");
      assert.deepEqual(
        child.runs[0]?.profileLaunch?.refused.map(({ selection }) => selection),
        opened.slice(0, -1),
      );
      assert.deepEqual(
        child.attempts.map(({ status }) => status),
        ["superseded", "superseded", "running"],
      );
      assert.equal(child.thread.providerInstanceId, "claudeAgent");
      assert.deepEqual(child.thread.modelSelection, prompted[0]?.modelSelection);
      assert.equal(child.providerTurns.length, 1);
      assert.equal(child.contextTransfers[0]?.targetProviderInstanceId, "claudeAgent");
      assert.equal(
        child.turnItems.some(({ type }) => type === "error"),
        false,
      );
      assert.lengthOf(parent.subagents, 1);
      assert.deepEqual(parent.subagents[0]?.modelSelection, child.thread.modelSelection);
      assert.equal(parent.subagents[0]?.driver, "claudeAgent");
      assert.equal(
        parent.turnItems.find((item) => item.type === "subagent")?.providerInstanceId,
        "claudeAgent",
      );
      assert.equal(parent.subagents[0]?.status, "running");
      yield* worker.drain();
      assert.lengthOf(prompted, 1);
    }),
  );

  it.effect("delegateTask: falls back on a non-Pi sign-in refusal before a prompt", () =>
    Effect.gen(function* () {
      const { service, scope, worker, opened, prompted } = yield* trialFixture({
        profile: {
          ...launchProfile,
          model: "google:gemini-4-neon",
          options: { thinking: "high" },
          fallbacks: [codexRoute, opusRoute],
        },
        refuse: ({ instanceId }) => (instanceId === "antigravity" ? "auth" : undefined),
      });
      yield* service.delegateTask(scope, startRequest);
      yield* worker.drain();
      assert.deepEqual(
        opened.map(({ instanceId }) => instanceId),
        ["antigravity", "pi"],
      );
      assert.deepEqual(
        prompted.map(({ modelSelection }) => modelSelection.model),
        ["openai-codex/gpt-6.2-sol"],
      );
    }),
  );

  const ftProfile = {
    ...launchProfile,
    ...stackTerra,
    environment: {
      PI_SUBAGENT_PROFILE: "reviewer",
      PI_SUBAGENT_DENIED_SKILLS: "[]",
      GIT_REPO_DELEGATE: "1",
    },
    fallbacks: [bedrockTerra],
  } as const;

  const coworker = {
    ...launchProfile,
    providerInstanceId: ProviderInstanceId.make("codex-stack"),
    environment: { ...ftProfile.environment, PI_SUBAGENT_PROFILE: "coworker" },
  } as const;

  it.effect.each([
    [
      coworker,
      { model: "anthropic:claude-opus-5-5", thinking: "low" },
      "claudeAgent",
      "claude-opus-5-5",
      "effort",
      "low",
    ],
    [
      coworker,
      { model: "google:gemini-4-neon", thinking: "high" },
      "antigravity",
      "gemini-4-neon",
      "thought_level",
      "high",
    ],
    [
      coworker,
      { model: bedrockRoute.model, thinking: "medium" },
      "pi",
      "amazon-bedrock/gpt-6.1-sol",
      "thinking",
      "medium",
    ],
    [
      { ...coworker, ...opusRoute, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
      { model: codexRoute.model, thinking: "medium" },
      "codex-stack",
      "gpt-6.2-sol",
      "reasoningEffort",
      "medium",
    ],
    [coworker, { thinking: "medium" }, "codex-stack", "gpt-6.2-sol", "reasoningEffort", "medium"],
    [coworker, { thinking: "low" }, "pi", "openai-codex/gpt-6.2-sol", "thinking", "low"],
    [
      coworker,
      { model: "openai:gpt-6.2-sol", thinking: "low" },
      "pi",
      "openai-codex/gpt-6.2-sol",
      "thinking",
      "low",
    ],
    [
      coworker,
      { model: codexRoute.model, thinking: "low" },
      "pi",
      "openai-codex/gpt-6.2-sol",
      "thinking",
      "low",
    ],
    [
      coworker,
      { model: "openai:gpt-6.2-sol", thinking: "medium" },
      "codex-stack",
      "gpt-6.2-sol",
      "reasoningEffort",
      "medium",
    ],
    [
      { ...coworker, providerInstanceId: ProviderInstanceId.make("pi") },
      { thinking: "medium" },
      "codex-stack",
      "gpt-6.2-sol",
      "reasoningEffort",
      "medium",
    ],
  ] as const)(
    "delegateTask: route a coworker override #%#",
    ([profile, target, instanceId, model, id, value]) =>
      Effect.gen(function* () {
        const { service, scope, worker, prompted } = yield* trialFixture({
          profileName: "coworker",
          profile,
          refuse: () => undefined,
        });
        yield* service.delegateTask(scope, { ...startRequest, profile: "coworker", target });
        yield* worker.drain();
        assert.deepEqual(
          prompted.map((turn) => turn.modelSelection),
          [{ instanceId: ProviderInstanceId.make(instanceId), model, options: [{ id, value }] }],
        );
      }),
  );

  it.effect("delegateTask: respect runtime restrictions when preferring Stack", () =>
    Effect.gen(function* () {
      const { service, scope, worker, prompted } = yield* trialFixture({
        profileName: "coworker",
        profile: coworker,
        refuse: () => undefined,
      });
      yield* service.delegateTask(scope, {
        ...startRequest,
        profile: "coworker",
        runtimeMode: "approval-required",
        target: { model: codexRoute.model },
      });
      yield* worker.drain();
      assert.deepEqual(
        prompted.map(({ modelSelection }) => modelSelection.instanceId),
        ["pi"],
      );
    }),
  );

  it.effect("delegateTask: never replace a denied override with a backup or weaker effort", () =>
    Effect.gen(function* () {
      const { service, scope, opened } = yield* trialFixture({
        profileName: "coworker",
        profile: { ...coworker, excludedModels: [codexRoute.model] },
        refuse: () => undefined,
      });
      for (const target of [
        { model: codexRoute.model, thinking: "medium" },
        { model: "openai:gpt-6.2-sol", thinking: "low" },
        { model: opusRoute.model, thinking: "ultra" },
        { model: "google:gemini-4-neon", thinking: "low" },
      ]) {
        const problem = yield* service
          .delegateTask(scope, {
            ...startRequest,
            profile: "coworker",
            target,
          })
          .pipe(Effect.flip);
        assert.equal(problem.code, "model_unavailable");
        assert.include(
          problem.message,
          target.model.startsWith("openai:") ? "excludes" : "thinking",
        );
      }
      assert.isEmpty(opened);
    }),
  );

  it.effect("delegateTask: keep functional review pinned on overrides", () =>
    Effect.gen(function* () {
      const { service, scope } = yield* trialFixture({
        profileName: "ft-reviewer",
        profile: ftProfile,
        refuse: () => undefined,
      });
      for (const target of [{ model: opusRoute.model }, { thinking: "medium" }]) {
        const problem = yield* service
          .delegateTask(scope, {
            ...startRequest,
            profile: "ft-reviewer",
            target,
          })
          .pipe(Effect.flip);
        assert.include(problem.message, "Terra High");
      }
    }),
  );

  it.effect.each([true, false])(
    "delegateTask: keep the default order after a Stack launch refusal (explicit %s)",
    (explicit) =>
      Effect.gen(function* () {
        const { service, scope, worker, prompted, opened } = yield* trialFixture({
          profileName: "coworker",
          profile: explicit
            ? coworker
            : {
                ...launchProfile,
                environment: coworker.environment,
                fallbacks: [bedrockRoute, opusRoute],
              },
          refuse: ({ instanceId }) => (instanceId === "codex-stack" ? "selection" : undefined),
        });
        const capability = (yield* service.capabilities(scope, { profile: "coworker" }))
          .profiles?.[0];
        assert.equal(capability?.providerInstanceId, "codex-stack");
        yield* service.delegateTask(scope, { ...startRequest, profile: "coworker" });
        yield* worker.drain();
        assert.deepEqual(
          opened.map(({ instanceId }) => String(instanceId)),
          ["codex-stack", "pi"],
        );
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection.model),
          ["openai-codex/gpt-6.2-sol"],
        );
      }),
  );

  it.effect.each(["stack", "both", "after prompt"] as const)(
    "delegateTask: keep the exact override on a launch refusal (%s)",
    (stage) =>
      Effect.gen(function* () {
        const { service, scope, worker, prompted, opened } = yield* trialFixture({
          profileName: "coworker",
          profile: coworker,
          refuse: ({ instanceId }) => {
            if (stage === "after prompt") return "after-prompt";
            if (instanceId === "codex-stack" || stage === "both") return "selection";
          },
        });
        yield* service.delegateTask(scope, {
          ...startRequest,
          profile: "coworker",
          target: { model: "openai:gpt-6.2-sol", thinking: "medium" },
        });
        yield* worker.drain();
        const stack = {
          instanceId: ProviderInstanceId.make("codex-stack"),
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "medium" }],
        };
        const pi = {
          instanceId: ProviderInstanceId.make("pi"),
          model: "openai-codex/gpt-6.2-sol",
          options: [{ id: "thinking", value: "medium" }],
        };
        assert.deepEqual(opened, stage === "after prompt" ? [stack] : [stack, pi]);
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection),
          stage === "both" ? [] : [stage === "stack" ? pi : stack],
        );
      }),
  );

  it.effect("delegateTask: cannot use Stack as an out-of-order FT fallback", () =>
    Effect.gen(function* () {
      const { service, scope } = yield* trialFixture({
        profileName: "ft-reviewer",
        profile: {
          ...launchProfile,
          environment: ftProfile.environment,
          fallbacks: [stackTerra, opusRoute],
        },
        refuse: () => undefined,
      });
      const refused = yield* service
        .delegateTask(scope, {
          ...startRequest,
          profile: "ft-reviewer",
        })
        .pipe(Effect.flip);
      assert.include(refused.message, "Terra High");
    }),
  );

  it.effect("delegateTask: skips stale FT fallbacks before scheduling retries", () =>
    Effect.gen(function* () {
      const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
        profileName: "ft-reviewer",
        profile: { ...ftProfile, fallbacks: [opusRoute, bedrockTerra] },
        refuse: () => undefined,
      });
      const task = yield* service.delegateTask(scope, { ...startRequest, profile: "ft-reviewer" });
      yield* worker.drain();
      const child = yield* orchestration.getThreadProjection(task.childThreadId!);
      assert.lengthOf(opened, 1);
      assert.lengthOf(prompted, 1);
      assert.isNull(child.runs[0]?.profileLaunch ?? null);
    }),
  );

  it.effect.each([
    { fallbacks: [bedrockTerra, opusRoute], tried: ["codex-stack", "pi", "claudeAgent"] },
    { fallbacks: [opusRoute], tried: ["codex-stack", "claudeAgent"] },
  ] as const)(
    "delegateTask: uses Opus High before Main for FT after $tried",
    ({ fallbacks, tried }) =>
      Effect.gen(function* () {
        const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
          profileName: "ft-reviewer",
          profile: { ...ftProfile, fallbacks },
          refuse: ({ instanceId }) => (instanceId === "claudeAgent" ? undefined : "selection"),
        });
        const task = yield* service.delegateTask(scope, {
          ...startRequest,
          profile: "ft-reviewer",
        });
        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(task.childThreadId!);
        assert.deepEqual(
          opened.map(({ instanceId }) => String(instanceId)),
          [...tried],
        );
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection),
          [
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-6",
              options: [{ id: "effort", value: "high" }],
            },
          ],
        );
        assert.equal(child.runs[0]?.profileLaunch?.preference, tried.length - 1);
      }),
  );

  it.effect.each([
    {
      profile: "shared",
      route: { ...launchProfile, ...opusRoute, fallbacks: [] },
      tried: ["claudeAgent"],
    },
    { profile: "ft-reviewer", route: { ...ftProfile, fallbacks: [] }, tried: ["codex-stack"] },
    {
      profile: "ft-reviewer",
      route: { ...ftProfile, fallbacks: [bedrockTerra, opusRoute] },
      tried: ["codex-stack", "pi", "claudeAgent"],
    },
  ] as const)(
    "delegateTask: $profile uses Main after $tried refuse startup",
    ({ profile, route, tried }) =>
      Effect.gen(function* () {
        const main = { ...modelSelection, options: [{ id: "thinking", value: "medium" }] };
        const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
          ...(profile === "shared" ? {} : { profileName: profile }),
          profile: route,
          parentSelection: main,
          refuse: ({ instanceId }) => (instanceId === main.instanceId ? undefined : "auth"),
        });
        const task = yield* service.delegateTask(scope, { ...startRequest, profile });
        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(task.childThreadId!);
        assert.deepEqual(
          opened.map(({ instanceId }) => instanceId),
          [...tried, main.instanceId],
        );
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection),
          [main],
        );
        assert.include(child.runs[0]?.profileLaunch, {
          preference: tried.length,
          mainFallback: true,
        });
      }),
  );

  it.effect.each(["stack", "bedrock", "open", "prepare", "uncertain"] as const)(
    "delegateTask: allows one FT prompt in Stack, Bedrock, Main order (%s)",
    (stage) =>
      Effect.gen(function* () {
        const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
          profileName: "ft-reviewer",
          profile: ftProfile,
          refuse: ({ instanceId }) => {
            if (stage === "stack") return;
            if (instanceId === "codex-stack") return "selection";
            return stage === "bedrock" || instanceId === "codex" ? undefined : stage;
          },
        });
        const task = yield* service.delegateTask(scope, {
          ...startRequest,
          profile: "ft-reviewer",
        });
        yield* worker.drain();
        if (task.childThreadId === null) return yield* Effect.die("Expected a delegated child.");
        const child = yield* orchestration.getThreadProjection(task.childThreadId);
        const preference =
          stage === "stack" ? 0 : stage === "bedrock" || stage === "uncertain" ? 1 : 2;
        const order: ModelSelection[] = [
          {
            instanceId: ProviderInstanceId.make("codex-stack"),
            model: "gpt-6.1-terra",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          {
            instanceId: ProviderInstanceId.make("pi"),
            model: "amazon-bedrock/us.openai.gpt-6.1-terra",
            options: [{ id: "thinking", value: "high" }],
          },
          { ...modelSelection, options: [] },
        ];
        assert.deepEqual(opened, order.slice(0, preference + 1));
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection),
          stage === "uncertain" ? [] : order.slice(preference, preference + 1),
        );
        assert.equal(child.runs[0]?.profileLaunch?.preference, preference);
        assert.isFalse(child.turnItems.some((item) => item.type === "error"));
      }),
  );

  it.effect.each(["primary", "explicit backup", "excluded Main"] as const)(
    "delegateTask: checks current Main after startup refuses the %s",
    (stage) =>
      Effect.gen(function* () {
        const profile = {
          ...codexRoute,
          checkout: "shared",
          deniedSkills: [],
          ...(stage === "explicit backup" ? { fallbacks: [bedrockRoute] } : {}),
          ...(stage === "excluded Main" ? { excludedModels: [modelSelection.model] } : {}),
        } as const;
        const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
          profile,
          refuse: ({ instanceId }) => (instanceId === "pi" ? "selection" : undefined),
        });
        const task = yield* service.delegateTask(scope, startRequest);
        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(task.childThreadId!);
        const excluded = stage === "excluded Main";
        assert.deepEqual(
          opened.map(({ instanceId }) => instanceId),
          excluded ? ["pi"] : stage === "primary" ? ["pi", "codex"] : ["pi", "pi", "codex"],
        );
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection.model),
          excluded ? [] : [modelSelection.model],
        );
        assert.equal(child.runs[0]?.status, excluded ? "failed" : "running");
        assert.equal(child.runs[0]?.profileLaunch?.preference, opened.length - 1);
      }),
  );

  it.effect("delegateTask: never retries a refused selection as Main with empty options", () =>
    Effect.gen(function* () {
      const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
        profile: { checkout: "shared", deniedSkills: ["gh-cli"], model: codexRoute.model },
        parentSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "openai-codex/gpt-6.2-sol",
          options: [],
        },
        refuse: () => "selection",
      });
      const task = yield* service.delegateTask(scope, startRequest);
      yield* worker.drain();
      const child = yield* orchestration.getThreadProjection(task.childThreadId!);
      assert.lengthOf(opened, 1);
      assert.lengthOf(prompted, 0);
      assert.equal(child.runs[0]?.status, "failed");
    }),
  );

  it.effect.each(["open", "probe", "prepare", "policy", "other instance", "uncertain"] as const)(
    "delegateTask: checks the cause and instance of a runtime refusal at %s",
    (stage) =>
      Effect.gen(function* () {
        const { scope, service, worker, opened, prompted, orchestration } = yield* trialFixture({
          profile: { ...launchProfile, fallbacks: [opusRoute] },
          refuse: ({ instanceId }) => (instanceId === "pi" ? stage : undefined),
        });
        const task = yield* service.delegateTask(scope, startRequest);
        yield* worker.drain();
        const fallback = stage === "open" || stage === "probe" || stage === "prepare";
        assert.deepEqual(
          opened.map(({ instanceId }) => instanceId),
          fallback ? ["pi", "claudeAgent"] : ["pi"],
        );
        assert.deepEqual(
          prompted.map(({ modelSelection }) => modelSelection.instanceId),
          fallback ? ["claudeAgent"] : [],
        );
        const child = yield* orchestration.getThreadProjection(task.childThreadId!);
        assert.equal(child.runs[0]?.status, fallback ? "running" : "starting");
        assert.lengthOf(child.attempts, fallback ? 2 : 1);
        assert.isFalse(child.turnItems.some((item) => item.type === "error"));
      }),
  );

  it.effect.each(["cancellation", "rename", "policy change"] as const)(
    "delegateTask: respects a %s while T3 is checking the backup",
    (change) =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<ServerSettings.ServerSettingsService["Service"]>();
        const release = yield* Deferred.make<void>();
        const { service, scope, worker, opened, prompted, orchestration } = yield* trialFixture({
          profile: launchProfile,
          refuse: ({ model }) => (model.startsWith("openai-codex/") ? "auth" : undefined),
          checkingBackup: (settings) =>
            Deferred.succeed(checking, settings).pipe(Effect.andThen(Deferred.await(release))),
        });
        const task = yield* service.delegateTask(scope, startRequest);
        const threadId = task.childThreadId!;
        const work = yield* worker.drain().pipe(Effect.forkChild);
        const serverSettings = yield* Deferred.await(checking);
        yield* Effect.gen(function* () {
          if (change === "cancellation") {
            yield* service.cancelTask(scope, {
              taskId: task.taskId,
              clientRequestId: "cancel-pending-fallback",
            });
          } else if (change === "rename") {
            yield* orchestration.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make("rename-during-fallback"),
              threadId,
              title: "User edit",
            });
          } else {
            const { thread } = yield* orchestration.getThreadProjection(threadId);
            yield* serverSettings.updateSettings({
              projectSettingsOverrides: {
                [thread.projectId]: {
                  providerInstances: { [thread.modelSelection.instanceId]: { enabled: false } },
                },
              },
            });
          }
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        yield* Fiber.join(work);
        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(threadId);
        if (change === "rename") {
          assert.equal(child.thread.title, "User edit");
          assert.deepEqual(
            prompted.map(({ modelSelection }) => modelSelection.model),
            ["amazon-bedrock/gpt-6.1-sol"],
          );
          return;
        }
        assert.equal(child.runs[0]?.status, change === "cancellation" ? "interrupted" : "failed");
        assert.equal(
          child.turnItems.some((item) => item.type === "error"),
          change === "policy change",
        );
        assert.lengthOf(child.attempts, 1);
        assert.lengthOf(opened, 1);
        assert.lengthOf(prompted, 0);
      }),
  );

  it.effect.each(["pinned", "settings changed", "exhausted", "after prompt"] as const)(
    "delegateTask: does not replay a launch when %s",
    (scenario) =>
      Effect.gen(function* () {
        const {
          service,
          scope,
          worker,
          opened,
          prepared,
          prompted,
          orchestration,
          serverSettings,
        } = yield* trialFixture({
          profile: launchProfile,
          refuse: () => (scenario === "after prompt" ? "after-prompt" : "auth"),
        });
        if (scenario === "settings changed") {
          const { delegation } = yield* serverSettings.getSettings;
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: { shared: { ...launchProfile, timeLimitMinutes: 7 } },
            },
          });
        }
        const task = yield* service.delegateTask(scope, {
          ...startRequest,
          ...(scenario === "pinned" ? { target: { model: codexRoute.model } } : {}),
        });
        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(task.childThreadId!);
        assert.lengthOf(child.runs, 1);
        assert.lengthOf(opened, scenario === "exhausted" ? 4 : 1);
        assert.lengthOf(prompted, scenario === "after prompt" ? 1 : 0);
        assert.lengthOf(prepared, prompted.length);
        assert.equal(child.runs[0]?.status, "failed");
        assert.lengthOf(
          child.turnItems.filter((item) => item.type === "error"),
          1,
        );
      }),
  );

  it.effect(
    "reports invalid settings when delegation would use startup defaults or a missing profile",
    () =>
      Effect.gen(function* () {
        const { service, scope, settingsFileProblem } = yield* delegationFixture;
        const path = "/config/settings.json";
        const issues = "delegation.instructions: Instructions exceed 3,500 UTF-8 bytes.";
        const check = "Check a fix with `t3 settings check /config/settings.json`.";
        const capabilities = (profile: string) => service.capabilities(client, { profile });
        const delegate = (profile: string) =>
          service.delegateTask(scope, { task: "Review", userWords: delegationUserWords, profile });
        yield* Ref.set(settingsFileProblem, Option.some({ path, issues, runningOn: "defaults" }));
        for (const call of [
          Effect.asVoid(service.capabilities(scope)),
          Effect.asVoid(delegate("shared")),
        ]) {
          const error = yield* Effect.flip(call);
          assert.equal(
            error.message,
            `settings.json at ${path} is invalid, so T3 is running on default settings: ${issues} ${check}`,
          );
        }
        yield* Ref.set(
          settingsFileProblem,
          Option.some({ path, issues, runningOn: "kept-settings" }),
        );
        for (const call of [
          Effect.asVoid(capabilities("missing")),
          Effect.asVoid(delegate("missing")),
        ]) {
          const error = yield* Effect.flip(call);
          assert.equal(
            error.message,
            `Unknown delegation profile missing. settings.json at ${path} is invalid, so T3 kept the last valid settings: ${issues} ${check}`,
          );
        }
        const available = yield* capabilities("shared");
        assert.deepEqual(
          available.profiles?.map(({ name }) => name),
          ["shared"],
        );
        yield* delegate("shared");
        yield* Ref.set(settingsFileProblem, Option.none());
        const error = yield* Effect.flip(capabilities("missing"));
        assert.equal(error.message, "Unknown delegation profile missing.");
      }),
  );

  it.effect(
    "delegateTask replays an accepted worktree request after worktrees are turned off",
    () =>
      Effect.gen(function* () {
        const { service, scope, orchestration } = yield* makeDelegationFixture(true);
        const request = {
          task: "Review the diff",
          userWords: delegationUserWords,
          isolation: "worktree",
          clientRequestId: "retry-worktree",
        } as const;
        const first = yield* service.delegateTask(scope, request);
        const retry = yield* service.delegateTask(scope, request).pipe(
          Effect.provideService(ForkHooks, {
            agentWorkspace,
            beforeAgentRun: ForkHooks.allowAgentRun,
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        );
        assert.equal(retry.taskId, first.taskId);
        assert.equal(retry.childThreadId, first.childThreadId);
        assert.lengthOf(
          (yield* orchestration.getThreadProjection(scope.thread.threadId)).subagents,
          1,
        );
      }),
  );

  it.effect(
    "delegateTask replays shared isolation without accepting changes to checkout or profile",
    () =>
      Effect.gen(function* () {
        const { service, scope, orchestration } = yield* delegationFixture;
        const request = {
          task: "Review the diff",
          userWords: delegationUserWords,
          clientRequestId: "retry-shared",
        };
        const first = yield* service.delegateTask(scope, { ...request, isolation: "shared" });
        if (first.childThreadId === null) return yield* Effect.die("Expected a delegated child.");
        for (const change of [{ isolation: "worktree" }, { profile: "worktree" }] as const) {
          const retry = yield* service.delegateTask(scope, { ...request, ...change });
          assert.equal(retry.taskId, first.taskId);
          assert.equal(retry.childThreadId, first.childThreadId);
        }
        const child = yield* orchestration.getThreadProjection(first.childThreadId);
        assert.isUndefined(child.thread.delegationProfile);
        assert.isUndefined(child.runs[0]?.workspacePreparation);
        assert.lengthOf(
          (yield* orchestration.getThreadProjection(scope.thread.threadId)).subagents,
          1,
        );
      }),
  );

  it.effect(
    "routes new coordinator work through main threads and replays committed child work",
    () =>
      Effect.gen(function* () {
        const current = yield* Ref.make<ThreadId | undefined>(undefined);
        const { scope, service, startParent, orchestration, serverSettings, otherPi } =
          yield* delegationFixture.pipe(
            Effect.provideService(ForkHooks, {
              mainOrchestrator: Ref.get(current),
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery: () => Effect.void,
              runtimeInstructions: () => Effect.undefined,
            }),
          );
        const main = yield* startParent(ThreadId.make("thread:destination-main"));
        const task = { task: "Review this change", userWords: delegationUserWords };
        const original = { ...task, profile: "advisor", clientRequestId: "initial" };
        const { childThreadId } = yield* service.delegateTask(scope, original);
        if (childThreadId === null) return yield* Effect.die("Expected a child.");
        const followup = {
          threadId: childThreadId,
          message: "Check again",
          clientRequestId: "followup",
        };
        const sent = yield* service.sendToThread(scope, followup);
        const child = { ...scope, thread: { ...scope.thread, threadId: childThreadId } };
        const childFeatures = (yield* service.capabilities(child)).features;
        assert.isFalse(childFeatures.appOwnedSubagents);
        assert.isFalse(childFeatures.batchThreadCreation);
        assert.isFalse(childFeatures.scheduledTasks);
        for (const request of [
          task,
          { ...task, target: { environmentId: EnvironmentId.make("remote") } },
        ]) {
          const refusal = yield* Effect.flip(service.delegateTask(child, request));
          assert.equal(refusal.code, "invalid_request");
          assert.include(refusal.message, "Only main threads");
        }
        yield* Ref.set(current, scope.thread.threadId);
        const refused = (action: Effect.Effect<unknown, OrchestratorMcpFailure>) =>
          Effect.match(action, {
            onFailure: (error) => {
              assert.equal(error.code, "invalid_request");
              assert.include(error.message, "main-orchestrator");
              assert.include(error.message, "project and group");
            },
            onSuccess: () =>
              assert.fail("Expected the coordinator to route through a main thread."),
          });
        yield* refused(service.delegateTask(scope, task));
        yield* refused(service.delegateTask(scope, { ...original, clientRequestId: "again" }));
        yield* refused(
          service.delegateTask(scope, {
            ...task,
            target: { environmentId: EnvironmentId.make("remote") },
          }),
        );
        yield* refused(service.sendToThread(scope, { ...followup, clientRequestId: "new-send" }));
        assert.equal((yield* service.delegateTask(scope, original)).childThreadId, childThreadId);
        assert.equal((yield* service.sendToThread(scope, followup)).messageId, sent.messageId);
        assert.lengthOf(
          (yield* orchestration.getThreadProjection(scope.thread.threadId)).subagents,
          1,
        );
        const { thread } = yield* orchestration.getThreadProjection(scope.thread.threadId);
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [thread.projectId]: { providerInstances: { [otherPi]: { enabled: false } } },
          },
        });
        const capabilities = yield* service.capabilities(scope, { profile: "advisor" });
        assert.include(
          capabilities.providers.find((p) => p.providerInstanceId === otherPi)?.constraints ?? [],
          "Provider instance is disabled.",
        );
        assert.isFalse(capabilities.features.appOwnedSubagents);
        assert.isTrue(capabilities.features.batchThreadCreation);
        assert.isTrue(capabilities.features.scheduledTasks);
        assert.isFalse(capabilities.profiles?.[0]?.canRunChildTask);
        assert.isTrue(
          capabilities.providers.every(
            (provider) => !provider.canRunChildTask && !provider.canRunCrossProviderChildTask,
          ),
        );
        yield* service.sendToThread(scope, {
          threadId: main.thread.threadId,
          message: "Own this review",
        });
        assert.isTrue((yield* service.capabilities(main)).features.appOwnedSubagents);
        assert.isNotNull((yield* service.delegateTask(main, original)).childThreadId);
      }),
  );

  it.effect.each([
    { isolation: "worktree" },
    { profile: "worktree" },
    { isolation: "worktree", target: { environmentId: EnvironmentId.make("remote") } },
  ] as const)("delegateTask refuses new worktrees for %j", (checkout) =>
    Effect.gen(function* () {
      const { service, scope, orchestration, fs, parentCwd } = yield* delegationFixture;
      const before = yield* fs.readDirectory(parentCwd);
      const request = { task: "Review the diff", userWords: delegationUserWords, ...checkout };
      const refused = yield* service.delegateTask(scope, request).pipe(
        Effect.provideService(ForkHooks, {
          agentWorkspace,
          beforeAgentRun: ForkHooks.allowAgentRun,
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: () => Effect.undefined,
        }),
        Effect.flip,
      );
      assert.equal(refused.code, "invalid_request");
      assert.include(refused.message, "git-repo");
      if ("profile" in checkout) assert.include(refused.message, "profile 'worktree'");
      assert.deepEqual(
        (yield* orchestration.getThreadProjection(scope.thread.threadId)).subagents,
        [],
      );
      assert.deepEqual(yield* fs.readDirectory(parentCwd), before);
    }),
  );

  const checkChildWorkspace = (
    fixture: Effect.Success<typeof delegationFixture>,
    childThreadId: ThreadId | null,
    cwd: string,
    expectedBranch: string | null,
  ) =>
    Effect.gen(function* () {
      assert.isNotNull(childThreadId);
      const { thread, runs, providerThreads } = yield* fixture.orchestration.getThreadRecords(
        childThreadId!,
        ["runs", "providerThreads"],
      );
      assert.equal(thread.worktreePath, cwd);
      assert.equal(thread.branch, expectedBranch);
      assert.isUndefined(runs[0]?.workspacePreparation);
      assert.isNotEmpty(providerThreads);
      const sessionId = providerThreads[0]!.providerSessionId!;
      const session = yield* fixture.sessions.get(sessionId);
      assert.equal(Option.getOrUndefined(session)?.providerSession.cwd, cwd);
      return {
        threadId: thread.id,
        providerSessionId: sessionId,
        providerInstanceId: thread.modelSelection.instanceId,
        subagent: true,
      };
    });

  it.effect(
    "delegateTask: cwd starts a child and grandchild in a different checkout without setup or branch changes",
    () =>
      Effect.gen(function* () {
        const fixture = yield* delegationFixture;
        const { branches, fs, git, worker, service, scope } = fixture;
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-delegation-child-" });
        const branch = "t3code/deadbeef";
        const command = (args: readonly string[]) =>
          git.execute({ operation: "delegation test", cwd: checkout, args });
        branches.set(checkout, branch);
        const local = yield* service.delegateTask(scope, {
          task: "Use my checkout.",
          userWords: delegationUserWords,
          cwd: checkout,
        });
        yield* worker.drain();
        const localScope = yield* checkChildWorkspace(
          fixture,
          local.childThreadId,
          checkout,
          branch,
        );
        assert.notEqual(localScope.providerSessionId, scope.thread.providerSessionId);
        const nested = yield* service.delegateTask(
          { ...scope, thread: localScope },
          { task: "Use the child checkout.", userWords: delegationUserWords },
        );
        yield* worker.drain();
        const nestedScope = yield* checkChildWorkspace(
          fixture,
          nested.childThreadId,
          checkout,
          branch,
        );
        assert.equal(nestedScope.providerSessionId, localScope.providerSessionId);
        assert.equal((yield* command(["branch", "--show-current"])).stdout.trim(), branch);
      }),
  );

  it.effect(
    "delegateTask: cwd honors the same folder, a profile's scratch folder and the default",
    () =>
      Effect.gen(function* () {
        const fixture = yield* delegationFixture;
        const { fs, parentCwd, worker, service, scope } = fixture;
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "mcp-delegation-scratch-" });
        const sameFolder = yield* service.delegateTask(scope, {
          task: "Use the same folder.",
          userWords: delegationUserWords,
          cwd: parentCwd,
        });
        const profiled = yield* service.delegateTask(scope, {
          task: "Use a scratch folder.",
          userWords: delegationUserWords,
          profile: "shared",
          cwd: scratch,
        });
        const defaulted = yield* service.delegateTask(scope, {
          task: "Use the parent folder.",
          userWords: delegationUserWords,
          profile: "shared",
        });
        yield* worker.drain();
        const sameFolderScope = yield* checkChildWorkspace(
          fixture,
          sameFolder.childThreadId,
          parentCwd,
          null,
        );
        assert.equal(sameFolderScope.providerSessionId, scope.thread.providerSessionId);
        yield* checkChildWorkspace(fixture, profiled.childThreadId, scratch, null);
        yield* checkChildWorkspace(fixture, defaulted.childThreadId, parentCwd, "parent-branch");
      }),
  );

  it.effect(
    "puts the fork's send notice above a t3_thread_send message and omits the time limit notice",
    () =>
      Effect.gen(function* () {
        const notices = yield* Ref.make<Array<unknown>>([]);
        const notice = "T3 Code: your review rounds on this change are over.";
        const { scope, service, orchestration, serverSettings } = yield* delegationFixture.pipe(
          Effect.provideService(ForkHooks, {
            agentWorkspace: ForkHooks.keepAgentWorktree,
            beforeAgentRun: () => Effect.void,
            threadSendNotice: (input) =>
              Ref.update(notices, (prior) => [...prior, input]).pipe(Effect.as(notice)),
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        );
        const { delegation } = yield* serverSettings.getSettings;
        const advisor = delegation.profiles.advisor;
        if (advisor === undefined) return yield* Effect.die("Expected advisor profile.");
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              advisor: { ...advisor, timeLimitMinutes: 15 },
            },
          },
        });
        const { childThreadId } = yield* service.delegateTask(scope, {
          task: "Review this change",
          userWords: delegationUserWords,
          profile: "advisor",
        });
        if (childThreadId === null) return yield* Effect.die("Expected a child.");
        const sent = yield* service.sendToThread(scope, {
          threadId: childThreadId,
          message: "Why is ARCH-1 a blocker?",
        });
        const { messages } = yield* orchestration.getThreadProjection(childThreadId);
        assert.equal(
          messages.find(({ id }) => id === sent.messageId)?.text,
          `${notice}\n\nWhy is ARCH-1 a blocker?`,
        );
        assert.deepEqual(yield* Ref.get(notices), [
          {
            targetThreadId: childThreadId,
            parentThreadId: scope.thread.threadId,
            profile: "advisor",
          },
        ]);
      }),
  );

  it.effect("fork guards reject persistent reuse and sends before committing", () =>
    Effect.gen(function* () {
      const checked = yield* Ref.make<Array<Parameters<ForkHooks["Service"]["beforeAgentRun"]>[0]>>(
        [],
      );
      const message = "Agent run refused by the fork.";
      const { scope, service } = yield* delegationFixture.pipe(
        Effect.provideService(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: (input) =>
            Ref.update(checked, (prior) => [...prior, input]).pipe(
              Effect.andThen(Effect.fail(new ForkRefusal({ message }))),
            ),
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: () => Effect.undefined,
        }),
      );
      const request = {
        task: "Review this change",
        userWords: delegationUserWords,
        profile: "advisor",
        clientRequestId: "original",
      };
      const original = yield* service.delegateTask(scope, request);
      const targetThreadId = original.childThreadId;
      if (targetThreadId === null) return yield* Effect.die("Expected a persistent child.");
      const parentThreadId = scope.thread.threadId;
      const duplicate = { ...request, clientRequestId: "duplicate" };
      const send = { threadId: targetThreadId, message: "Follow-up", clientRequestId: "send" };
      const check = (effect: Effect.Effect<unknown, { readonly message: string }>) =>
        Effect.match(effect, {
          onFailure: (error) => assert.equal(error.message, message),
          onSuccess: () => assert.fail("Expected the fork to refuse the run."),
        });
      for (let attempt = 0; attempt < 2; attempt++) {
        yield* check(service.delegateTask(scope, duplicate));
        yield* check(service.sendToThread(scope, send));
      }
      assert.equal((yield* service.delegateTask(scope, request)).taskId, original.taskId);
      assert.deepEqual(
        yield* Ref.get(checked),
        (["delegateReuse", "send", "delegateReuse", "send"] as const).map((kind) => ({
          kind,
          targetThreadId,
          parentThreadId,
          profile: "advisor",
        })),
      );
    }),
  );

  it.effect(
    "delegateTask: picks the first available model and its own reasoning on a shared driver",
    () =>
      Effect.gen(function* () {
        let launching = false;
        const unavailable = yield* Ref.make(["gpt-5.4"]);
        const delegationPreflight = {
          command: ["check-provider"],
          targets: [{ providerInstanceId: ProviderInstanceId.make("pi") }],
        } as const;
        const { service, scope, serverSettings, otherPi, orchestration } =
          yield* delegationFixture.pipe(
            Effect.provideService(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery: () => Effect.void,
              runtimeInstructions: () => Effect.undefined,
              profileUnavailable: ({
                model,
                provider,
                providerInstanceId,
                retryScope,
                preflight,
              }) => {
                assert.deepEqual(preflight, delegationPreflight);
                assert.equal(provider?.instanceId, providerInstanceId);
                assert.equal(retryScope !== undefined, launching);
                return Ref.get(unavailable).pipe(
                  Effect.map((models) => (models.includes(model) ? "Cooling down." : undefined)),
                );
              },
            }),
          );
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegationPreflight,
          delegation: {
            ...delegation,
            profiles: {
              shared: {
                ...delegation.profiles.shared!,
                options: { thinking: "xhigh" },
                timeLimitMinutes: 1.5,
                timeLimitMinutesByModel: { "gpt-5.4": 3, "gpt-6-sol": 2 },
                fallbacks: [
                  { model: "anthropic:not-mapped" },
                  { model: "openai:gpt-6-sol", options: { thinking: "medium" } },
                  { model: "openai:gpt-6-astra", providerInstanceId: otherPi },
                ],
              },
            },
          },
        });
        const request = { task: "Inspect", userWords: delegationUserWords, profile: "shared" };
        const capability = (yield* service.capabilities(client, { profile: "shared" }))
          .profiles?.[0];
        assert.isTrue(capability?.canRunChildTask);
        assert.deepEqual(capability?.selectedFallback, {
          instanceId: ProviderInstanceId.make("pi"),
          model: "gpt-6-sol",
          options: [{ id: "thinking", value: "medium" }],
        });
        assert.equal(capability?.fallbacks?.[1]?.model, "openai:gpt-6-sol");
        launching = true;
        const first = yield* service.delegateTask(scope, request);
        assert.equal(first.providerInstanceId, "pi");
        assert.equal(first.model, "gpt-6-sol");
        assert.deepEqual(first.options, [{ id: "thinking", value: "medium" }]);
        assert.include(first.notice ?? "", "gpt-6-sol");
        const pinned = yield* service
          .delegateTask(scope, {
            ...request,
            target: { model: "openai:gpt-5.4" },
          })
          .pipe(Effect.flip);
        assert.equal(pinned.code, "provider_unavailable");
        yield* Ref.set(unavailable, ["gpt-5.4", "gpt-6-sol"]);
        const next = yield* service.delegateTask(scope, request);
        assert.equal(next.providerInstanceId, otherPi);
        assert.equal(next.model, "gpt-6-astra");
        assert.deepEqual(next.options, []);
        yield* Ref.set(unavailable, []);
        const restored = yield* service.delegateTask(scope, request);
        assert.isUndefined(restored.notice);
        assert.deepEqual(restored.options, [{ id: "thinking", value: "xhigh" }]);
        const explicit = yield* service.delegateTask(scope, {
          ...request,
          target: { model: "openai:gpt-5.4" },
        });
        for (const [result, seconds, preference] of [
          [first, 120, 2],
          [next, 90, 3],
          [restored, 180, 0],
          [explicit, 180, undefined],
        ] as const) {
          const child = yield* orchestration.getThreadProjection(result.childThreadId!);
          assert.equal(child.messages[0]?.timeLimitSeconds, seconds);
          assert.equal(child.runs[0]?.profileLaunch?.preference, preference);
        }
      }),
  );

  it.effect(
    "delegateTask: falls back to the active main selection, including for nested tasks",
    () =>
      Effect.gen(function* () {
        const reason = yield* Ref.make<string | undefined>(undefined);
        const asked = yield* Ref.make<ReadonlyArray<string>>([]);
        const { startParent, service, orchestration, worker, serverSettings, otherPi } =
          yield* delegationFixture.pipe(
            Effect.provideService(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery: () => Effect.void,
              profileUnavailable: ({ profile, providerInstanceId }) =>
                Ref.update(asked, (prior) => [...prior, `${profile}@${providerInstanceId}`]).pipe(
                  Effect.andThen(
                    providerInstanceId === instanceId ? Effect.undefined : Ref.get(reason),
                  ),
                ),
              runtimeInstructions: () => Effect.undefined,
            }),
          );
        const request = { task: "Review", userWords: delegationUserWords, profile: "shared" };
        const model = (childThreadId: ThreadId | null) =>
          childThreadId === null
            ? Effect.die("Expected a child thread.")
            : orchestration
                .getThreadProjection(childThreadId)
                .pipe(Effect.map(({ thread }) => thread.modelSelection));

        const main = { ...modelSelection, options: [{ id: "thinking", value: "medium" }] };
        const scope = yield* startParent(ThreadId.make("thread:current-main"), main);
        yield* Ref.set(reason, "Neon is down.");
        yield* serverSettings.updateSettings({
          defaultModelSelection: {
            instanceId: otherPi,
            model: "gpt-6-astra",
            options: [{ id: "thinking", value: "xhigh" }],
          },
        });
        const fellBack = yield* service.delegateTask(scope, request);
        assert.include(fellBack.notice ?? "", "current Main, gpt-5.4 (codex)");
        assert.include(fellBack.notice ?? "", "Neon is down.");
        assert.deepEqual(yield* model(fellBack.childThreadId), main);
        const fallbackChild = yield* orchestration.getThreadProjection(fellBack.childThreadId!);
        assert.equal(fallbackChild.thread.delegationProfile, "shared");
        const chosen = yield* Effect.flip(
          service.delegateTask(scope, { ...request, target: { model: "openai:gpt-5.4" } }),
        );
        assert.equal(chosen.code, "provider_unavailable");
        assert.include(chosen.message, "Neon is down.");

        yield* Ref.set(reason, undefined);
        const malformed = yield* Effect.flip(
          service.delegateTask(scope, {
            ...request,
            target: { model: "antigravity:gemini-4-neon" },
          }),
        );
        assert.equal(malformed.code, "invalid_request");
        assert.equal(
          malformed.message,
          "Model antigravity:gemini-4-neon must use openai:<model>, anthropic:<model> or google:<model>.",
        );
        const unmappedChoice = yield* Effect.flip(
          service.delegateTask(scope, { ...request, target: { model: "anthropic:claude-test" } }),
        );
        assert.equal(unmappedChoice.code, "provider_unavailable");
        assert.include(unmappedChoice.message, "No provider instance is mapped for anthropic");
        const own = yield* service.delegateTask(scope, request);
        assert.isUndefined(own.notice);
        assert.equal((yield* model(own.childThreadId)).instanceId, "pi");
        assert.deepEqual(yield* Ref.get(asked), [
          "shared@pi",
          "shared@codex",
          "shared@pi",
          "shared@pi",
        ]);

        yield* worker.drain();
        const child = yield* orchestration.getThreadProjection(own.childThreadId!);
        const providerSessionId = child.providerThreads.find(
          (thread) => thread.providerInstanceId === child.thread.modelSelection.instanceId,
        )?.providerSessionId;
        if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
        const childScope = {
          ...scope,
          requestNamespace: `provider-session:${own.childThreadId}`,
          thread: {
            threadId: own.childThreadId!,
            providerInstanceId: child.thread.modelSelection.instanceId,
            providerSessionId,
          },
        };
        yield* Ref.set(reason, "Neon is down.");
        const nested = yield* service.delegateTask(childScope, {
          task: "Nested",
          userWords: delegationUserWords,
        });
        assert.include(nested.notice ?? "", "current Main");
        assert.deepEqual(yield* model(nested.childThreadId), main);

        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              shared: { ...delegation.profiles.shared!, model: "anthropic:claude-test" },
            },
          },
        });
        yield* Ref.set(reason, undefined);
        const unmapped = yield* service.delegateTask(scope, request);
        assert.include(unmapped.notice ?? "", "No provider instance is mapped for anthropic.");
        assert.deepEqual(yield* model(unmapped.childThreadId), main);
      }),
  );

  it.effect(
    "delegateTask: moves the persistent child to its next available preference and back",
    () =>
      Effect.gen(function* () {
        let reuse = false;
        const reason = yield* Ref.make<string | undefined>(undefined);
        const { orchestration, service, scope, sink, serverSettings, otherPi } =
          yield* delegationFixture.pipe(
            Effect.provideService(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery: () => Effect.void,
              profileUnavailable: ({ providerInstanceId, provider, retryScope }) => {
                if (reuse) {
                  assert.isUndefined(retryScope);
                  assert.isUndefined(provider);
                }
                return providerInstanceId === "pi" ? Ref.get(reason) : Effect.undefined;
              },
              runtimeInstructions: () => Effect.undefined,
            }),
          );
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              advisor: {
                ...delegation.profiles.advisor!,
                fallbacks: [
                  {
                    model: "openai:gpt-6-astra",
                    providerInstanceId: otherPi,
                    options: { thinking: "medium" },
                  },
                ],
              },
            },
          },
        });
        const request = { task: "Review", userWords: delegationUserWords, profile: "advisor" };
        const { taskId, childThreadId, childRunId } = yield* service.delegateTask(scope, request);
        if (childThreadId === null) return yield* Effect.die("No persistent child was created.");
        const parentThreadId = scope.thread.threadId;
        const parent = yield* orchestration.getThreadProjection(parentThreadId);
        const child = yield* orchestration.getThreadProjection(childThreadId);
        const ownInstance = child.thread.modelSelection.instanceId;
        assert.notEqual(ownInstance, otherPi);
        const run = child.runs.find(({ id }) => id === childRunId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("fallback-persistent-child-completed"),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
            {
              id: EventId.make("fallback-persistent-task-completed"),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                ...parent.subagents[0]!,
                status: "completed",
                result: "Reviewed.",
                completedAt: now,
              },
            },
          ],
        });
        const instance = Effect.map(
          orchestration.getThreadProjection(childThreadId),
          ({ thread }) => thread.modelSelection.instanceId,
        );

        reuse = true;
        yield* Ref.set(reason, "Neon is down.");
        const fellBack = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        assert.include(fellBack.message, "fallback 1, gpt-6-astra (pi_other)");
        assert.include(fellBack.message, "Reuse it with t3_thread_send");
        const updated = yield* orchestration.getThreadProjection(childThreadId);
        assert.deepEqual(updated.thread.modelSelection.options, [
          { id: "thinking", value: "medium" },
        ]);
        assert.lengthOf(updated.runs, 1);
        assert.equal(yield* instance, otherPi);

        yield* Ref.set(reason, undefined);
        const own = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        assert.match(own.message, /^Profile advisor already has a child thread\./);
        assert.equal(yield* instance, ownInstance);
        const sent = yield* service.sendToThread(scope, {
          threadId: childThreadId,
          message: "Continue",
        });
        assert.equal(sent.delivery, "started");
      }),
  );

  it.effect(
    "delegateTask: falls back from a provider that cannot run a profile without a cooldown hook",
    () =>
      Effect.gen(function* () {
        const { scope, service, serverSettings, otherPi } = yield* delegationFixture.pipe(
          Effect.provideService(ForkHooks, {
            agentWorkspace: ForkHooks.keepAgentWorktree,
            beforeAgentRun: ForkHooks.allowAgentRun,
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        );
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          defaultModelSelection: { instanceId: otherPi, model: "gpt-6-astra" },
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              shared: { ...delegation.profiles.shared!, model: "anthropic:claude-test" },
            },
          },
        });
        const child = yield* service.delegateTask(scope, {
          task: "Review",
          userWords: delegationUserWords,
          profile: "shared",
        });
        assert.equal(child.providerInstanceId, instanceId);
        assert.include(child.notice ?? "", "current Main");
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              shared: {
                ...delegation.profiles.shared!,
                model: "anthropic:claude-test",
                excludedModels: [modelSelection.model],
              },
            },
          },
        });
        const excluded = yield* service
          .delegateTask(scope, {
            task: "Review",
            userWords: delegationUserWords,
            profile: "shared",
          })
          .pipe(Effect.flip);
        assert.include(excluded.message, "excludes gpt-5.4");
        const capability = (yield* service.capabilities(scope, { profile: "shared" }))
          .profiles?.[0];
        assert.isFalse(capability?.canRunChildTask);
        assert.include(capability?.constraints[0] ?? "", "excludes gpt-5.4");
      }),
  );

  it.effect("delegateTask: keeps one nonarchived persistent child per parent and profile", () =>
    Effect.gen(function* () {
      const { complete, orchestration, service, scope, startParent } = yield* delegationFixture;
      const task = "Review the changes.";
      const request = { task, userWords: delegationUserWords, profile: "advisor" };
      const start = (clientRequestId?: string) =>
        service.delegateTask(scope, { ...request, clientRequestId });
      const [accepted, replayed] = yield* Effect.all([start("first"), start("first")], {
        concurrency: 2,
      });
      const { taskId, childThreadId } = accepted;
      if (childThreadId === null) return yield* Effect.die("No persistent child was created.");
      assert.equal(replayed.taskId, taskId);
      const reuse = (threadId: ThreadId | null) =>
        `t3_thread_send(${JSON.stringify({ threadId, message: "<follow-up task>", mode: "queue" })})`;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* orchestration.getThreadProjection(parentThreadId);
      assert.deepEqual(
        parent.subagents.map(({ id }) => id),
        [taskId],
      );
      yield* complete(accepted);
      const duplicate = yield* start().pipe(Effect.flip);
      assert.equal(duplicate.code, "invalid_request");
      assert.include(duplicate.message, reuse(childThreadId));
      const retry = yield* start("first");
      assert.equal(retry.taskId, taskId);
      assert.equal(retry.status, "completed");

      const reviewer = yield* service.delegateTask(scope, {
        task,
        userWords: delegationUserWords,
        profile: "reviewer",
      });
      assert.isNotNull(reviewer.childThreadId);
      assert.notEqual(reviewer.childThreadId, childThreadId);
      const otherParent = yield* startParent(ThreadId.make("thread:mcp-persistent-other-parent"));
      const otherAdvisor = yield* service.delegateTask(otherParent, request);
      assert.isNotNull(otherAdvisor.childThreadId);
      assert.notEqual(otherAdvisor.childThreadId, childThreadId);

      yield* orchestration.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("persistent-child-archive"),
        threadId: childThreadId,
      });
      const attempts = yield* Effect.all(
        [start("replacement-1").pipe(Effect.result), start("replacement-2").pipe(Effect.result)],
        { concurrency: 2 },
      );
      const [replacement] = attempts.filter(Result.isSuccess);
      const [conflict] = attempts.filter(Result.isFailure);
      if (replacement === undefined || conflict === undefined) {
        return yield* Effect.die("Expected one replacement and one conflict.");
      }
      assert.isNotNull(replacement.success.childThreadId);
      assert.notEqual(replacement.success.childThreadId, childThreadId);
      assert.equal(conflict.failure.code, "invalid_request");
      assert.include(conflict.failure.message, reuse(replacement.success.childThreadId));
    }),
  );

  it.effect(
    "delegateTask: refreshes a persistent child's saved profile without starting a run",
    () =>
      Effect.gen(function* () {
        const { advisor, complete, orchestration, service, scope, serverSettings } =
          yield* delegationFixture;
        const request = {
          task: "Review the changes.",
          userWords: delegationUserWords,
          profile: "advisor",
        };
        const first = yield* service.delegateTask(scope, { ...request, clientRequestId: "first" });
        const { childThreadId } = first;
        if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
        yield* complete(first);
        const before = yield* orchestration.getThreadProjection(childThreadId);
        assert.equal(before.thread.modelSelection.model, "gpt-6-sol");
        assert.deepEqual(before.thread.modelSelection.options, [
          { id: "thinking", value: "xhigh" },
        ]);
        const hint = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              advisor: { ...advisor, model: "openai:gpt-6-astra", options: { thinking: "medium" } },
            },
            providerByVendor: {
              ...delegation.providerByVendor,
              anthropic: ProviderInstanceId.make("claudeAgent"),
            },
          },
        });
        const replay = yield* service.delegateTask(scope, { ...request, clientRequestId: "first" });
        assert.equal(replay.taskId, first.taskId);
        assert.deepEqual(
          (yield* orchestration.getThreadProjection(childThreadId)).thread,
          before.thread,
        );

        const target = { model: "anthropic:claude-opus-5-5", thinking: "low" } as const;
        const pinned = yield* service.delegateTask(scope, { ...request, target }).pipe(Effect.flip);
        assert.equal(pinned.message, hint.message);
        const configured = yield* orchestration.getThreadProjection(childThreadId);
        assert.deepEqual(configured.thread.modelSelection, {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "low" }],
        });
        assert.deepEqual(configured.runs, before.runs);
        const unsupported = yield* service
          .delegateTask(scope, {
            ...request,
            target: { ...target, thinking: "ultra" },
          })
          .pipe(Effect.flip);
        assert.equal(unsupported.code, "model_unavailable");
        assert.deepEqual(
          (yield* orchestration.getThreadProjection(childThreadId)).thread,
          configured.thread,
        );
        const reuse = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        assert.equal(reuse.code, hint.code);
        assert.equal(reuse.message, hint.message);
        const after = yield* orchestration.getThreadProjection(childThreadId);
        assert.deepEqual(after.thread.modelSelection, {
          instanceId: before.thread.modelSelection.instanceId,
          model: "gpt-6-astra",
          options: [{ id: "thinking", value: "medium" }],
        });
        assert.equal(after.thread.runtimeMode, before.thread.runtimeMode);
        assert.deepEqual(after.runs, before.runs);
        const parent = yield* orchestration.getThreadProjection(scope.thread.threadId);
        assert.deepEqual(
          parent.subagents.map(({ id }) => id),
          [first.taskId],
        );

        const commands: string[] = [];
        const tracer = Tracer.make({
          span(options) {
            if (options.name === "orchestrationV2.dispatch.withReceipt")
              commands.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const current = yield* service
          .delegateTask(scope, request)
          .pipe(Effect.withTracer(tracer), Effect.flip);
        assert.equal(current.message, hint.message);
        assert.deepEqual(commands, []);
      }),
  );

  it.effect.each(["current", "explicit"] as const)(
    "sendToThread: names a fresh delegated task from the %s title and replays the send",
    (scenario) =>
      Effect.gen(function* () {
        const refuse = yield* Ref.make(false);
        const { orchestration, scope, service, settingsFileProblem, sink, worker } =
          yield* delegationFixture.pipe(
            Effect.provideService(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: () =>
                Effect.flatMap(Ref.get(refuse), (value) =>
                  value
                    ? Effect.fail(new ForkRefusal({ message: "Replay should not call the hook" }))
                    : Effect.void,
                ),
              beforeQueuedDelivery: () => Effect.void,
              runtimeInstructions: () => Effect.undefined,
            }),
          );
        const delegation = {
          task: "Initial review",
          userWords: delegationUserWords,
          profile: "advisor",
          clientRequestId: "initial-delegation",
        };
        const delegated = yield* service.delegateTask(scope, delegation);
        const { childThreadId, childRunId, taskId } = delegated;
        if (childThreadId === null) return yield* Effect.die("Expected a delegated child.");
        yield* worker.drain();
        const parentThreadId = scope.thread.threadId;
        const parent = yield* orchestration.getThreadProjection(parentThreadId);
        const child = yield* orchestration.getThreadProjection(childThreadId);
        const task = parent.subagents.find(({ id }) => id === taskId)!;
        const run = child.runs.find(({ id }) => id === childRunId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("send-title-run-completed"),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
            {
              id: EventId.make("send-title-task-completed"),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: taskId,
              occurredAt: now,
              payload: { ...task, status: "completed", result: "Reviewed.", completedAt: now },
            },
          ],
        });
        const currentTitle = `Review ${"b".repeat(90)}`;
        yield* orchestration.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("send-title-long-name"),
          threadId: childThreadId,
          title: currentTitle,
        });
        const expectedTitle = scenario === "explicit" ? "Second review" : currentTitle;
        const request = {
          threadId: childThreadId,
          message: "a".repeat(100),
          ...(scenario === "explicit" ? { title: expectedTitle } : {}),
          clientRequestId: "send-title-follow-up",
        };
        const commands: string[] = [];
        const tracer = Tracer.make({
          span(options) {
            if (options.name === "orchestrationV2.dispatch.withReceipt")
              commands.push(options.name);
            return new Tracer.NativeSpan(options);
          },
        });
        const send = service.sendToThread(scope, request).pipe(Effect.withTracer(tracer));
        const first = yield* send;
        assert.equal(first.delivery, "started");
        assert.isDefined(first.taskId);
        assert.notEqual(first.taskId, taskId);
        assert.equal(
          (yield* orchestration.getThreadProjection(childThreadId)).thread.title,
          expectedTitle,
        );
        assert.equal(first.link, threadLinkFor(scope, childThreadId, expectedTitle));
        const after = yield* orchestration.getThreadProjection(parentThreadId);
        assert.equal(after.subagents.find(({ id }) => id === first.taskId)?.title, expectedTitle);
        assert.equal(
          after.turnItems.find(({ nodeId }) => nodeId === first.taskId)?.title,
          expectedTitle,
        );
        assert.lengthOf(commands, scenario === "explicit" ? 2 : 1);
        const manualTitle = "Manually renamed child";
        yield* orchestration.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("send-title-manual-rename"),
          threadId: childThreadId,
          title: manualTitle,
        });
        yield* Ref.set(refuse, true);
        yield* Ref.set(
          settingsFileProblem,
          Option.some({
            path: "/config/settings.json",
            issues: "Invalid JSON.",
            runningOn: "defaults",
          }),
        );
        const rejected = yield* Effect.flip(
          service.sendToThread(scope, { ...request, clientRequestId: "new-send" }),
        );
        assert.include(rejected.message, "is running on default settings: Invalid JSON.");
        const rejectedDelegation = yield* Effect.flip(
          service.delegateTask(scope, { ...delegation, clientRequestId: "new-delegation" }),
        );
        assert.include(rejectedDelegation.message, "is running on default settings: Invalid JSON.");
        assert.equal((yield* service.delegateTask(scope, delegation)).taskId, delegated.taskId);
        const replay = yield* send;
        assert.deepEqual(replay, {
          ...first,
          link: threadLinkFor(scope, childThreadId, manualTitle),
        });
        assert.equal(
          (yield* orchestration.getThreadProjection(childThreadId)).thread.title,
          manualTitle,
        );
        assert.lengthOf(commands, scenario === "explicit" ? 4 : 2);
      }),
  );

  it.effect.each([
    "drifted",
    "undrifted",
    "option-only drift",
    "available fallback",
    "unprofiled",
    "normalized Antigravity",
    "Antigravity thinking edit",
    "Antigravity drift",
  ] as const)(
    "sendToThread: keeps the child's model selection and reports profile drift (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const { advisor, orchestration, otherPi, scope, serverSettings, service, sink, worker } =
          yield* delegationFixture;
        const { childThreadId, childRunId } = yield* service.delegateTask(scope, {
          task: "Review the changes.",
          userWords: delegationUserWords,
          ...(scenario === "unprofiled"
            ? {}
            : {
                profile: scenario.includes("Antigravity") ? "antigravity" : "advisor",
              }),
        });
        if (childThreadId === null) return yield* Effect.die("Expected a delegated child.");
        yield* worker.drain();
        const before = yield* orchestration.getThreadProjection(childThreadId);
        const run = before.runs.find(({ id }) => id === childRunId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("profile-send-complete"),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        if (scenario === "normalized Antigravity") {
          assert.equal(before.thread.modelSelection.model, "gemini-4-neon");
          assert.deepEqual(before.thread.modelSelection.options, [
            { id: "thought_level", value: "high" },
          ]);
        }
        if (scenario === "Antigravity thinking edit") {
          yield* orchestration.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("profile-send-thinking-edit"),
            threadId: childThreadId,
            modelSelection: {
              ...before.thread.modelSelection,
              options: [{ id: "thought_level", value: "medium" }],
            },
          });
          yield* worker.drain();
        }
        if (scenario === "available fallback") {
          const { delegation } = yield* serverSettings.getSettings;
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: {
                ...delegation.profiles,
                advisor: {
                  ...advisor,
                  model: "openai:not-installed",
                  fallbacks: [{ model: advisor.model }],
                },
              },
            },
          });
        }
        if (scenario === "Antigravity drift") {
          const { delegation } = yield* serverSettings.getSettings;
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: {
                ...delegation.profiles,
                antigravity: {
                  ...delegation.profiles.antigravity!,
                  model: "google:gemini-4-pro",
                },
              },
            },
          });
        }
        if (
          scenario === "drifted" ||
          scenario === "unprofiled" ||
          scenario === "option-only drift"
        ) {
          const { delegation } = yield* serverSettings.getSettings;
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: {
                ...delegation.profiles,
                advisor: {
                  ...advisor,
                  ...(scenario === "option-only drift"
                    ? {}
                    : { providerInstanceId: otherPi, model: "openai:gpt-6-astra" }),
                  options: { thinking: "medium" },
                },
              },
            },
          });
        }

        const message = "Review the follow-up.";
        const saved = (yield* orchestration.getThreadProjection(childThreadId)).thread
          .modelSelection;
        const sent = yield* service.sendToThread(scope, { threadId: childThreadId, message });
        const after = yield* orchestration.getThreadProjection(childThreadId);
        assert.equal(sent.delivery, "started");
        assert.deepEqual(after.thread.modelSelection, saved);
        assert.sameMembers(
          after.runs.map(({ id }) => id),
          [childRunId, sent.runId],
        );
        assert.deepEqual(after.runs.find(({ id }) => id === sent.runId)?.modelSelection, saved);
        assert.equal(after.messages.find(({ id }) => id === sent.messageId)?.text, message);

        assert.equal(
          "profileNotice" in sent ? sent.profileNotice : undefined,
          scenario === "drifted"
            ? "This child runs gpt-6-sol (pi); its profile now uses gpt-6-astra (pi_other). Call delegate_task with profile advisor to switch it."
            : scenario === "Antigravity drift"
              ? "This child runs gemini-4-neon (antigravity); its profile now uses gemini-4-pro (antigravity). Call delegate_task with profile antigravity to switch it."
              : undefined,
        );
      }),
  );

  it.effect("delegateTask: refuses a busy persistent provider switch and checks child modes", () =>
    Effect.gen(function* () {
      const denyHook = yield* Ref.make(false);
      const checks = yield* Ref.make(0);
      const hooks = Layer.succeed(ForkHooks, {
        agentWorkspace: ForkHooks.keepAgentWorktree,
        beforeAgentRun: () =>
          Ref.update(checks, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(denyHook)),
            Effect.flatMap((deny) =>
              deny
                ? Effect.fail(new ForkRefusal({ message: "Unauthorized hook call" }))
                : Effect.void,
            ),
          ),
        beforeQueuedDelivery: () => Effect.void,
        runtimeInstructions: () => Effect.undefined,
      });
      const { advisor, orchestration, otherPi, service, scope, serverSettings } =
        yield* delegationFixture.pipe(Effect.provide(hooks));
      const request = {
        task: "Review the changes.",
        userWords: delegationUserWords,
        profile: "advisor",
      };
      const { childThreadId } = yield* service.delegateTask(scope, request);
      if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
      const before = yield* orchestration.getThreadProjection(childThreadId);
      const { delegation } = yield* serverSettings.getSettings;
      yield* serverSettings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            advisor: { ...advisor, providerInstanceId: otherPi },
          },
        },
      });
      const busy = yield* service.delegateTask(scope, request).pipe(Effect.flip);
      assert.equal(busy.code, "orchestration_error");
      assert.include(busy.message, "has an active turn. Wait for it to finish");
      assert.notInclude(busy.message, "t3_thread_send");

      yield* orchestration.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("restrict-persistent-parent"),
        threadId: scope.thread.threadId,
        runtimeMode: "approval-required",
      });
      yield* Ref.set(denyHook, true);
      const denied = yield* service.delegateTask(scope, request).pipe(Effect.flip);
      assert.equal(denied.code, "runtime_mode_escalation_denied");
      assert.equal(yield* Ref.get(checks), 1);
      assert.notInclude(denied.message, "t3_thread_send");
      const after = yield* orchestration.getThreadProjection(childThreadId);
      assert.deepEqual(after.thread, before.thread);
      assert.deepEqual(after.runs, before.runs);
    }),
  );

  it.effect.each(["noop", "refuse"] as const)(
    "delegateTask: guards replacement when archive wins the child lock (%s)",
    (mode) =>
      Effect.gen(function* () {
        const checked = yield* Ref.make<
          Array<Parameters<ForkHooks["Service"]["beforeAgentRun"]>[0]>
        >([]);
        const message = "The fork refused to replace the reviewer.";
        const hooks =
          mode === "noop"
            ? ForkHooks.noop
            : Layer.succeed(ForkHooks, {
                agentWorkspace: ForkHooks.keepAgentWorktree,
                beforeAgentRun: (input) =>
                  Effect.gen(function* () {
                    if (input.kind !== "delegateReplace") return;
                    yield* Ref.update(checked, (prior) => [...prior, input]);
                    return yield* new ForkRefusal({ message });
                  }),
                beforeQueuedDelivery: () => Effect.void,
                runtimeInstructions: () => Effect.undefined,
              });
        const { advisor, executor, orchestration, scope, serverSettings, service } =
          yield* delegationFixture.pipe(Effect.provide(hooks));
        const request = {
          task: "Review the changes.",
          userWords: delegationUserWords,
          profile: "advisor",
        };
        const { childThreadId } = yield* service.delegateTask(scope, request);
        if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
        const before = yield* orchestration.getThreadProjection(childThreadId);
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              advisor: { ...advisor, model: "openai:gpt-6-astra" },
            },
          },
        });
        const releaseChild = yield* Deferred.make<void>();
        const holder = yield* executor
          .withLock(childThreadId, Deferred.await(releaseChild))
          .pipe(
            Effect.provideService(References.PreventSchedulerYield, true),
            Effect.forkChild({ startImmediately: true }),
          );
        const archive = yield* orchestration
          .dispatch({
            type: "thread.archive",
            threadId: childThreadId,
            commandId: CommandId.make("archive-before-selection-commit"),
          })
          .pipe(
            Effect.provideService(References.PreventSchedulerYield, true),
            Effect.forkChild({ startImmediately: true }),
          );
        const resolved = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            if (options.name === "OrchestratorV2.refreshPersistentChildSelection") {
              Deferred.doneUnsafe(resolved, Effect.void);
            }
            return new Tracer.NativeSpan(options);
          },
        });
        const refresh = yield* service
          .delegateTask(scope, { ...request, clientRequestId: "replacement-after-archive" })
          .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(resolved);
        yield* Deferred.succeed(releaseChild, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(archive);
        const result = yield* Fiber.join(refresh).pipe(Effect.result);
        if (mode === "refuse") {
          if (Result.isSuccess(result))
            return yield* Effect.die("A replacement was created after refusal.");
          assert.equal(result.failure.message, message);
          assert.deepEqual(yield* Ref.get(checked), [
            {
              kind: "delegateReplace",
              targetThreadId: childThreadId,
              parentThreadId: scope.thread.threadId,
              profile: "advisor",
            },
          ]);
          const parent = yield* orchestration.getThreadProjection(scope.thread.threadId);
          assert.deepEqual(
            parent.subagents.map((task) => task.childThreadId),
            [childThreadId],
          );
          return;
        }
        if (Result.isFailure(result)) return yield* result.failure;
        const replacement = result.success;
        assert.isNotNull(replacement.childThreadId);
        assert.notEqual(replacement.childThreadId, childThreadId);
        const archived = yield* orchestration.getThreadProjection(childThreadId);
        assert.isNotNull(archived.thread.archivedAt);
        assert.deepEqual(archived.thread.modelSelection, before.thread.modelSelection);
      }),
  );

  it.effect(
    "delegateTask: retries when persistent settings drift while waiting for the child lock",
    () =>
      Effect.gen(function* () {
        const { advisor, executor, orchestration, scope, serverSettings, service } =
          yield* delegationFixture;
        const request = {
          task: "Review the changes.",
          userWords: delegationUserWords,
          profile: "advisor",
        };
        const { childThreadId } = yield* service.delegateTask(scope, request);
        if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
        const before = yield* orchestration.getThreadProjection(childThreadId);
        const { delegation } = yield* serverSettings.getSettings;
        for (const thinking of ["medium", "xhigh"] as const) {
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: { ...delegation.profiles, advisor: { ...advisor, options: { thinking } } },
            },
          });
          const releaseChild = yield* Deferred.make<void>();
          const holder = yield* executor
            .withLock(childThreadId, Deferred.await(releaseChild))
            .pipe(
              Effect.provideService(References.PreventSchedulerYield, true),
              Effect.forkChild({ startImmediately: true }),
            );
          const resolved = yield* Deferred.make<void>();
          const tracer = Tracer.make({
            span(options) {
              if (options.name === "OrchestratorV2.refreshPersistentChildSelection") {
                Deferred.doneUnsafe(resolved, Effect.void);
              }
              return new Tracer.NativeSpan(options);
            },
          });
          const refresh = yield* service
            .delegateTask(scope, request)
            .pipe(
              Effect.withTracer(tracer),
              Effect.flip,
              Effect.forkChild({ startImmediately: true }),
            );
          yield* Deferred.await(resolved);
          yield* serverSettings.updateSettings({
            delegation: {
              ...delegation,
              profiles: {
                ...delegation.profiles,
                advisor: { ...advisor, model: "openai:gpt-6-astra" },
              },
            },
          });
          yield* Deferred.succeed(releaseChild, undefined);
          yield* Fiber.join(holder);
          const stale = yield* Fiber.join(refresh);
          assert.equal(stale.code, "invalid_request");
          assert.include(stale.message, "Retry with the current profile");
          assert.notInclude(stale.message, "t3_thread_send");
          const after = yield* orchestration.getThreadProjection(childThreadId);
          assert.deepEqual(after.thread, before.thread);
        }
        const retry = yield* service.delegateTask(scope, request).pipe(Effect.flip);
        assert.include(retry.message, "t3_thread_send");
        const afterRetry = yield* orchestration.getThreadProjection(childThreadId);
        assert.equal(afterRetry.thread.modelSelection.model, "gpt-6-astra");
        assert.deepEqual(afterRetry.runs, before.runs);
      }),
  );

  it.effect("delegateTask: an older persistent request cannot overwrite a newer selection", () =>
    Effect.gen(function* () {
      const { advisor, afterSettingsRead, orchestration, scope, serverSettings, service } =
        yield* delegationFixture;
      const request = {
        task: "Review the changes.",
        userWords: delegationUserWords,
        profile: "advisor",
      };
      const { childThreadId } = yield* service.delegateTask(scope, request);
      if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
      const { delegation } = yield* serverSettings.getSettings;
      yield* serverSettings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            advisor: { ...advisor, options: { thinking: "medium" } },
          },
        },
      });
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(
        afterSettingsRead,
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
      const older = yield* service
        .delegateTask(scope, request)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(entered);
      yield* serverSettings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            advisor: { ...advisor, model: "openai:gpt-6-astra", options: { thinking: "medium" } },
          },
        },
      });
      const newer = yield* service.delegateTask(scope, request).pipe(Effect.flip);
      assert.include(newer.message, "t3_thread_send");
      const updated = yield* orchestration.getThreadProjection(childThreadId);
      assert.equal(updated.thread.modelSelection.model, "gpt-6-astra");
      yield* Deferred.succeed(release, undefined);
      const stale = yield* Fiber.join(older);
      assert.equal(stale.message, newer.message);
      const child = yield* orchestration.getThreadProjection(childThreadId);
      assert.deepEqual(child.thread.modelSelection, updated.thread.modelSelection);
    }),
  );

  it.effect(
    "delegateTask: does not configure a persistent child after Stop wins during resolution",
    () =>
      Effect.gen(function* () {
        const { advisor, beforeProviderRead, orchestration, scope, serverSettings, service } =
          yield* delegationFixture;
        const request = {
          task: "Review the changes.",
          userWords: delegationUserWords,
          profile: "advisor",
        };
        const { childThreadId } = yield* service.delegateTask(scope, request);
        if (childThreadId === null) return yield* Effect.die("Expected a persistent child.");
        const before = yield* orchestration.getThreadProjection(childThreadId);
        const { delegation } = yield* serverSettings.getSettings;
        yield* serverSettings.updateSettings({
          delegation: {
            ...delegation,
            profiles: {
              ...delegation.profiles,
              advisor: { ...advisor, model: "openai:gpt-6-astra" },
            },
          },
        });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          beforeProviderRead,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const refresh = yield* service
          .delegateTask(scope, request)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);
        yield* orchestration.dispatch({
          type: "thread.stop",
          threadId: scope.thread.threadId,
          commandId: CommandId.make("stop-before-selection-commit"),
        });
        yield* Deferred.succeed(release, undefined);
        const stopped = yield* Fiber.join(refresh);
        assert.equal(stopped.code, "parent_not_active");
        assert.notInclude(stopped.message, "t3_thread_send");
        const child = yield* orchestration.getThreadProjection(childThreadId);
        assert.deepEqual(child.thread.modelSelection, before.thread.modelSelection);
      }),
  );

  it.effect("delegateTask: cancels a persistent waiter before the first dispatch unlocks", () =>
    Effect.gen(function* () {
      const { executor, orchestration, service, scope } = yield* delegationFixture;
      const parentThreadId = scope.thread.threadId;
      const releaseDispatch = yield* Deferred.make<void>();
      const dispatchLock = yield* executor
        .withLock(parentThreadId, Deferred.await(releaseDispatch))
        .pipe(Effect.forkChild({ startImmediately: true }));
      let childLookups = 0;
      let dispatches = 0;
      const tracer = Tracer.make({
        span(options) {
          if (options.name === "ThreadManagementService.listAppOwnedChildThreadIds") childLookups++;
          if (options.name === "orchestrationV2.threadManagement.ensureCommandTranscripts")
            dispatches++;
          return new Tracer.NativeSpan(options);
        },
      });
      const start = (profile: string) =>
        service
          .delegateTask(scope, {
            task: "Review the changes.",
            userWords: delegationUserWords,
            profile,
          })
          .pipe(
            Effect.withTracer(tracer),
            Effect.provideService(References.PreventSchedulerYield, true),
            Effect.forkChild({ startImmediately: true }),
          );
      const first = yield* start("advisor");
      const holderLookups = childLookups;
      const waiter = yield* start("reviewer");
      const waiterLookups = childLookups - holderLookups;
      yield* Effect.sync(() => waiter.interruptUnsafe());
      const exitWhileLocked = waiter.pollUnsafe();

      yield* Deferred.succeed(releaseDispatch, undefined);
      yield* Fiber.join(dispatchLock);
      const firstTask = yield* Fiber.join(first);
      yield* Fiber.await(waiter);

      assert.equal(holderLookups, 2);
      assert.equal(waiterLookups, 1);
      assert.isTrue(
        exitWhileLocked !== undefined && Exit.hasInterrupts(exitWhileLocked),
        "The caller must exit before the holder releases its lock.",
      );
      assert.equal(dispatches, 1);
      const parent = yield* orchestration.getThreadProjection(parentThreadId);
      assert.deepEqual(
        parent.subagents.map(({ id }) => id),
        [firstTask.taskId],
      );
    }),
  );

  it.effect("delegateTask: allows repeated children when persistence is off or omitted", () =>
    Effect.gen(function* () {
      const { service, scope } = yield* delegationFixture;
      for (const profile of ["shared", "transient"]) {
        const request = { task: "Review the changes.", userWords: delegationUserWords, profile };
        const first = yield* service.delegateTask(scope, request);
        const second = yield* service.delegateTask(scope, request);
        assert.isNotNull(first.childThreadId);
        assert.isNotNull(second.childThreadId);
        assert.notEqual(second.childThreadId, first.childThreadId);
      }
    }),
  );

  it.effect("delegateTask: cwd rejects invalid folders and incompatible options", () =>
    Effect.gen(function* () {
      const { fs, path, parentCwd, service, scope } = yield* delegationFixture;
      const file = path.join(parentCwd, "file");
      yield* fs.writeFileString(file, "not a directory");
      const invalidRequests = [
        [{ cwd: parentCwd, isolation: "worktree" as const }, /cwd.*isolation.*worktree/],
        [{ cwd: parentCwd, profile: "worktree" }, /cwd.*worktree.*profile/],
        [
          { cwd: parentCwd, target: { environmentId: scope.environmentId } },
          /cwd.*target\.environmentId/,
        ],
        [{ cwd: "relative" }, /cwd.*absolute/],
        [{ cwd: path.join(parentCwd, "missing") }, /cwd.*does not exist/],
        [{ cwd: file }, /cwd.*not a directory/],
      ] as const;
      for (const [input, message] of invalidRequests) {
        const error = yield* service
          .delegateTask(scope, {
            task: "Invalid delegate.",
            userWords: delegationUserWords,
            ...input,
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.match(error.message, message);
      }
    }),
  );
});
