import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("error"),
      status: Schema.Literal(400),
      error: Schema.Struct({
        type: Schema.Literal("invalid_request_error"),
        code: Schema.Literal("unsupported_value"),
        param: Schema.String,
        message: Schema.String,
      }),
    }),
  ),
);

export function rejectedReasoningHistory(message: string, model: string): boolean {
  const failure = decodeFailure(message);
  if (Option.isNone(failure)) return false;
  const error = failure.value.error;
  return (
    /^input\[\d+\]\.reasoning\.effort$/.test(error.param) &&
    error.message.startsWith(
      `Unsupported value: 'disabled' is not supported with the '${model}' model.`,
    )
  );
}
