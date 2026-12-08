import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { VOICE_OFF, VoiceState } from "../speech.ts";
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

const DelegationProfile = rejectUnknownProfileFields(
  Schema.Struct({
    ...delegationInstructionFields,
    model: Schema.toEncoded(DelegationModelReferenceParts),
    providerInstanceId: Schema.optionalKey(ProviderInstanceId),
    options: Schema.optionalKey(DelegationProfileOptions),
    deniedSkills: Schema.Array(SkillName).check(Schema.isMaxLength(256), Schema.isUnique()),
    checkout: Schema.Literals(["shared", "worktree"]),
    persistent: Schema.optionalKey(Schema.Boolean),
    inheritContext: Schema.optionalKey(Schema.Boolean),
    ...reviewLoopFields,
    timeLimitMinutes: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    allowedProfiles: Schema.optionalKey(
      Schema.Array(DelegationProfileName).check(Schema.isUnique(), Schema.isMaxLength(256)),
    ),
  }),
);

const PositiveSeconds = Schema.Int.check(Schema.isGreaterThan(0));
const IdleCheck = Schema.Struct({
  firstDelaySeconds: Schema.optionalKey(
    PositiveSeconds.annotate({
      description: "Delay before the first idle check. Defaults to 10 seconds.",
    }),
  ),
  maxGapSeconds: Schema.optionalKey(
    PositiveSeconds.annotate({
      description: "Cap on the doubling delay between repeat idle checks. Defaults to 300 seconds.",
    }),
  ),
  instructionText: Schema.optionalKey(
    PolicyInstructionText.annotate({
      description: "Instruction appended to the computed idle status.",
    }),
  ),
});

const TimeLimit = Schema.Struct({
  reminders: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        percent: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
        text: PolicyInstructionText,
      }),
    )
      .check(
        Schema.isMaxLength(99),
        Schema.makeFilter(
          (reminders) =>
            reminders.every(
              (reminder, index) => (reminders[index - 1]?.percent ?? 0) < reminder.percent,
            ) || "Reminder percentages must be in strictly increasing order.",
        ),
      )
      .annotate({
        description:
          "Reminders ordered by percentage of the time limit. Defaults to reminders at 75% and 90%. An empty list disables reminders.",
      }),
  ),
  firstMessageText: Schema.optionalKey(
    PolicyInstructionText.annotate({
      description:
        "Time limit notice appended to the delegated task's first message. Use {minutes} to insert the configured time limit in minutes.",
    }),
  ),
  addedTimeText: Schema.optionalKey(
    PolicyInstructionText.annotate({
      description:
        "Message sent to a delegated task when its parent adds time. Use {minutes} for the new time limit and {addedMinutes} for the minutes added.",
    }),
  ),
});

export const DelegationSettings = Schema.Struct({
  ...agentWorktreeFields,
  ...delegationInstructionFields,
  idleCheck: Schema.optionalKey(IdleCheck),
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

const UsageBudgetCommand = Schema.Array(TrimmedNonEmptyString);

export const forkServerSettingsFields = {
  voice: VoiceState.pipe(Schema.withDecodingDefault(Effect.succeed(VOICE_OFF))),
  delegation: DelegationSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({ providerByVendor: {}, profiles: {} })),
  ),
  usageBudgetCommand: UsageBudgetCommand.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
};

export const forkServerSettingsPatchFields = {
  voice: Schema.optionalKey(VoiceState),
  delegation: Schema.optionalKey(DelegationSettings),
  usageBudgetCommand: Schema.optionalKey(UsageBudgetCommand),
};
