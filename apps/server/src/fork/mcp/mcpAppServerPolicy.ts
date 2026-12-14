import type { ProviderAdapterV2McpTool } from "@t3tools/provider-core/server/ProviderAdapter";
import { mcpAppToolResourceUri, type McpAppReference } from "@t3tools/shared/mcpApp";
import * as Predicate from "effect/Predicate";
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

function toolNames(tool: ProviderAdapterV2McpTool | undefined) {
  const meta = tool?._meta;
  const names = Predicate.isObject(meta) ? meta["codemode/appToolNames"] : undefined;
  return Predicate.isObject(names) ? names : undefined;
}

export const mcpAppRouting = Effect.serviceOption(ForkHooks).pipe(
  Effect.map((hooks) => {
    const allowed = Option.getOrUndefined(hooks)?.mcpAppServerAllowed;
    const proxied = (app: McpAppReference) => allowed !== undefined && app.server === "codemode";
    return {
      allowed(app: McpAppReference, uri = app.resourceUri) {
        if (!proxied(app) || !allowed) return allowed?.(app.server) ?? allow();
        const mount = /^ui:\/\/([^/]+)\/.+$/u.exec(app.resourceUri)?.[1];
        if (!mount || !uri.startsWith(`ui://${mount}/`)) return Effect.succeed(false);
        try {
          const server = decodeURIComponent(mount);
          return allowed(app.server).pipe(
            Effect.flatMap((ok) => (ok ? allowed(server) : Effect.succeed(false))),
          );
        } catch {
          return Effect.succeed(false);
        }
      },
      find(
        app: McpAppReference,
        tools: readonly ProviderAdapterV2McpTool[],
        name: string | undefined,
      ) {
        if (!proxied(app)) return tools.find((tool) => tool.name === (name ?? app.tool));
        const opener = tools.find((tool) => tool.name === app.tool);
        const names = toolNames(opener);
        if (
          !opener ||
          mcpAppToolResourceUri(opener._meta) !== app.resourceUri ||
          !names ||
          !Object.values(names).includes(app.tool)
        )
          return undefined;
        if (name === undefined) return opener;
        if (!Object.hasOwn(names, name)) return undefined;
        const target = tools.find((tool) => tool.name === names[name]);
        const aliases = toolNames(target);
        return aliases &&
          Object.keys(aliases).length === Object.keys(names).length &&
          Object.entries(names).every(
            ([key, value]) => Object.hasOwn(aliases, key) && aliases[key] === value,
          )
          ? target
          : undefined;
      },
    };
  }),
);

export const mcpAppServerPolicy = Effect.serviceOption(ForkHooks).pipe(
  Effect.map((hooks) => Option.getOrUndefined(hooks)?.mcpAppServerAllowed ?? allow),
);
