import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import {
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "../providerInstance.ts";
import { agentWorktreeFields } from "./agentWorktrees.ts";
import { delegationInstructionFields, PolicyInstructionText } from "./delegationInstructions.ts";
import { reviewLoopFields } from "./reviewLoop.ts";

const delegationVendor = Schema.Literals(["openai", "anthropic", "google"]);
export const DelegationModelReferenceParts = Schema.TemplateLiteralParser([
  delegationVendor,
  ":",
  Schema.String.check(
    Schema.isMaxLength(512),
    Schema.isPattern(/^[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u),
  ),
]);

export const DelegationProfileName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
);

const isDelegationVendor = Schema.is(delegationVendor);
const isDelegationProfileName = Schema.is(DelegationProfileName);

export const DelegationProviderByVendor = Schema.Record(Schema.String, ProviderInstanceId).check(
  Schema.makeFilter(
    (routes) => Object.keys(routes).every(isDelegationVendor) || "Unknown delegation model vendor.",
  ),
);

const rejectUnknownProfileFields = <const Fields extends Schema.Struct.Fields>(
  schema: Schema.Struct<Fields>,
) =>
  Schema.StructWithRest(schema, [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter(
      (value) =>
        Object.keys(value).every((key) => Object.hasOwn(schema.fields, key)) ||
        "Unknown delegation profile field.",
    ),
  );

export const DelegationThinking = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[a-z][a-z0-9_-]*$/),
);

const DelegationProfileOptions = rejectUnknownProfileFields(
  Schema.Struct({
    thinking: Schema.optionalKey(DelegationThinking),
  }),
);

export const SkillName = Schema.String.check(
  Schema.isMaxLength(192),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?::[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/),
);

const modelPreference = Schema.Struct({
  model: Schema.toEncoded(DelegationModelReferenceParts),
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  options: Schema.optionalKey(DelegationProfileOptions),
});

const timeLimitMinutes = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isMultipleOf(0.5));
const DelegationProfile = rejectUnknownProfileFields(
  Schema.Struct({
    ...delegationInstructionFields,
    ...modelPreference.fields,
    fallbacks: Schema.optionalKey(
      Schema.Array(rejectUnknownProfileFields(modelPreference)).check(Schema.isMaxLength(16)),
    ),
    excludedModels: Schema.optionalKey(
      Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(512))).check(
        Schema.isMaxLength(64),
        Schema.isUnique(),
      ),
    ),
    deniedSkills: Schema.Array(SkillName).check(Schema.isMaxLength(256), Schema.isUnique()),
    environment: Schema.optionalKey(
      Schema.Record(
        ProviderInstanceEnvironmentVariableName,
        Schema.String.check(Schema.isMaxLength(8_192)),
      )
        .check(
          Schema.makeFilter(
            (variables) =>
              Object.keys(variables).length <= 64 || "At most 64 profile environment variables.",
          ),
          Schema.makeFilter(
            (variables) =>
              Object.keys(variables).every((name) => !/^T3(?:CODE)?_/.test(name)) ||
              "T3_ and T3CODE_ variables are set by T3 Code, not by profiles.",
          ),
        )
        .annotate({
          description:
            "Variables set in this profile's delegated sessions, over the provider instance's environment.",
        }),
    ),
    checkout: Schema.Literals(["shared", "worktree"]),
    persistent: Schema.optionalKey(Schema.Boolean),
    inheritContext: Schema.optionalKey(Schema.Boolean),
    ...reviewLoopFields,
    timeLimitMinutes: Schema.optional(timeLimitMinutes),
    fixedTimeLimitMinutesByModel: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, timeLimitMinutes).annotate({
        description: "Minutes by selected model ID that take precedence over caller overrides.",
      }),
    ),
    timeLimitMinutesByModel: Schema.optionalKey(
      Schema.Record(TrimmedNonEmptyString, timeLimitMinutes).annotate({
        description:
          "Minutes by selected model ID, such as gpt-5.4 for openai:gpt-5.4. Omit the vendor prefix.",
      }),
    ),
    allowedProfiles: Schema.optionalKey(
      Schema.Array(DelegationProfileName).check(Schema.isUnique(), Schema.isMaxLength(256)),
    ),
  }),
);

