import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";

export const makeMcpAppServerAllowed =
  (getSettings: ServerSettingsService["Service"]["getSettings"]) => (server: string) =>
    getSettings.pipe(
      Effect.map(({ mcpAppAllowedServers }) => mcpAppAllowedServers?.includes(server) ?? true),
      Effect.catch((cause) =>
        Effect.logWarning("Unable to read the MCP App server allowlist.", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

const allow = () => Effect.succeed(true);

export const mcpAppServerPolicy = Effect.serviceOption(ForkHooks).pipe(
  Effect.map((hooks) => Option.getOrUndefined(hooks)?.mcpAppServerAllowed ?? allow),
);
