import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { ComputerPanel } from "./ComputerPanel";

it("unmounts the desktop while hidden and starts a fresh session on return", async () => {
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await using _screen = await render(<ComputerPanel environmentId={EnvironmentId.make("guest")} />);
  const setVisibility = (value: DocumentVisibilityState) =>
    act(() => {
      visibility.mockReturnValue(value);
      document.dispatchEvent(new Event("visibilitychange"));
    });
  const session = document.querySelector('[role="status"]');
  expect(session?.textContent).toContain("Connecting");
  await setVisibility("hidden");
  expect(session?.isConnected).toBe(false);
  await setVisibility("visible");
  expect(document.querySelector('[role="status"]')?.textContent).toContain("Connecting");
  expect(session?.isConnected).toBe(false);
});
