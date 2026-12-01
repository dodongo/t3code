import * as Schema from "effect/Schema";

export const reviewLoopFields = (profileName: Schema.String) => ({
  reviewLoop: Schema.optionalKey(
    Schema.Struct({
      maxRounds: Schema.Int.check(Schema.isGreaterThan(0)),
      lowScore: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
      maxLowScores: Schema.Int.check(Schema.isGreaterThan(0)),
      escalateTo: profileName,
    }),
  ),
});

export function validateReviewLoopAdvisors({
  profiles,
  mainProfiles,
}: {
  readonly profiles: Readonly<
    Record<
      string,
      {
        readonly reviewLoop?: { readonly escalateTo: string };
        readonly allowedProfiles?: ReadonlyArray<string>;
      }
    >
  >;
  readonly mainProfiles?: ReadonlyArray<string>;
}) {
  for (const [name, profile] of Object.entries(profiles)) {
    const advisor = profile.reviewLoop?.escalateTo;
    if (advisor === undefined) continue;
    if (advisor === name || !Object.hasOwn(profiles, advisor)) {
      return `Review loop for ${name} must escalate to a different configured delegation profile.`;
    }
    if (mainProfiles?.includes(name) && !mainProfiles.includes(advisor)) {
      return `Review loop advisor ${advisor} for ${name} must be in mainProfiles.`;
    }
    for (const [caller, { allowedProfiles }] of Object.entries(profiles)) {
      if (allowedProfiles?.includes(name) && !allowedProfiles.includes(advisor)) {
        return `Profile ${caller} must allow advisor ${advisor} to use review loop profile ${name}.`;
      }
    }
  }
  return true;
}
