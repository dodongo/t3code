import * as Schema from "effect/Schema";
import { PolicyInstructionText } from "./delegationInstructions.ts";

const ReviewScore = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }));

export const reviewLoopFields = {
  reviewLoop: Schema.optionalKey(
    Schema.Struct({
      maxRounds: Schema.Int.check(Schema.isGreaterThan(0)),
      lowScore: ReviewScore,
      maxLowScores: Schema.Int.check(Schema.isGreaterThan(0)),
      approveScore: Schema.optionalKey(
        ReviewScore.annotate({
          description: "Minimum score for an APPROVE verdict to count. Defaults to 4.",
        }),
      ),
      stopInstruction: Schema.optionalKey(
        PolicyInstructionText.annotate({
          description: "Instruction appended to the computed review-stop reason.",
        }),
      ),
    }),
  ),
};
