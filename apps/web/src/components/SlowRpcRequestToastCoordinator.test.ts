import { WS_METHODS } from "@t3tools/contracts/rpc";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { acknowledgeRpcRequest, trackRpcRequestSent } from "../rpc/requestLatencyState";
import { startSlowRpcRequestToasts } from "./SlowRpcRequestToastCoordinator";
import { toastManager } from "./ui/toast";

it("startSlowRpcRequestToasts: tracks outstanding requests in one toast and stops on disposal", () => {
  vi.useFakeTimers();
  const onToast = vi.fn<Parameters<(typeof toastManager)[" subscribe"]>[0]>();
  const unsubscribe = toastManager[" subscribe"](onToast);
  let stop: (() => void) | undefined;
  const first = "slow-rpc-toast-first";
  const second = "slow-rpc-toast-second";
  try {
    trackRpcRequestSent(first, WS_METHODS.serverGetSettings);
    vi.advanceTimersByTime(15_000);
    stop = startSlowRpcRequestToasts(mSource);
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "add",
        options: expect.objectContaining({
          title: "Some requests are slow",
          description: "1 request waiting longer than 15s.",
          timeout: 0,
        }),
      }),
    );

    trackRpcRequestSent(second, WS_METHODS.serverGetSettings);
    vi.advanceTimersByTime(15_000);
    expect(onToast).toHaveBeenCalledTimes(2);
    expect(onToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "update",
        options: expect.objectContaining({
          updates: expect.objectContaining({ description: "2 requests waiting longer than 15s." }),
        }),
      }),
    );

    acknowledgeRpcRequest(first);
    expect(onToast).toHaveBeenCalledTimes(3);
    expect(onToast).toHaveBeenLastCalledWith(expect.objectContaining({ action: "update" }));

    acknowledgeRpcRequest(second);
    expect(onToast).toHaveBeenCalledTimes(4);
    expect(onToast).toHaveBeenLastCalledWith(expect.objectContaining({ action: "close" }));

    trackRpcRequestSent(second, WS_METHODS.serverGetSettings);
    vi.advanceTimersByTime(15_000);
    stop();
    stop = undefined;
    expect(onToast).toHaveBeenCalledTimes(6);
    expect(onToast).toHaveBeenLastCalledWith(expect.objectContaining({ action: "close" }));
    acknowledgeRpcRequest(second);
    expect(onToast).toHaveBeenCalledTimes(6);
  } finally {
    stop?.();
    acknowledgeRpcRequest(first);
    acknowledgeRpcRequest(second);
    unsubscribe();
    vi.useRealTimers();
  }
});
