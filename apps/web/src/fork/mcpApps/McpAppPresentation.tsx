import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { McpAppDisplayMode } from "@t3tools/client-runtime/mcp-apps";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Maximize2Icon, Minimize2Icon, PanelRightIcon, PictureInPicture2Icon } from "lucide-react";
import {
  createContext,
  use,
  useState,
  type FocusEvent,
  type RefCallback,
  type ToggleEvent,
} from "react";

import { Button } from "~/components/ui/button";
import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import "./dock.css";

export const mcpAppPopoverSupported =
  typeof HTMLElement !== "undefined" && "popover" in HTMLElement.prototype;

export const McpAppPanelThread = createContext<ScopedThreadRef | null>(null);
const supportsPanel = typeof Element !== "undefined" && "moveBefore" in Element.prototype;
const pipSlot: {
  active?: {
    readonly id: string;
    readonly box: HTMLElement;
    readonly returnInline: () => void;
  };
} = {};

export function McpAppPanel({ id }: { readonly id: string }) {
  const attach: RefCallback<HTMLDivElement> = (panel) => {
    const app = pipSlot.active;
    if (!panel || app?.id !== id) return;
    const { box } = app;
    const inline = box.parentElement;
    if (!inline) return;
    panel.moveBefore(box, null);
    return () => {
      if (inline.isConnected && box.parentElement === panel) inline.moveBefore(box, null);
    };
  };
  return <div ref={attach} className="flex min-h-0 flex-1 flex-col [&>*]:flex" />;
}

export function useMcpAppPresentation({
  documentId,
  server,
  mode,
  setMode,
  onFullscreenChange,
  onPipChange,
}: {
  readonly documentId: string;
  readonly server: string;
  readonly mode: McpAppDisplayMode;
  readonly setMode: (mode: McpAppDisplayMode) => void;
  readonly onFullscreenChange: ((active: boolean) => void) | undefined;
  readonly onPipChange: ((active: boolean) => void) | undefined;
}) {
  const thread = use(McpAppPanelThread);
  const threadKey = thread && scopedThreadKey(thread);
  const [lastThreadKey, setLastThreadKey] = useState(threadKey);
  if (threadKey !== null && threadKey !== lastThreadKey) {
    setLastThreadKey(threadKey);
    if (lastThreadKey !== null && mode === "pip") setMode("inline");
  }
  const docked = thread !== null && supportsPanel && mode === "pip";
  const id = `mcp-app:${documentId}` as const;
  const readModeCallback = useStableCallback((mode: McpAppDisplayMode) =>
    mode === "pip" ? onPipChange : onFullscreenChange,
  );
  const attachChrome: RefCallback<HTMLDivElement> = (chrome) => {
    const box = chrome?.parentElement;
    const inline = box?.parentElement;
    if (!box || !inline || mode === "inline") return;
    const claim = mode === "pip" ? { id, box, returnInline: () => setMode("inline") } : undefined;
    if (claim) {
      const previous = pipSlot.active;
      pipSlot.active = claim;
      previous?.returnInline();
    }
    let unsubscribe: (() => void) | undefined;
    if (docked) {
      useRightPanelStore.getState().openMcpApp(thread, id, server);
      unsubscribe = useRightPanelStore.subscribe((state) => {
        const { surfaces } = selectThreadRightPanelState(state.byThreadKey, thread);
        if (!surfaces.some((surface) => surface.id === id)) setMode("inline");
      });
    } else {
      box.showPopover();
    }
    const notify = readModeCallback(mode);
    notify?.(true);
    return () => {
      unsubscribe?.();
      if (docked) {
        if (inline.isConnected && box.parentElement !== inline) inline.moveBefore(box, null);
        const store = useRightPanelStore.getState();
        const { surfaces } = selectThreadRightPanelState(store.byThreadKey, thread);
        if (surfaces.some((surface) => surface.id === id)) store.closeSurface(thread, id);
      } else if (box.matches(":popover-open")) box.hidePopover();
      if (claim && pipSlot.active === claim) delete pipSlot.active;
      notify?.(false);
    };
  };

  const boxProps = {
    ...(mcpAppPopoverSupported && !docked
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
        : docked
          ? "hidden size-full min-h-0 flex-col bg-background text-foreground"
          : mode === "pip"
            ? "fixed inset-auto right-4 bottom-4 m-0 flex h-[min(320px,calc(100dvh-2rem))] max-h-none w-[min(420px,calc(100dvw-2rem))] max-w-none flex-col rounded-lg border border-border bg-background p-0 text-foreground shadow-lg"
            : "relative! m-0 block! size-full border-0 bg-transparent p-0 text-inherit",
    ),
  };
  const showInPanel = docked
    ? () => useRightPanelStore.getState().activateSurface(thread, id)
    : undefined;
  return { attachChrome, boxProps, showInPanel };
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
  const canDock = use(McpAppPanelThread) !== null && supportsPanel;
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
