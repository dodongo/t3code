import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { observeResize } from "~/lib/observeResize";
import { MCP_APP_PROTOCOL_VERSION } from "@t3tools/shared/mcpApp";
import { GTProvider, T, initializeGT } from "gt-react";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { WorkflowGraph } from "./WorkflowGraph";
import "./workflowDocument.css";

type Graph = Pick<ComponentProps<typeof WorkflowGraph>, "workflow" | "detail" | "snapshot">;

async function start(container: HTMLElement, uri: string) {
  await initializeGT({ defaultLocale: "en", locales: ["en"], loadTranslations: async () => ({}) });
  const root = createRoot(container);
  const post = (message: object) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const expand = () =>
    post({ id: "expand", method: "ui/request-display-mode", params: { mode: "fullscreen" } });
  const environment = decodeURIComponent(container.dataset.environment ?? "");
  let linkId = 0;
  let supportsFullscreen = false;
  let inline = true;
  let stale = false;
  const render = (failed: boolean) => {
    stale = failed;
    root.render(
      <GTProvider>
        {stale && (
          <p role="alert">
            <T>Cannot refresh workflow. Retrying…</T>
          </p>
        )}
        {graph && (
          <WorkflowGraph
            key={graph.detail?.run.runId ?? graph.workflow}
            {...graph}
            standalone
            onOpenThread={({ threadId, environmentId }) => {
              const url = hostedThreadLink({
                threadId: ThreadId.make(threadId),
                environmentId: EnvironmentId.make(environmentId ?? environment),
              });
              post({ id: `thread-${++linkId}`, method: "ui/open-link", params: { url } });
            }}
            onExpand={inline && supportsFullscreen ? expand : undefined}
          />
        )}
      </GTProvider>,
    );
  };
  let graph: Graph | undefined;
  let request = 0;
  let timer: number;
  let ready = false;
  const refresh = () => {
    if (document.hidden || !ready) return;
    post({ id: ++request, method: "resources/read", params: { uri } });
    timer = window.setTimeout(() => {
      render(true);
      refresh();
    }, 15000);
  };
  const visibility = () => {
    window.clearTimeout(timer);
    refresh();
  };
  let stopObserving: (() => void) | undefined;
  function receive(event: MessageEvent) {
    const message = event.data;
    if (event.source !== window.parent || message?.jsonrpc !== "2.0") return;
    if (message.method === "ui/resource-teardown") {
      window.clearTimeout(timer);
      stopObserving?.();
      window.removeEventListener("message", receive);
      document.removeEventListener("visibilitychange", visibility);
      root.unmount();
      post({ id: message.id, result: {} });
      return;
    }
    if (message.method === "ui/notifications/host-context-changed" || message.id === 0) {
      const context = message.params ?? message.result?.hostContext;
      if (context?.platform) container.dataset.platform = context.platform;
      if (context?.displayMode) container.dataset.mode = context.displayMode;
      if (context?.theme) {
        document.documentElement.style.colorScheme = context.theme;
        container.dataset.theme = context.theme;
      }
      if (context?.displayMode || context?.availableDisplayModes) {
        if (context.displayMode) inline = context.displayMode === "inline";
        if (context.availableDisplayModes)
          supportsFullscreen = context.availableDisplayModes.includes("fullscreen");
        if (ready) render(stale);
      }
      if (message.id !== 0 || ready || !context) return;
      ready = true;
      post({ method: "ui/notifications/initialized", params: {} });
      stopObserving = observeResize(container, () =>
        post({
          method: "ui/notifications/size-changed",
          params: { height: container.offsetHeight },
        }),
      );
      refresh();
      return;
    }
    if (!ready || message.id !== request || message.method) return;
    window.clearTimeout(timer);
    const resource = message.result?.contents?.[0];
    timer = window.setTimeout(refresh, 5000);
    if (resource?.uri === uri && typeof resource.text === "string") {
      try {
        const next = JSON.parse(resource.text) as Graph;
        if (
          typeof next?.workflow === "string" &&
          Array.isArray(next.snapshot?.workflows) &&
          Array.isArray(next.snapshot.runs)
        ) {
          graph = next;
          render(false);
          return;
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    render(true);
  }
  window.addEventListener("message", receive);
  document.addEventListener("visibilitychange", visibility);
  post({
    id: 0,
    method: "ui/initialize",
    params: {
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      appInfo: { name: "workflow-graph", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen", "pip"] },
    },
  });
}

const container = document.getElementById("root");
if (container?.dataset.uri) void start(container, container.dataset.uri);
