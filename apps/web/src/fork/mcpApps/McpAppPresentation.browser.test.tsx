import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { injectMcpAppDocumentBootstrap } from "@t3tools/shared/mcpApp";
import { StrictMode, type CSSProperties } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { McpAppFrame } from "~/components/chat/McpAppFrame";
import { confirmDialogsFor, requestConfirmDialog } from "~/confirmDialog";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { render } from "../../../test/render";
import { McpAppPanelThread } from "./mcpAppPanel";
import { McpAppPanel } from "./McpAppPresentation";

const proof = "pip-document-proof";
const html = injectMcpAppDocumentBootstrap(
  `<script>
const send = (method, params, id) => parent.postMessage({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) }, "*");
addEventListener("message", ({ data }) => {
  if (data?.id === "init") {
    send("ui/notifications/initialized", {});
    send("ui/notifications/size-changed", { height: 321 });
  }
  if (data?.method === "ui/resource-teardown") {
    parent.postMessage({ jsonrpc: "2.0", id: data.id, result: {} }, "*");
  }
  if (data?.drive) send(data.drive, data.params, data.requestId);
  else parent.postMessage({ appMessage: data }, "*");
});
send("ui/initialize", { appCapabilities: { availableDisplayModes: ["inline", "fullscreen", "pip"] } }, "init");
</script>`,
  proof,
);

const loading = vi.hoisted(() => vi.fn(() => false));
vi.mock("~/state/queries", () => {
  const data = { item: { type: "dynamic_tool", input: { id: 19, compareId: 5 } } };
  return {
    useTurnItemDetail: ({ itemId }: { itemId: string }) => ({
      data: itemId === "Cached" ? data : null,
    }),
  };
});

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () =>
    loading()
      ? { _tag: "Loading" }
      : {
          _tag: "Success",
          url: `data:text/html,${encodeURIComponent(html)}`,
          mcpAppDocumentProof: proof,
          expiresAt: 60 * 60_000,
        },
}));

function appFrame(
  server = "Demo",
  options?: {
    readonly onPipChange?: (active: boolean) => void;
    readonly onFullscreenChange?: (active: boolean) => void;
    readonly awaitingUser?: boolean;
  },
) {
  return (
    <McpAppFrame
      environmentId={EnvironmentId.make("environment")}
      threadId={ThreadId.make("thread")}
      conversationThreadId={ThreadId.make("thread")}
      itemId={TurnItemId.make(server)}
      revision="1"
      app={{
        attachmentId: "attachment",
        server,
        tool: "show",
        resourceUri: "ui://demo/app",
      }}
      onSendMessage={undefined}
      {...options}
    />
  );
}

function observeApp() {
  const abort = new AbortController();
  const messages: Array<{
    readonly source: MessageEventSource | null;
    readonly data: {
      readonly id?: string;
      readonly method?: string;
      readonly params?: Record<string, unknown>;
      readonly result?: {
        readonly mode?: string;
        readonly hostContext?: unknown;
        readonly isError?: boolean;
      };
    };
  }> = [];
  window.addEventListener(
    "message",
    (event) => {
      if (event.data?.appMessage)
        messages.push({ source: event.source, data: event.data.appMessage });
    },
    { signal: abort.signal },
  );
  return {
    messagesFor: (frame: HTMLIFrameElement) =>
      messages.filter(({ source }) => source === frame.contentWindow).map(({ data }) => data),
    [Symbol.dispose]: () => abort.abort(),
  };
}

it("delivers cached tool input when the iframe mounts after returning to the thread", async () => {
  using app = observeApp();
  const ui = () => <StrictMode>{appFrame("Cached")}</StrictMode>;
  loading.mockReturnValue(true);
  await using screen = await render(ui());
  loading.mockReset();
  expect(screen.getByTitle("Cached app").query()).toBeNull();
  await screen.rerender(ui());
  const frame = screen.getByTitle("Cached app").element() as HTMLIFrameElement;
  await expect.element(frame).toHaveStyle({ height: "321px" });
  await vi.waitFor(() =>
    expect(
      app
        .messagesFor(frame)
        .filter(({ method }) => method === "ui/notifications/tool-input")
        .map(({ params }) => params?.arguments),
    ).toEqual([{ id: 19, compareId: 5 }]),
  );
});

