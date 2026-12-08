import * as Schema from "effect/Schema";

export const PolicyInstructionText = Schema.String.check(
  Schema.isMaxLength(3_500),
  Schema.isPattern(/\S/),
);

export const delegationInstructionFields = {
  instructions: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(
        (text) =>
          new TextEncoder().encode(text).length <= 3_500 ||
          "Instructions exceed 3,500 UTF-8 bytes.",
      ),
    ),
  ),
};
