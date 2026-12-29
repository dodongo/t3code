import { useEffect, useRef, useState } from "react";
import type RFB from "@novnc/novnc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { readComputerUrl } from "../../state/computer";

export function ComputerPanel({ environmentId }: { environmentId: EnvironmentId }) {
  const target = useRef<HTMLDivElement>(null);
  const client = useRef<RFB | null>(null);
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<"connecting" | "viewing" | "controlling" | "error">("connecting");
  useEffect(() => {
    const abort = new AbortController();
    const element = target.current;
    function failed() {
      if (!abort.signal.aborted) setState("error");
    }
    if (element) void Promise.all([import("@novnc/novnc"), readComputerUrl(environmentId, abort.signal)]).then(([{ default: Remote }, url]) => {
      if (abort.signal.aborted) return;
      const session = new Remote(element, url, { shared: true });
      client.current = session;
      session.viewOnly = true;
      session.scaleViewport = true;
      session.resizeSession = false;
      session.addEventListener("connect", () => {
        if (!abort.signal.aborted) setState("viewing");
      });
      session.addEventListener("disconnect", failed);
      session.addEventListener("credentialsrequired", () => { session.disconnect(); failed(); });
    }).catch(failed);
    return () => {
      abort.abort();
      client.current?.disconnect();
      client.current = null;
    };
  }, [attempt, environmentId]);
  return <section className="flex h-full flex-col">
    <header className="flex items-center justify-between p-2">
      <span>Shared environment desktop</span>
      {state === "connecting" && <span role="status">Connecting…</span>}
      {state === "error" && <button type="button" onClick={() => { setState("connecting"); retry(attempt + 1); }}>Connection failed. Retry</button>}
      {(state === "viewing" || state === "controlling") && <button type="button" onClick={() => {
        if (!client.current) return;
        client.current.viewOnly = state === "controlling";
        setState(state === "controlling" ? "viewing" : "controlling");
      }}>{state === "controlling" ? "Release control" : "Take control"}</button>}
    </header>
    <div className="min-h-0 flex-1" ref={target} />
  </section>;
}