it("admits app-requested PiP only from focused app activation", async () => {
  using app = observeApp();
  const ui = (awaitingUser = false) => (
    <>
      {appFrame("Demo", { awaitingUser })}
      <div role="group" aria-label="Other app">
        {appFrame("Other")}
      </div>
    </>
  );
  await using screen = await render(ui());
  const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
  const otherApp = screen.getByRole("group", { name: "Other app" });
  await expect.element(frame).toHaveStyle({ height: "321px" });
  await vi.waitFor(() =>
    expect(
      app.messagesFor(frame).find(({ id }) => id === "init")?.result?.hostContext,
    ).toMatchObject({ availableDisplayModes: ["inline", "fullscreen", "pip"] }),
  );
  const request = (requestId: string) =>
    frame.contentWindow!.postMessage(
      { drive: "ui/request-display-mode", params: { mode: "pip" }, requestId },
      "*",
    );
  const response = (id: string) =>
    app.messagesFor(frame).find((message) => message.id === id)?.result;
  frame.focus();
  using clock = vi.spyOn(performance, "now").mockReturnValue(1_000_000_000);
  const original = Object.getOwnPropertyDescriptor(navigator, "userActivation");
  const activation = { isActive: false, hasBeenActive: false };
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
  try {
    request("no-activation");
    await vi.waitFor(() => expect(response("no-activation")).toEqual({ mode: "inline" }));
    activation.isActive = true;
    frame.blur();
    request("no-focus");
    await vi.waitFor(() => expect(response("no-focus")).toEqual({ mode: "inline" }));
    await screen.rerender(ui(true));
    frame.focus();
    request("awaiting-user");
    await vi.waitFor(() => expect(response("awaiting-user")).toEqual({ mode: "inline" }));
    await screen.rerender(ui());
    const dialogs = confirmDialogsFor(window);
    const unsubscribe = dialogs.subscribe(vi.fn());
    try {
      const confirmation = requestConfirmDialog("Test confirmation");
      request("confirmation-open");
      await vi.waitFor(() => expect(response("confirmation-open")).toEqual({ mode: "inline" }));
      dialogs.respond(dialogs.read(), false);
      dialogs.completeClose(dialogs.read());
      await confirmation;
    } finally {
      unsubscribe();
    }
    const expandOther = otherApp.getByRole("button", { name: "Full screen", exact: true });
    const exitOther = otherApp.getByRole("button", { name: "Exit full screen", exact: true });
    (expandOther.element() as HTMLButtonElement).click();
    await expect.element(exitOther).toBeVisible();
    frame.focus();
    request("other-fullscreen");
    await vi.waitFor(() => expect(response("other-fullscreen")).toEqual({ mode: "inline" }));
    (exitOther.element() as HTMLButtonElement).click();
    await expect.element(expandOther).toBeVisible();
    frame.focus();
    request("activated");
    await vi.waitFor(() => expect(response("activated")).toEqual({ mode: "pip" }));
    await expect.element(screen.getByRole("button", { name: "Back to chat" })).toBeVisible();
    frame.contentWindow!.postMessage(
      { drive: "ui/request-display-mode", params: { mode: "inline" }, requestId: "inline" },
      "*",
    );
    await vi.waitFor(() => expect(response("inline")).toEqual({ mode: "inline" }));
    clock.mockRestore();
    window.dispatchEvent(new KeyboardEvent("keydown"));
    frame.focus();
    request("page-input");
    await vi.waitFor(() => expect(response("page-input")).toEqual({ mode: "inline" }));
  } finally {
    if (original === undefined) Reflect.deleteProperty(navigator, "userActivation");
    else Object.defineProperty(navigator, "userActivation", original);
  }
});

const panelThread = scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("panel"));

function TestWorkspace({
  width,
  thread = panelThread,
}: {
  width: number;
  thread?: typeof panelThread | null;
}) {
  const surface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, thread),
  );
  const open = useRightPanelStore((state) => state.open);
  const closeSurface = useRightPanelStore((state) => state.closeSurface);
  return (
    <div className="fixed inset-0 flex">
      <div className="flex min-w-0 flex-1 flex-col">
        <McpAppPanelThread value={thread}>{appFrame("Music")}</McpAppPanelThread>
        <textarea aria-label="Composer" />
        <button type="button" onClick={() => thread && open(thread, "files")}>
          Files
        </button>
      </div>
      <aside className="flex flex-col" style={{ width }}>
        {surface?.kind === "mcp-app" && (
          <>
            <button type="button" onClick={() => thread && closeSurface(thread, surface.id)}>
              Close {surface.title}
            </button>
            <McpAppPanel id={surface.id} />
          </>
        )}
        {surface?.kind === "files" && <span>File tree</span>}
      </aside>
    </div>
  );
}

