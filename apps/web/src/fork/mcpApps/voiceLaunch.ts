import * as Predicate from "effect/Predicate";
import type { McpAppReference } from "@t3tools/shared/mcpApp";

export function isActivatedVoiceLaunch(
  activated: boolean,
  tool: unknown,
  app: McpAppReference,
  name: string,
  args: object,
): boolean {
  if (!activated || name !== "voice_conversation" || Object.keys(args).length !== 0) return false;
  const proxied = app.resourceUri === "ui://voice/ui%3A%2F%2Fvoice%2Fplayer";
  if (app.server === "voice")
    return app.tool === "voice_open" && (proxied || app.resourceUri === "ui://voice/player");
  if (
    !proxied ||
    app.server !== "codemode" ||
    !Predicate.isObject(tool) ||
    !Predicate.isObject(tool._meta)
  )
    return false;
  const map = tool._meta["codemode/appToolNames"];
  return (
    Predicate.isObject(map) &&
    map.voice_open === app.tool &&
    typeof tool.name === "string" &&
    map.voice_conversation === tool.name
  );
}
