import { injectMcpAppCsp, MCP_APP_PROTOCOL_VERSION } from "@t3tools/shared/mcpApp";

export const displayDocument = injectMcpAppCsp(
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Secure display</title>
<style>
:root { color-scheme: light dark; font: 16px system-ui, sans-serif; }
body { margin: 0; }
main { padding: 16px; text-align: center; overflow-wrap: anywhere; }
h1, p { margin: 0 0 8px; }
h1 { font-size: 1.25rem; }
#value { font: bold 2.75rem ui-monospace, monospace; }
</style>
</head>
<body>
<main aria-live="polite" aria-atomic="true">
<h1 id="label">Secure display</h1>
<p id="value" hidden></p>
<p id="reason">Loading…</p>
</main>
<script>
(() => {
  "use strict";
  const host = window.parent;
  const label = document.getElementById("label");
  const value = document.getElementById("value");
  const reason = document.getElementById("reason");
  const main = document.querySelector("main");
  let next = 1, ready = false, pending = 0, started = 0, expiry, suspended = false;
  const send = (method, params, id) => host.postMessage({jsonrpc: "2.0", method, params, ...(id === undefined ? {} : {id})}, "*");
  const size = () => send("ui/notifications/size-changed", {height: Math.ceil(main.getBoundingClientRect().height)});
  const clear = () => {
    pending = 0;
    clearTimeout(expiry);
    value.hidden = true;
    value.textContent = "";
    label.textContent = "Secure display";
    reason.textContent = "Display unavailable";
    size();
  };
  const read = () => {
    if (!ready || suspended || document.hidden) return;
    clear();
    reason.textContent = "Loading…";
    pending = ++next;
    started = performance.now();
    send("tools/call", {name: "read_display", arguments: {}}, pending);
  };
  window.addEventListener("message", (event) => {
    const message = event.data;
    if (event.source !== host || message?.jsonrpc !== "2.0") return;
    if (message.id === 1 && !ready) {
      if (message.error || !message.result) { clear(); return; }
      ready = true;
      send("ui/notifications/initialized", {});
      read();
      return;
    }
    if (!pending || message.id !== pending || suspended || document.hidden) return;
    pending = 0;
    const meta = message.result?._meta;
    if (message.error || message.result?.isError || typeof meta?.value !== "string" ||
        !meta.value || typeof meta.label !== "string" || typeof meta.reason !== "string" ||
        !Number.isFinite(meta.remainingMs)) { clear(); return; }
    const remaining = Math.floor(meta.remainingMs - (performance.now() - started));
    if (remaining <= 0) { clear(); return; }
    expiry = setTimeout(clear, Math.min(remaining, 2147483647));
    label.textContent = meta.label;
    reason.textContent = meta.reason;
    value.textContent = meta.value;
    value.hidden = false;
    size();
  });
  document.addEventListener("visibilitychange", () => document.hidden ? clear() : read());
  window.addEventListener("pagehide", () => { suspended = true; clear(); });
  window.addEventListener("pageshow", () => { if (suspended) { suspended = false; read(); } });
  window.addEventListener("resize", size);
  send("ui/initialize", {protocolVersion: "${MCP_APP_PROTOCOL_VERSION}", appInfo: {name: "Secure display", version: "1"}, appCapabilities: {}}, 1);
  size();
})();
</script>
</body>
</html>`,
  undefined,
);
