import { T } from "gt-react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRef, useState, useSyncExternalStore } from "react";
import RFB from "@novnc/novnc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { readComputerUrl } from "../../state/computer";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { isWindowInView, subscribeWindowInView } from "../../lib/documentActivity";

export function ComputerPanel(props: { environmentId: EnvironmentId }) {
  const view = useOwnerWindow();
  const visible = useSyncExternalStore(
    (listener) => subscribeWindowInView(listener, view),
    () => isWindowInView(view),
  );
  return visible ? <ComputerSession {...props} /> : null;
}

function ComputerSession({ environmentId }: { environmentId: EnvironmentId }) {
  const client = useRef<RFB | null>(null);
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<"connecting" | "viewing" | "controlling" | "error">(
    "connecting",
  );
  const mount = useStableCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const abort = new AbortController();
    function failed() {
      if (!abort.signal.aborted) setState("error");
    }
    void readComputerUrl(environmentId, abort.signal)
      .then((url) => {
        if (abort.signal.aborted) return;
        const session = new RFB(element, url, { shared: true });
        client.current = session;
        session.viewOnly = true;
        session.scaleViewport = true;
        session.resizeSession = false;
        session.addEventListener("connect", () => {
          if (!abort.signal.aborted) setState("viewing");
        });
        session.addEventListener("disconnect", failed);
        session.addEventListener("credentialsrequired", () => {
          session.disconnect();
          failed();
        });
      })
      .catch(failed);
    return () => {
      abort.abort();
      client.current?.disconnect();
      client.current = null;
    };
  });
  return (
    <section className="flex h-full flex-col">
      <header className="flex items-center justify-between p-2">
        <span>
          <T>Shared environment desktop</T>
        </span>
        {state === "connecting" && (
          <span role="status">
            <T>Connecting…</T>
          </span>
        )}
        {state === "error" && (
          <button
            type="button"
            onClick={() => {
              setState("connecting");
              retry(attempt + 1);
            }}
          >
            <T>Connection failed. Retry</T>
          </button>
        )}
        {(state === "viewing" || state === "controlling") && (
          <button
            type="button"
            onClick={() => {
              if (!client.current) return;
              client.current.viewOnly = state === "controlling";
              setState(state === "controlling" ? "viewing" : "controlling");
            }}
          >
            {state === "controlling" ? <T>Release control</T> : <T>Take control</T>}
          </button>
        )}
      </header>
      <div className="min-h-0 flex-1" key={attempt} ref={mount} />
    </section>
  );
}
