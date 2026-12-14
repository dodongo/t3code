import type { McpAppDisplayMode } from "@t3tools/client-runtime/mcp-apps";
import { useGT } from "gt-react";
import { Maximize2Icon, Minimize2Icon, PanelRightIcon, PictureInPicture2Icon } from "lucide-react";
import { use, type RefCallback } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import {
  McpAppPanelThread,
  mcpAppPanelRef,
  mcpAppPopoverSupported,
  mcpAppPanelSupported,
} from "./mcpAppPanel";
import "./dock.css";

export function McpAppPanel({ id }: { readonly id: string }) {
  return <div ref={mcpAppPanelRef(id)} className="flex min-h-0 flex-1 flex-col [&>*]:flex" />;
}

function McpAppModeButtons({
  mode,
  setMode,
  canFullscreen,
}: {
  readonly mode: McpAppDisplayMode;
  readonly setMode: (mode: McpAppDisplayMode) => void;
  readonly canFullscreen: boolean;
}) {
  const gt = useGT();
  const canDock = use(McpAppPanelThread) !== null && mcpAppPanelSupported;
  const pin = canDock ? gt`Pin to side panel` : gt`Pop out`;
  return (
    <div className="flex shrink-0 gap-1">
      {mode !== "pip" && (
        <Button
          aria-label={pin}
          title={pin}
          size="icon-sm"
          variant="ghost"
          onClick={() => setMode("pip")}
        >
          {canDock ? (
            <PanelRightIcon className="size-4" />
          ) : (
            <PictureInPicture2Icon className="size-4" />
          )}
        </Button>
      )}
      {mode !== "fullscreen" && (
        <Button
          aria-label={gt`Full screen`}
          size="icon-sm"
          variant="ghost"
          disabled={!canFullscreen}
          onClick={() => setMode("fullscreen")}
        >
          <Maximize2Icon className="size-4" />
        </Button>
      )}
      {mode !== "inline" && (
        <Button
          aria-label={mode === "fullscreen" ? gt`Exit full screen` : gt`Back to chat`}
          size="icon-sm"
          variant="ghost"
          onClick={() => setMode("inline")}
        >
          <Minimize2Icon className="size-4" />
        </Button>
      )}
    </div>
  );
}

/** Inline controls above the app, kept in place while it is in the top layer so the row does not move. */
export function McpAppModeBar({
  mode,
  setMode,
  canFullscreen,
}: {
  readonly mode: McpAppDisplayMode;
  readonly setMode: (mode: McpAppDisplayMode) => void;
  readonly canFullscreen: boolean;
}) {
  if (!mcpAppPopoverSupported) return null;
  return (
    <div className={cn("flex h-8 items-center justify-end", mode !== "inline" && "invisible")}>
      <McpAppModeButtons mode={mode} setMode={setMode} canFullscreen={canFullscreen} />
    </div>
  );
}

/** Header of an app in full screen or picture in picture. */
export function McpAppModeChrome({
  mode,
  server,
  setMode,
  canFullscreen,
  attachChrome,
}: {
  readonly mode: McpAppDisplayMode;
  readonly server: string;
  readonly setMode: (mode: McpAppDisplayMode) => void;
  readonly canFullscreen: boolean;
  readonly attachChrome: RefCallback<HTMLDivElement>;
}) {
  if (!mcpAppPopoverSupported || mode === "inline") return null;
  return (
    <div
      ref={attachChrome}
      className="flex h-10 shrink-0 items-center justify-between gap-2 border-border border-b px-3 text-sm"
    >
      <span className="truncate">{server}</span>
      <McpAppModeButtons mode={mode} setMode={setMode} canFullscreen={canFullscreen} />
    </div>
  );
}
