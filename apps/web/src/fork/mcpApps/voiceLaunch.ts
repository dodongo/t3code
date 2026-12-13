import type { McpAppReference } from "@t3tools/shared/mcpApp";

export function isActivatedVoiceLaunch(
  frame: HTMLIFrameElement,
  app: McpAppReference,
  name: string,
  args: object,
): boolean {
  return (
    app.server === "voice" &&
    app.tool === "voice_open" &&
    (app.resourceUri === "ui://voice/player" ||
      app.resourceUri === "ui://voice/ui%3A%2F%2Fvoice%2Fplayer") &&
    name === "voice_conversation" &&
    Object.keys(args).length === 0 &&
    frame.ownerDocument.activeElement === frame &&
    frame.ownerDocument.defaultView?.navigator.userActivation?.isActive === true
  );
}
