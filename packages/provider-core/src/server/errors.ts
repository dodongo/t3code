import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as Schema from "effect/Schema";
import type * as PlatformError from "effect/PlatformError";

export const isMissingProviderExecutable = ({ reason }: PlatformError.PlatformError) =>
  reason._tag === "NotFound" && reason.module === "ChildProcess" && reason.method === "spawn";

export class ProviderDriverError extends Schema.TaggedError<ProviderDriverError>()(
  "ProviderDriverError",
  {
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider driver '${this.driver}' failed to create instance '${this.instanceId}': ${this.detail}`;
  }
}

export class ProviderCredentialError extends Schema.TaggedError<ProviderCredentialError>()(
  "ProviderCredentialError",
  {
    operation: Schema.Literals(["get", "set", "remove"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} stored provider credentials.`;
  }
}
