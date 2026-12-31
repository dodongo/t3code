import type { McpAppDisplayMode } from "@t3tools/client-runtime/mcp-apps";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { useMcpAppPresentation } from "~/fork/mcpApps/mcpAppPanel";
import { McpAppModeBar, McpAppModeChrome } from "~/fork/mcpApps/McpAppPresentation";
import { randomUUID } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import type { GraphTarget } from "@t3tools/shared/workflowRunLinks";
import { LiveWorkflowGraph } from "./LiveWorkflowGraph";

export function WorkflowGraphApp({
  environmentId,
  target,
  awaitingUser,
  onFullscreenChange,
  onPipChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: GraphTarget;
  readonly awaitingUser: boolean;
  readonly onFullscreenChange: (active: boolean) => void;
  readonly onPipChange: (active: boolean) => void;
}) {
  const [documentId] = useState(randomUUID);
  const [mode, setMode] = useState<McpAppDisplayMode>("inline");
  if (awaitingUser && mode === "fullscreen") setMode("inline");
  const gt = useGT();
  const server = gt`Workflow graph`;
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const { attachChrome, boxProps, showInPanel } = useMcpAppPresentation({
    documentId,
    server,
    mode,
    setMode,
    onFullscreenChange,
    onPipChange,
  });
  return (
    <>
      {!showInPanel && (
        <McpAppModeBar mode={mode} setMode={setMode} canFullscreen={!awaitingUser} />
      )}
      <div
        className={
          showInPanel
            ? "flex h-10 justify-center"
            : "h-[min(34rem,70dvh)] overflow-hidden rounded-xl border border-border"
        }
      >
        {showInPanel && (
          <Button size="sm" variant="outline" onClick={showInPanel}>
            <T>Show in side panel</T>
          </Button>
        )}
        <div
          {...boxProps}
          style={mode === "fullscreen" ? { paddingTop: nativeTitlebarHeight } : undefined}
        >
          <McpAppModeChrome
            mode={mode}
            server={server}
            setMode={setMode}
            canFullscreen={!awaitingUser}
            attachChrome={attachChrome}
          />
          <div className="h-full min-h-0 overflow-auto overscroll-contain p-3">
            <LiveWorkflowGraph environmentId={environmentId} target={target} />
          </div>
        </div>
      </div>
    </>
  );
}
