import type { HistoryRejection } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("error"),
      status: Schema.Literal(400),
      error: Schema.Struct({
        type: Schema.Literal("invalid_request_error"),
        code: Schema.NullOr(Schema.String),
        param: Schema.NullOr(Schema.String),
        message: Schema.String,
      }),
    }),
  ),
);

export function codexHistoryRejection(
  message: string,
  model: string,
): HistoryRejection | undefined {
  const failure = decodeFailure(message);
  if (Option.isNone(failure)) return;
  const error = failure.value.error;
  if (
    (error.code === "string_above_max_length" &&
      /^input\[\d+\]\.arguments$/.test(error.param ?? "")) ||
    (error.code === null &&
      error.param === null &&
      /^\[StringParam\] \[input\[\d+\]\.arguments\] \[string_above_max_length\] /.test(
        error.message,
      ))
  )
    return "oversized_tool_arguments";
  if (
    error.code === "unsupported_value" &&
    /^input\[\d+\]\.reasoning\.effort$/.test(error.param ?? "") &&
    error.message.startsWith(
      `Unsupported value: 'disabled' is not supported with the '${model}' model.`,
    )
  )
    return "rejected_reasoning_history";
}
