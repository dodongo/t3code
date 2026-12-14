import * as Effect from "effect/Effect";

import { ForkHooks } from "../../../fork/ForkHooks.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input, caller) =>
    Effect.gen(function* () {
      const publish = yield* ForkHooks.inlinePublisher(caller);
      const output = { sentMessage: input.message };
      if (publish) yield* publish(output);
      return {
        ...(publish ? {} : output),
        message: "Shown to the user. Don't repeat it.",
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
