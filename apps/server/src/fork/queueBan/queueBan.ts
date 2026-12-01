import * as Effect from "effect/Effect";
import { ForkRefusal, type ForkHooks } from "../ForkHooks.ts";

export const beforeQueuedDelivery: ForkHooks["Service"]["beforeQueuedDelivery"] = ({
  creationSource,
}) =>
  creationSource === "mcp"
    ? Effect.fail(new ForkRefusal({ message: 'MCP sends cannot queue. Use mode "auto".' }))
    : Effect.void;
