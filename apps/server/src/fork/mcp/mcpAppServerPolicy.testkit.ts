import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { makeMcpAppServerAllowed } from "./mcpAppServerPolicy.ts";

export const layerMcpAppServerPolicy = Layer.unwrap(
  Effect.map(ServerSettingsService, ({ getSettings }) =>
    Layer.mock(ForkHooks)({ mcpAppServerAllowed: makeMcpAppServerAllowed(getSettings) }),
  ),
);
