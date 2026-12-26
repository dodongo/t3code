import { RegistryContext } from "@effect/atom-react";
import type { SecretRequestItem } from "@t3tools/client-runtime/secret-request";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Redacted from "effect/Redacted";
import { T } from "gt-react";
import { LockIcon, TimerIcon } from "lucide-react";
import { useContext, useState } from "react";
import { Button } from "../components/ui/button";
import { useStableCallback } from "../hooks/useStableCallback";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

const privateCommand = { reportFailure: false, reportDefect: false };

export function SecretDisplayCard({
  environmentId,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const registry = useContext(RegistryContext);
  const { threadId, id: turnItemId } = item;
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, privateCommand);
  const [display, setDisplay] = useState<
    | "loading"
    | "failed"
    | "closed"
    | {
        readonly value: Redacted.Redacted<string>;
        readonly seconds: number;
      }
  >("loading");
  const [attempt, setAttempt] = useState(0);
  const [dismissal, setDismissal] = useState<"ready" | "sending" | "failed">("ready");
  const mount = useStableCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();
    void runAtomCommand(
      registry,
      serverEnvironment.readSecretDisplay,
      { environmentId, input: { threadId, turnItemId } },
      { ...privateCommand, signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag !== "Success") return setDisplay("failed");
      if (result.value === null) return setDisplay("closed");
      const { value, remainingMs } = result.value;
      const tick = () => {
        const left = start + remainingMs - Date.now();
        if (left <= 0) return setDisplay("closed");
        setDisplay({ value, seconds: Math.ceil(left / 1000) });
        timeout = setTimeout(tick, left % 1000 || 1000);
      };
      tick();
    });
    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  });

  if (display === "closed" || dismissal === "sending") return null;
  return (
    <div
      key={attempt}
      ref={mount}
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3"
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <LockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">
          {item.label}
        </span>
        {typeof display !== "string" ? (
          <span
            role="timer"
            className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground"
          >
            <TimerIcon aria-hidden className="size-3.5" />
            {Math.floor(display.seconds / 60)}:{String(display.seconds % 60).padStart(2, "0")}
          </span>
        ) : null}
      </div>
      {display === "loading" ? (
        <T>Loading…</T>
      ) : display === "failed" ? (
        <Button
          type="button"
          onClick={() => {
            setDisplay("loading");
            setAttempt(attempt + 1);
          }}
        >
          <T>Retry</T>
        </Button>
      ) : (
        <div
          dir="auto"
          className="rounded-lg bg-background p-3 text-center font-mono text-3xl font-semibold tracking-wider wrap-anywhere whitespace-pre-wrap select-none"
        >
          {Redacted.value(display.value)}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <p
          dir="auto"
          className="min-w-0 flex-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground"
        >
          {item.reason}
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={async () => {
            setDisplay("loading");
            setDismissal("sending");
            const result = await answer({
              environmentId,
              input: { threadId, turnItemId, answer: { type: "decline" } },
            });
            if (result._tag !== "Success") setDismissal("failed");
          }}
        >
          {dismissal === "failed" ? <T>Retry</T> : <T>Dismiss</T>}
        </Button>
      </div>
    </div>
  );
}
