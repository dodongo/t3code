import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { providerAuthCallbackMode } from "./providerSignInRouting";

const device = { environmentId: EnvironmentId.make("device"), label: "Computer" };
const loopback = {
  ...device,
  httpBaseUrl: "http://127.0.0.1:43773",
  socketUrl: "ws://127.0.0.1:43773",
  httpAuthorization: null,
};

describe("provider callbacks", () => {
  it("keeps callbacks on the client for paired Ubuntu and SSH port forwards", () => {
    const paired = { ...device, connectionId: "ubuntu" };
    for (const target of [new BearerConnectionTarget(paired), new SshConnectionTarget(paired)]) {
      expect(providerAuthCallbackMode({ ...loopback, target })).toBe("client");
    }
  });

  it("allows server callbacks only for a loopback primary", () => {
    const target = new PrimaryConnectionTarget({
      ...device,
      httpBaseUrl: loopback.httpBaseUrl,
      wsBaseUrl: loopback.socketUrl,
    });
    expect(providerAuthCallbackMode({ ...loopback, target })).toBe("server");
    expect(
      providerAuthCallbackMode({ ...loopback, target, httpBaseUrl: "https://remote.example" }),
    ).toBe("client");
    expect(providerAuthCallbackMode(null)).toBe("client");
  });
});
