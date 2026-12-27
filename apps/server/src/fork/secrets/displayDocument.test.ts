import * as NodeVM from "node:vm";
import { expect, it, vi } from "vite-plus/test";
import { displayDocument } from "./displayDocument.ts";

const dummy = { value: "004207", remainingMs: 100, label: "<b>Test</b>", reason: "Dummy only" };

it("renders literal dummy text and clears at expiry measured from request start", () => {
  const app = openDocument();
  app.reply(1, {});
  expect(app.messages.map(({ method }) => method)).toContain("ui/notifications/initialized");
  expect(app.messages.at(-1)).toMatchObject({
    method: "tools/call",
    params: { name: "read_display", arguments: {} },
  });
  app.clock.now = 30;
  app.reply(2, { _meta: dummy });
  expect(app.value).toEqual({ textContent: "004207", hidden: false });
  expect(app.label.textContent).toBe("<b>Test</b>");
  expect(app.reason.textContent).toBe("Dummy only");
  expect(app.messages.at(-1)?.method).toBe("ui/notifications/size-changed");
  expect(app.timer).toHaveBeenCalledWith(expect.any(Function), 70);
  app.timer.mock.calls[0]?.[0]();
  expect(app.value).toEqual({ textContent: "", hidden: true });
  expect(displayDocument).toContain("connect-src 'none'");
});

it("ignores stale replies after hiding, refetches on visibility, and clears on pagehide", () => {
  const app = openDocument();
  app.reply(1, {});
  app.document.hidden = true;
  app.events.get("visibilitychange")?.();
  app.reply(2, { _meta: dummy });
  expect(app.value.textContent).toBe("");
  app.document.hidden = false;
  app.events.get("visibilitychange")?.();
  expect(app.messages.at(-1)).toMatchObject({ method: "tools/call", id: 3 });
  app.reply(2, { _meta: dummy });
  expect(app.value.textContent).toBe("");
  app.reply(3, { _meta: dummy });
  expect(app.value.textContent).toBe(dummy.value);
  app.events.get("pagehide")?.();
  expect(app.value).toEqual({ textContent: "", hidden: true });
});

it.each([
  { content: [] },
  { _meta: { ...dummy, remainingMs: 0 } },
  { _meta: { ...dummy, value: 4207 } },
  { isError: true, _meta: dummy },
])("fails closed on invalid or unavailable results", (result) => {
  const app = openDocument();
  app.reply(1, {});
  app.reply(2, result);
  expect(app.value).toEqual({ textContent: "", hidden: true });
  expect(app.timer).not.toHaveBeenCalled();
});

function openDocument() {
  const value = { textContent: "", hidden: true };
  const label = { textContent: "" };
  const reason = { textContent: "" };
  const elements = new Map([
    ["value", value],
    ["label", label],
    ["reason", reason],
  ]);
  const messages: { method: string; id?: number }[] = [];
  const events = new Map<string, () => void>();
  const parent = { postMessage: (message: (typeof messages)[number]) => messages.push(message) };
  const document = {
    hidden: false,
    addEventListener: events.set.bind(events),
    getElementById: elements.get.bind(elements),
    querySelector: () => ({ getBoundingClientRect: () => ({ height: 120 }) }),
  };
  let receive: ((event: unknown) => void) | undefined;
  const clock = { now: 0 };
  const timer = vi.fn((_callback: () => void, _delay: number) => 1);
  NodeVM.runInNewContext(displayDocument.split("<script>")[1]?.split("</script>")[0] ?? "", {
    window: {
      parent,
      addEventListener: (name: string, callback: () => void) => {
        if (name === "message") receive = callback;
        else events.set(name, callback);
      },
    },
    document,
    performance: { now: () => clock.now },
    setTimeout: timer,
    clearTimeout: vi.fn(),
  });
  return {
    messages,
    events,
    document,
    clock,
    timer,
    value,
    label,
    reason,
    reply: (id: number, result: unknown) =>
      receive?.({ source: parent, data: { jsonrpc: "2.0", id, result } }),
  };
}
