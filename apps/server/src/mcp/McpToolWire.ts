import { advertisedJsonSchema } from "@t3tools/shared/advertisedJsonSchema";
import { DeviceToolError } from "@t3tools/contracts/device";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as AiError from "effect/ai/AiError";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

export const unknownArgumentsMessage = (unknown: ReadonlyArray<string>, acceptedText: string) => {
  const named = unknown
    .slice(0, MAX_NAMED_ARGUMENTS)
    .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
  const more = unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
  return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
};

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Rejects top-level arguments the advertised schema does not list, naming them, and the same inside
 * `delegate_task`'s `target`, where a dropped key runs the task on another model. Other nested objects stay
 * lenient: the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  const targetSchema =
    tool.name === "delegate_task" && Predicate.isObject(properties) ? properties.target : undefined;
  const acceptedTarget =
    Predicate.isObject(targetSchema) && Predicate.isObject(targetSchema.properties)
      ? new Set(Object.keys(targetSchema.properties).map((key) => `target.${key}`))
      : undefined;
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length > 0) return unknownArgumentsMessage(unknown, acceptedText);
      if (acceptedTarget === undefined) return undefined;
      const target =
        typeof input.target === "string"
          ? Option.getOrUndefined(decodeJsonText(input.target))
          : input.target;
      if (!Predicate.isObject(target)) return undefined;
      const unknownTarget = Object.keys(target)
        .map((key) => `target.${key}`)
        .filter((key) => !acceptedTarget.has(key));
      return unknownTarget.length === 0
        ? undefined
        : unknownArgumentsMessage(unknownTarget, [...acceptedTarget].join(", "));
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
export const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

export const withAdvertisedInputSchema = (tool: Tool.Any, wire: McpSchema.Tool) =>
  new McpSchema.Tool({ ...wire, inputSchema: advertisedJsonSchema(tool) });

export const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isDeviceToolError = Schema.is(DeviceToolError);
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

export const deviceScreenshotFailureText = (error: unknown) => {
  if (!isDeviceToolError(error)) {
    return isOrchestratorMcpFailure(error)
      ? error.message
      : (parameterValidationMessage(error) ?? "Device screenshot failed.");
  }
  if (error._tag !== "DeviceOperationError" || error.operation !== "screenshot")
    return error.message;
  const reopen =
    error.reason === "hub_rejected"
      ? " Call device_list to check the device state, and device_open if it needs to be reopened."
      : "";
  return `${error.message}${reopen} If the device is still open, try once with the agent-device command device_open returned: screenshot <path> (after open <app>), then read the file. If that fails too, report both failures and stop.`;
};

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
export const imageToolOptions = <E>(
  tool: Tool.Any,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E>,
  operation: string,
  failureText: string | ((error: E) => string),
) => ({
  tool: new McpSchema.Tool({
    name: tool.name,
    description: Tool.getDescription(tool),
    inputSchema: advertisedJsonSchema(tool),
    annotations: {
      ...Context.getOption(tool.annotations, Tool.Title).pipe(
        Option.map((title) => ({ title })),
        Option.getOrUndefined,
      ),
      readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
      destructiveHint: Context.get(tool.annotations, Tool.Destructive),
      idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
      openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
    },
  }),
  annotations: tool.annotations,
  handle: (payload: Schema.Json) =>
    handle(payload).pipe(
      Effect.matchCauseEffect({
        onFailure: imageToolFailure(tool.name, operation, failureText),
        onSuccess: ({ encodedResult }) => {
          const { screenshot, ...rest } = encodedResult as ImageToolResult;
          const metadata = {
            ...rest,
            screenshot: {
              mimeType: screenshot.mimeType,
              width: screenshot.width,
              height: screenshot.height,
            },
          };
          return Effect.succeed(
            new McpSchema.CallToolResult({
              isError: false,
              structuredContent: metadata,
              content: [
                { type: "text", text: JSON.stringify(metadata) },
                {
                  type: "image" as const,
                  data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                  mimeType: screenshot.mimeType,
                },
              ],
            }),
          );
        },
      }),
    ),
});
