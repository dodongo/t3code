import * as Schema from "effect/Schema";

export const reviewLoopFields = {
  reviewLoop: Schema.optionalKey(
    Schema.Struct({
      maxRounds: Schema.Int.check(Schema.isGreaterThan(0)),
      lowScore: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
      maxLowScores: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};