it("moves the live frame into the full side tab, keeps the composer usable, and returns it intact", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1240, 760);
  using app = observeApp();
  await using screen = await render(<TestWorkspace width={570} />);
  const frame = screen.getByTitle("Music app").element() as HTMLIFrameElement;
  const inline = frame.parentElement!.parentElement!;
  const panel = screen.getByRole("complementary").element();
  await expect.element(frame).toHaveStyle({ height: "321px" });
  const original = frame.contentWindow;
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await button("Files").click();
  frame.focus();
  using clock = vi.spyOn(performance, "now").mockReturnValue(1_000_000_000);
  frame.contentWindow!.postMessage(
    { drive: "ui/request-display-mode", params: { mode: "pip" }, requestId: "pin" },
    "*",
  );
  await vi.waitFor(() =>
    expect(app.messagesFor(frame).find(({ id }) => id === "pin")?.result).toEqual({ mode: "pip" }),
  );
  clock.mockRestore();
  const checkPanel = async (width: number) => {
    await vi.waitFor(() => {
      expect(panel.contains(frame)).toBe(true);
      expect(frame.contentWindow).toBe(original);
      expect(frame.getBoundingClientRect().width).toBe(width);
      expect(frame.getBoundingClientRect().height).toBeGreaterThan(640);
      expect(frame.parentElement!.matches(":popover-open")).toBe(false);
    });
  };
  await checkPanel(570);
  expect(inline.getBoundingClientRect().height).toBeLessThanOrEqual(44);
  const composer = screen.getByRole("textbox", { name: "Composer" });
  await composer.click();
  await userEvent.keyboard("Change the intro");
  await expect.element(composer).toHaveValue("Change the intro");
  await screen.rerender(<TestWorkspace width={420} />);
  await checkPanel(420);
  const dialogs = confirmDialogsFor(window);
  const unsubscribe = dialogs.subscribe(vi.fn());
  try {
    frame.contentWindow!.postMessage(
      {
        drive: "ui/download-file",
        params: { contents: [{ type: "resource_link", uri: "ui://demo/file", name: "file" }] },
        requestId: "approve",
      },
      "*",
    );
    await vi.waitFor(() => expect(dialogs.read().status).toBe("confirming"));
    expect(panel.contains(frame)).toBe(true);
  } finally {
    dialogs.respond(dialogs.read(), false);
    dialogs.completeClose(dialogs.read());
    unsubscribe();
  }
  await button("Files").click();
  await expect.element(screen.getByText("File tree")).toBeVisible();
  expect(panel.contains(frame)).toBe(false);
  expect(frame.contentWindow).toBe(original);
  await expect.element(frame).not.toBeVisible();
  await button("Show in side panel").click();
  await checkPanel(420);
  await button("Close Music").click();
  await vi.waitFor(() =>
    expect(app.messagesFor(frame).some(({ params }) => params?.displayMode === "inline")).toBe(
      true,
    ),
  );
  expect(
    app.messagesFor(frame).map(({ params }) => params?.containerDimensions),
  ).not.toContainEqual({
    width: window.innerWidth,
    height: window.innerHeight,
  });
  await expect.element(screen.getByText("File tree")).toBeVisible();
  await expect.element(frame).toHaveStyle({ height: "321px" });
  expect(inline.contains(frame)).toBe(true);
  expect(frame.contentWindow).toBe(original);
  await button("Pin to side panel").click();
  await checkPanel(420);
  await button("Back to chat").click();
  await expect.element(screen.getByText("File tree")).toBeVisible();
  expect(inline.contains(frame)).toBe(true);
  expect(frame.contentWindow).toBe(original);
  expect(app.messagesFor(frame).filter(({ id }) => id === "init")).toHaveLength(1);
});

