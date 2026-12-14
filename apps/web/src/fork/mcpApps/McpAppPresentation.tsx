import type { McpAppDisplayMode } from "@t3tools/client-runtime/mcp-apps";
import { useGT } from "gt-react";
import { Maximize2Icon, Minimize2Icon, PictureInPicture2Icon } from "lucide-react";
import type { FocusEvent, RefCallback, ToggleEvent } from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";

import "./dock.css";

export const mcpAppPopoverSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

const pipSlot: { active: { readonly returnInline: () => void } | undefined } = {
  active: undefined,
};

export function useMcpAppPresentation({
  mode,
  setMode,
  onFullscreenChange,
  onPipChange,
}: {
  readonly mode: McpAppDisplayMode;
  readonly setMode: (mode: McpAppDisplayMode) => void;
  readonly onFullscreenChange: ((active: boolean) => void) | undefined;
  readonly onPipChange: ((active: boolean) => void) | undefined;
}) {
  const readModeCallback = useStableCallback((mode: McpAppDisplayMode) =>
    mode === "pip" ? onPipChange : onFullscreenChange,
  );
  const attachChrome: RefCallback<HTMLDivElement> = (chrome) => {
    const box = chrome?.parentElement;
    if (!box || mode === "inline") return;
    const claim = mode === "pip" ? { returnInline: () => setMode("inline") } : undefined;
    if (claim) {
      const previous = pipSlot.active;
      pipSlot.active = claim;
      previous?.returnInline();
    }
    box.showPopover();
    const notify = readModeCallback(mode);
    notify?.(true);
    return () => {
      if (box.matches(":popover-open")) box.hidePopover();
      if (claim && pipSlot.active === claim) pipSlot.active = undefined;
      notify?.(false);
    };
  };

  const boxProps = {
    ...(mcpAppPopoverSupported
      ? {
          popover: mode === "pip" ? ("manual" as const) : ("auto" as const),
          onToggle: (event: ToggleEvent<HTMLDivElement>) => {
            if (
              mode === "fullscreen" &&
              event.newState === "closed" &&
              !event.currentTarget.matches(":popover-open")
            ) {
              setMode("inline");
            }
          },
          onBlur: (event: FocusEvent<HTMLDivElement>) => {
            const box = event.currentTarget;
            if (
              mode === "fullscreen" &&
              box.popover === "auto" &&
              event.relatedTarget instanceof Node &&
              !box.contains(event.relatedTarget)
            ) {
              setMode("inline");
            }
          },
        }
      : {}),
    "data-mcp-app-pip": mode === "pip" ? "" : undefined,
    "data-mcp-app-fullscreen": mode === "fullscreen" ? "" : undefined,
    className: cn(
      "overflow-hidden",
      mode === "fullscreen"
        ? "fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col border-0 bg-background p-0"
        : mode === "pip"
          ? "fixed inset-auto right-4 bottom-4 m-0 flex h-[min(320px,calc(100dvh-2rem))] max-h-none w-[min(420px,calc(100dvw-2rem))] max-w-none flex-col rounded-lg border border-border bg-background p-0 text-foreground shadow-lg"
          : "relative! m-0 block! size-full border-0 bg-transparent p-0 text-inherit",
    ),
  };
  return { attachChrome, boxProps };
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
  return (
    <div className="flex shrink-0 gap-1">
      {mode !== "pip" && (
        <Button
          aria-label={gt`Pop out`}
          size="icon-sm"
          variant="ghost"
          onClick={() => setMode("pip")}
        >
          <PictureInPicture2Icon className="size-4" />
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
