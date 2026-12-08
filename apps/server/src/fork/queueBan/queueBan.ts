import * as Effect from "effect/Effect";
import { ForkRefusal, type ForkHooks } from "../ForkHooks.ts";

export const beforeQueuedDelivery: ForkHooks["Service"]["beforeQueuedDelivery"] = ({
  creationSource,
  scheduledTaskId,
  handoffContinuation,
  serverFollowUp,
}) =>
  creationSource === "mcp" &&
  scheduledTaskId === undefined &&
  !handoffContinuation &&
  !serverFollowUp
    ? Effect.fail(new ForkRefusal({ message: 'MCP sends cannot queue. Use mode "auto".' }))
    : Effect.void;