it("leaves the next thread's panel untouched when a pinned row survives navigation", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1240, 760);
  const other = scopeThreadRef(EnvironmentId.make("test"), ThreadId.make("other"));
  const store = useRightPanelStore.getState();
  store.open(other, "files");
  store.setMaximized(other, true);
  store.close(other);
  const state = () => selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, other);
  const before = state();
  const revision = store.getUserActionRevision(other);
  await using screen = await render(<TestWorkspace width={420} />);
  await screen.getByRole("button", { name: "Pin to side panel" }).click();
  await expect.element(screen.getByRole("button", { name: "Back to chat" })).toBeVisible();
  await screen.rerender(<TestWorkspace width={420} thread={other} />);
  expect(state()).toEqual(before);
  expect(store.getUserActionRevision(other)).toBe(revision);
  await expect.element(screen.getByRole("button", { name: "Pin to side panel" })).toBeVisible();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelThread)?.kind,
  ).not.toBe("mcp-app");
});

it("preserves the frame through narrow layout changes and clears the app tab on unmount", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1240, 760);
  await using screen = await render(<TestWorkspace width={420} />);
  const frame = screen.getByTitle("Music app").element() as HTMLIFrameElement;
  const original = frame.contentWindow;
  const current = () =>
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelThread);
  await screen.getByRole("button", { name: "Pin to side panel" }).click();
  await vi.waitFor(() => expect(current()?.kind).toBe("mcp-app"));
  await screen.rerender(<TestWorkspace width={420} thread={null} />);
  expect(current()?.kind).not.toBe("mcp-app");
  expect(frame.parentElement!.matches(":popover-open")).toBe(true);
  expect(frame.contentWindow).toBe(original);
  await screen.rerender(<TestWorkspace width={420} />);
  await vi.waitFor(() => expect(current()?.kind).toBe("mcp-app"));
  expect(frame.contentWindow).toBe(original);
  await screen.rerender(<div />);
  expect(current()?.kind).not.toBe("mcp-app");
});

it("keeps the app beside the conversation and the composer usable as the chat column resizes", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  await page.viewport(1280, 800);
  const submit = vi.fn();
  const view = (width: number, composerHeight = 90) => (
    <div data-chat-column className="fixed top-0 left-0 flex h-dvh flex-col" style={{ width }}>
      <div className="h-10 shrink-0" />
      <div
        className="relative flex min-h-0 min-w-0 flex-1"
        data-mcp-dock-host
        style={{ "--composer-reserved-height": `${composerHeight}px` } as CSSProperties}
      >
        <div data-chat-canvas className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-auto">{appFrame()}</div>
          <div
            data-chat-composer-overlay="true"
            className="absolute inset-x-0 bottom-0 flex flex-col"
            style={{ height: composerHeight }}
          >
            <textarea aria-label="Prompt" className="flex-1" />
            <button type="button" className="self-end" onClick={submit}>
              Submit
            </button>
          </div>
        </div>
      </div>
      <div className="h-16 shrink-0" />
    </div>
  );
  await using screen = await render(view(1000));
  const frame = screen.getByTitle("Demo app").element();
  const canvas = frame.closest("[data-chat-canvas]")!;
  const space = canvas.parentElement!;
  const box = frame.parentElement!;
  const input = screen.getByRole("textbox", { name: "Prompt" });
  const send = screen.getByRole("button", { name: "Submit" });
  await screen.getByRole("button", { name: "Pop out" }).click();
  await vi.waitFor(() => {
    expect(box.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      canvas.getBoundingClientRect().right,
    );
  });
  const pinned = box.getBoundingClientRect();
  expect(pinned.right).toBeLessThanOrEqual(space.getBoundingClientRect().right);
  expect(pinned.top).toBeGreaterThanOrEqual(space.getBoundingClientRect().top);
  expect(pinned.bottom).toBeLessThanOrEqual(space.getBoundingClientRect().bottom);
  expect(pinned.width).toBeGreaterThan(300);
  await screen.rerender(view(400));
  await vi.waitFor(() => {
    expect(box.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      canvas.getBoundingClientRect().top,
    );
  });
  expect(box.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    space.getBoundingClientRect().left,
  );
  expect(box.getBoundingClientRect().width).toBeGreaterThan(300);
  await page.viewport(800, 500);
  await screen.rerender(view(780, 305));
  await vi.waitFor(() => {
    expect(box.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      input.element().getBoundingClientRect().top,
    );
  });
  expect(box.getBoundingClientRect().height).toBeGreaterThan(50);
  await input.click();
  await userEvent.keyboard("another prompt");
  await send.click();
  expect(submit).toHaveBeenCalledOnce();
  await expect.element(input).toHaveValue("another prompt");
  expect(box.matches(":popover-open")).toBe(true);
  expect(screen.getByTitle("Demo app").element()).toBe(frame);
  await screen.getByRole("button", { name: "Back to chat" }).click();
  await vi.waitFor(() => expect(canvas.clientHeight).toBe(space.clientHeight));
  expect(canvas.clientWidth).toBe(space.clientWidth);
});

