import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { LegendListRef } from "@legendapp/list/react";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MessagesTimeline } from "~/components/chat/MessagesTimeline";

vi.mock(import("~/components/chat/McpAppFrame"), () => ({
  McpAppFrame: (props: {
    readonly app: { readonly server: string };
    readonly onPipChange?: (pip: boolean) => void;
    readonly onFullscreenChange?: (fullscreen: boolean) => void;
  }) => (
    <div data-fake-app={props.app.server} style={{ height: 200 }}>
      <button type="button" onClick={() => props.onPipChange?.(true)}>
        {`pip ${props.app.server}`}
      </button>
      <button type="button" onClick={() => props.onPipChange?.(false)}>
        {`inline ${props.app.server}`}
      </button>
      <button type="button" onClick={() => props.onFullscreenChange?.(true)}>
        {`fullscreen ${props.app.server}`}
      </button>
    </div>
  ),
}));

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

const app = (server: string): Entry => ({
  id: `entry-app-${server}`,
  kind: "mcp-app",
  createdAt: CREATED_AT,
  runId: null,
  sourceThreadId: ThreadId.make("thread-1"),
  itemId: TurnItemId.make(`item-${server}`),
  revision: "1",
  mcpApp: { attachmentId: `attachment-${server}`, server, tool: "show", resourceUri: "ui://x" },
});

const messages = (count: number): Entry[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `entry-message-${index}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(`message-${index}`),
      role: "user",
      text: `Message ${index}`,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  }));

const routeThreadKey = () => `environment-local:thread-${Math.random().toString(36).slice(2)}`;

const props = (routeKey: string, entries: Entry[]): TimelineProps => ({
  isWorking: false,
  listRef: createRef<LegendListRef | null>(),
  latestRun: null,
  turnDiffSummaries: [],
  runs: [],
  routeThreadKey: routeKey,
  onOpenThread: () => {},
  onForkFromRun: async () => {},
  supportsConversationRollback: false,
  onRevertToTurnCount: () => {},
  isRevertingCheckpoint: false,
  onImageExpand: () => {},
  activeThreadEnvironmentId: ENVIRONMENT_ID,
  markdownCwd: undefined,
  resolvedTheme: "light",
  timestampFormat: "locale",
  workspaceRoot: undefined,
  anchorMessageId: null,
  onAnchorReady: () => {},
  onAnchorSizeChanged: () => {},
  contentInsetEndAdjustment: 0,
  emptyPlaceholderInset: 0,
  liveFollowEnabled: true,
  onIsAtEndChange: () => {},
  timelineEntries: entries,
});

async function renderApps() {
  const container = document.createElement("div");
  container.style.cssText = "height: 600px; width: 900px; display: flex; flex-direction: column;";
  const routeKey = routeThreadKey();
  const screen = await render(<MessagesTimeline {...props(routeKey, [app("a"), app("b")])} />, {
    container,
  });
  const click = (label: string) =>
    act(() => {
      const button = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === label,
      );
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    });
  const mounted = () =>
    [...container.querySelectorAll("[data-fake-app]")].map((node) =>
      node.getAttribute("data-fake-app"),
    );
  const scrollAway = async () => {
    await screen.rerender(
      <MessagesTimeline {...props(routeKey, [app("a"), app("b"), ...messages(80)])} />,
    );
    await expect.poll(() => container.textContent).toContain("Message 79");
  };
  return Object.assign(screen, { click, mounted, scrollAway });
}

describe("picture-in-picture MCP app rows", () => {
  it("keeps only the pip app mounted after the timeline follows new messages", async () => {
    await using screen = await renderApps();
    await screen.click("pip a");
    await screen.scrollAway();
    await expect.poll(screen.mounted).toEqual(["a"]);
  });

  it("keeps the pip app pinned while another app is full screen", async () => {
    await using screen = await renderApps();
    await screen.click("pip a");
    await screen.click("fullscreen b");
    await screen.scrollAway();
    await expect.poll(screen.mounted).toEqual(["a", "b"]);
  });

  it("ignores a late inline report from an app that lost pip", async () => {
    await using screen = await renderApps();
    await screen.click("pip a");
    await screen.click("pip b");
    await screen.click("inline a");
    await screen.scrollAway();
    await expect.poll(screen.mounted).toEqual(["b"]);
  });

  it("unpins the app when it returns inline", async () => {
    await using screen = await renderApps();
    await screen.click("pip a");
    await screen.click("inline a");
    await screen.scrollAway();
    await expect.poll(screen.mounted).toEqual([]);
  });
});