const TimeLimit = Schema.Struct({
  firstMessageText: Schema.optionalKey(
    PolicyInstructionText.annotate({
      description:
        "Notice for a delegated task's first message and for new or updated tasks sent by its parent. Use {seconds} or {minutes} for the effective limit.",
    }),
  ),
});

export const DelegationSettings = Schema.Struct({
  ...agentWorktreeFields,
  ...delegationInstructionFields,
  mainOrchestratorInstructions: delegationInstructionFields.instructions,
  timeLimit: Schema.optionalKey(TimeLimit),
  providerByVendor: DelegationProviderByVendor,
  profiles: Schema.Record(Schema.String, DelegationProfile).check(
    Schema.makeFilter(
      (profiles) =>
        Object.keys(profiles).every(isDelegationProfileName) || "Invalid delegation profile name.",
    ),
  ),
  mainProfiles: Schema.optionalKey(
    Schema.NonEmptyArray(DelegationProfileName).check(Schema.isUnique()),
  ),
}).check(
  Schema.makeFilter(
    ({ profiles, mainProfiles = [] }) =>
      mainProfiles.every((name) => Object.hasOwn(profiles, name)) ||
      "Unknown main delegation profile.",
  ),
);
export type DelegationSettings = typeof DelegationSettings.Type;

const DelegationPreflight = Schema.NullOr(
  Schema.Struct({
    command: Schema.NonEmptyArray(TrimmedNonEmptyString),
    targets: Schema.NonEmptyArray(
      Schema.Struct({
        providerInstanceId: ProviderInstanceId,
        modelPrefix: Schema.optionalKey(TrimmedNonEmptyString),
      }),
    ),
  }),
).annotate({
  description:
    "Read-only host command run before selecting matching delegation routes. Only exit 0 permits the route. Results are shared for ten seconds. Set null to disable.",
});

const UsageBudgetCommand = Schema.Array(TrimmedNonEmptyString);

const ProviderPinCommand = Schema.Array(TrimmedNonEmptyString).annotate({
  description:
    "Command that installs provider updates instead of T3 Code, both automatic ones and those started from the Update button. It receives the provider driver and the exact version as its last two arguments, so it must support every provider in use.",
});

const AgentConfigRevision = TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
  description:
    "Revision of the deployed agent setup. When it changes, each provider session reopens before its next turn.",
});

const McpAppAllowedServers = Schema.Array(TrimmedNonEmptyString).check(Schema.isUnique()).annotate({
  description:
    "MCP server names allowed to render apps in T3. Omit to allow all servers, or use an empty list to allow none.",
});

const ThreadDeleteFolders = Schema.Array(
  TrimmedNonEmptyString.check(Schema.isPattern(/^~?\/(?:[^{}]*\/)?\{sessionId\}$/)),
).annotate({
  description:
    "Folders to remove with a deleted thread. Each path starts with / or ~/ and ends with the folder {sessionId}, which becomes the provider session id.",
});

export const forkServerSettingsFields = {
  mcpAppAllowedServers: Schema.optionalKey(McpAppAllowedServers),
  agentConfigRevision: Schema.optionalKey(AgentConfigRevision),
  delegation: DelegationSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({ providerByVendor: {}, profiles: {} })),
  ),
  delegationPreflight: Schema.optionalKey(DelegationPreflight),
  usageBudgetCommand: UsageBudgetCommand.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  threadDeleteFolders: ThreadDeleteFolders.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerPinCommand: ProviderPinCommand.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
};

export const forkServerSettingsPatchFields = {
  mcpAppAllowedServers: forkServerSettingsFields.mcpAppAllowedServers,
  agentConfigRevision: Schema.optionalKey(AgentConfigRevision),
  delegation: Schema.optionalKey(DelegationSettings),
  delegationPreflight: forkServerSettingsFields.delegationPreflight,
  usageBudgetCommand: Schema.optionalKey(UsageBudgetCommand),
  threadDeleteFolders: Schema.optionalKey(ThreadDeleteFolders),
  providerPinCommand: Schema.optionalKey(ProviderPinCommand),
};
