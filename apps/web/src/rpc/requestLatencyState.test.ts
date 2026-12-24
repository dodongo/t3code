import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it, vi } from "vite-plus/test";

import {
  acknowledgeRpcRequest,
  type SlowRpcAckRequest,
  subscribeSlowRpcAckRequests,
  trackRpcRequestSent,
} from "./requestLatencyState";

it("reports an outstanding foreground request but never the usage budget poll", () => {
  vi.useFakeTimers();
  let slow: ReadonlyArray<SlowRpcAckRequest> = [];
  const unsubscribe = subscribeSlowRpcAckRequests((requests) => {
    slow = requests;
  });
  try {
    trackRpcRequestSent("foreground", WS_METHODS.serverGetSettings);
    trackRpcRequestSent("budget", WS_METHODS.serverGetUsageBudget);
    trackRpcRequestSent("completed", WS_METHODS.serverGetSettings);
    acknowledgeRpcRequest("completed");
    vi.advanceTimersByTime(14_999);
    expect(slow).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(slow.map(({ requestId }) => requestId)).toEqual(["foreground"]);
    acknowledgeRpcRequest("foreground");
    expect(slow).toEqual([]);
    vi.advanceTimersByTime(120_000);
    expect(slow).toEqual([]);
  } finally {
    acknowledgeRpcRequest("foreground");
    acknowledgeRpcRequest("budget");
    acknowledgeRpcRequest("completed");
    unsubscribe();
    vi.useRealTimers();
  }
});
