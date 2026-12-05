import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import * as NodeSea from "node:sea";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@t3tools/device/internal/HostProcess/Platform",
  {
    defaultValue: () => NodeOS.platform(),
  },
);

export const HomeDirectory = Context.Reference<string>(
  "@t3tools/device/internal/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@t3tools/device/internal/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const WorkingDirectory = Context.Reference<string>(
  "@t3tools/device/internal/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@t3tools/device/internal/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const IsExecutable = Context.Reference<boolean>(
  "@t3tools/device/internal/HostProcess/IsExecutable",
  {
    defaultValue: () => NodeSea.isSea(),
  },
);

export class HostnameLookupError extends Schema.TaggedError<HostnameLookupError>()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not resolve ${this.hostname}.`;
  }
}

export const UserId = Context.Reference<number | undefined>(
  "@t3tools/device/internal/HostProcess/UserId",
  {
    defaultValue: () => process.getuid?.(),
  },
);