it("preserves the iframe and delivers each host mode change while PiP stays open outside the app", async () => {
  using app = observeApp();
  const onPipChange = vi.fn<(active: boolean) => void>();
  const onFullscreenChange = vi.fn<(active: boolean) => void>();
  const ui = (awaitingUser = false) => (
    <>
      <input aria-label="Chat input" className="relative z-10" />
      <div role="region" aria-label="Conversation" className="h-96 overflow-auto">
        {appFrame("Demo", { awaitingUser, onPipChange, onFullscreenChange })}
        <div className="h-screen" />
      </div>
    </>
  );
  await using screen = await render(ui());
  const frameLocator = screen.getByTitle("Demo app");
  const frame = frameLocator.element() as HTMLIFrameElement;
  const box = frame.parentElement!;
  const chat = screen.getByRole("textbox", { name: "Chat input" });
  await expect.element(frame).toHaveStyle({ height: "321px" });
  const contextChanges = () =>
    app
      .messagesFor(frame)
      .flatMap(({ method, params }) =>
        method === "ui/notifications/host-context-changed" && params ? [params] : [],
      );
  const modes = () =>
    contextChanges().flatMap(({ displayMode }) => (displayMode ? [displayMode] : []));
  const transition = async (button: string, expected: string) => {
    await screen.getByRole("button", { name: button, exact: true }).click();
    await vi.waitFor(() => expect(modes().at(-1)).toEqual(expected));
    expect(frameLocator.element()).toBe(frame);
    expect(box.matches(":popover-open")).toBe(expected !== "inline");
  };

  expect(frame.getBoundingClientRect().top).toBe(box.getBoundingClientRect().top);
  (chat.element() as HTMLInputElement).focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Pop out" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(modes().at(-1)).toBe("pip"));
  expect(frameLocator.element()).toBe(frame);
  expect(box.popover).toBe("manual");
  expect(
    contextChanges().find(({ displayMode }) => displayMode === "pip")?.containerDimensions,
  ).toEqual({ width: frame.clientWidth, height: frame.clientHeight });
  const conversation = screen.getByRole("region", { name: "Conversation" }).element();
  const pipPosition = box.getBoundingClientRect().toJSON();
  conversation.scrollTop = 350;
  expect(conversation.scrollTop).toBe(350);
  expect(box.getBoundingClientRect().toJSON()).toEqual(pipPosition);
  frame.focus();
  expect(document.activeElement).toBe(frame);
  await chat.click();
  await userEvent.keyboard("hello{Escape}");
  await expect.element(chat).toHaveValue("hello");
  await screen.rerender(ui(true));
  expect(box.matches(":popover-open")).toBe(true);
  expect(onPipChange.mock.calls).toEqual([[true]]);
  expect(onFullscreenChange).not.toHaveBeenCalled();
  conversation.scrollTop = 0;
  await screen.rerender(ui());

  await transition("Full screen", "fullscreen");
  expect(box.popover).toBe("auto");
  expect(
    contextChanges().find(({ displayMode }) => displayMode === "fullscreen")?.containerDimensions,
  ).toEqual({ width: frame.clientWidth, height: frame.clientHeight });
  box.dispatchEvent(new ToggleEvent("toggle", { oldState: "open", newState: "closed" }));
  await transition("Pop out", "pip");
  await transition("Back to chat", "inline");
  expect(modes()).toEqual(["pip", "fullscreen", "pip", "inline"]);
  expect(app.messagesFor(frame).filter(({ id }) => id === "init")).toHaveLength(1);
  expect(frame.clientHeight).toBe(321);
  expect(onPipChange.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(onFullscreenChange.mock.calls).toEqual([[true], [false]]);

  await transition("Full screen", "fullscreen");
  await userEvent.keyboard("{Escape}");
  await expect
    .element(screen.getByRole("button", { name: "Full screen", exact: true }))
    .toBeVisible();
  await vi.waitFor(() => expect(modes().at(-1)).toBe("inline"));
  await transition("Full screen", "fullscreen");
  frame.focus();
  (chat.element() as HTMLInputElement).focus();
  await expect
    .element(screen.getByRole("button", { name: "Full screen", exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Full screen", exact: true }).click();
  await screen.getByRole("button", { name: "Exit full screen", exact: true }).click();
  await expect
    .element(screen.getByRole("button", { name: "Full screen", exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Full screen", exact: true }).click();
  await screen.rerender(ui(true));
  await expect
    .element(screen.getByRole("button", { name: "Full screen", exact: true }))
    .toBeDisabled();
  expect(box.matches(":popover-open")).toBe(false);
});

it("evicts the old PiP without losing the new claim and clears the pin on unmount", async () => {
  const firstPin = vi.fn<(active: boolean) => void>();
  const secondPin = vi.fn<(active: boolean) => void>();
  const thirdPin = vi.fn<(active: boolean) => void>();
  const ui = (showSecond: boolean) => (
    <div className="grid w-1/2 grid-cols-2 gap-2">
      <div role="group" aria-label="First">
        {appFrame("First", { onPipChange: firstPin })}
      </div>
      {showSecond && (
        <div role="group" aria-label="Second">
          {appFrame("Second", { onPipChange: secondPin })}
        </div>
      )}
      <div role="group" aria-label="Third">
        {appFrame("Third", { onPipChange: thirdPin })}
      </div>
    </div>
  );
  await using screen = await render(ui(true));
  const first = screen.getByRole("group", { name: "First" });
  const second = screen.getByRole("group", { name: "Second" });
  const third = screen.getByRole("group", { name: "Third" });
  const box = screen.getByTitle("Second app").element().parentElement!;

  await first.getByRole("button", { name: "Pop out" }).click();
  await second.getByRole("button", { name: "Pop out" }).click();
  await expect
    .element(first.getByRole("button", { name: "Full screen", exact: true }))
    .toBeVisible();
  expect(first.getByRole("button", { name: "Back to chat" }).query()).toBeNull();
  expect(firstPin.mock.calls).toEqual([[true], [false]]);
  await third.getByRole("button", { name: "Pop out" }).click();
  await vi.waitFor(() => expect(secondPin.mock.calls).toEqual([[true], [false]]));
  await second.getByRole("button", { name: "Pop out" }).click();
  await vi.waitFor(() => expect(thirdPin.mock.calls).toEqual([[true], [false]]));
  expect(box.matches(":popover-open")).toBe(true);
  await screen.rerender(ui(false));
  expect(box.matches(":popover-open")).toBe(false);
  expect(secondPin.mock.calls).toEqual([[true], [false], [true], [false]]);
  await first.getByRole("button", { name: "Pop out" }).click();
  await expect.element(first.getByRole("button", { name: "Back to chat" })).toBeVisible();
});

it("keeps inline sizing and returns inline before approvals or teardown", async () => {
  using app = observeApp();
  await using screen = await render(appFrame());
  const frame = screen.getByTitle("Demo app").element() as HTMLIFrameElement;
  await expect.element(frame).toHaveStyle({ height: "321px" });
  const send = (drive: string, params = {}, requestId?: string) =>
    frame.contentWindow!.postMessage({ drive, params, requestId }, "*");
  await screen.getByRole("button", { name: "Pop out" }).click();
  send("ui/notifications/size-changed", { height: 777 });
  const dialogs = confirmDialogsFor(window);
  const unsubscribe = dialogs.subscribe(vi.fn());
  try {
    send(
      "ui/download-file",
      { contents: [{ type: "resource_link", uri: "ui://demo/file", name: "file" }] },
      "download",
    );
    await vi.waitFor(() => expect(dialogs.read().status).toBe("confirming"));
    expect(frame.parentElement?.matches(":popover-open")).toBe(false);
    await expect.element(frame).toHaveStyle({ height: "321px" });
    dialogs.respond(dialogs.read(), false);
    dialogs.completeClose(dialogs.read());
    await vi.waitFor(() =>
      expect(app.messagesFor(frame).find(({ id }) => id === "download")?.result).toEqual({
        isError: true,
      }),
    );
  } finally {
    unsubscribe();
  }
  await screen.getByRole("button", { name: "Pop out" }).click();
  send("ui/notifications/request-teardown");
  await expect.element(screen.getByRole("button", { name: "Pop out" })).toBeVisible();
  expect(screen.getByTitle("Demo app").element()).toBe(frame);
  send("ui/notifications/request-teardown");
  await expect.element(screen.getByRole("button", { name: "Show app" })).toBeVisible();
  expect(screen.getByTitle("Demo app").query()).toBeNull();
});
