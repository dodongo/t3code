import { EnvironmentId, ThreadId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  run: vi.fn(),
  hasTask: true,
  enabled: [] as EnvironmentId[],
  origin: null as {
    environmentId: EnvironmentId;
    runId: string;
    workflow: string;
    step: string;
  } | null,
}));
vi.mock(import("../workflows/useWorkflowEnvironmentIds"), async (original) => ({
  ...(await original()),
  useWorkflowEnvironmentIds: () => state.enabled,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShellSelector: (() => state.origin) as never,
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: state.hasTask ? [task] : [] },
    error: null,
  })) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup() {
  state.allowed = true;
  state.hasTask = true;
  state.enabled = [];
  state.origin = null;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { renderPanel, byLabel, screen, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it("links to workflows on the thread's server without needing a scheduled task", async () => {
  await using fixture = await setup();
  state.hasTask = false;
  state.enabled = [EnvironmentId.make("other")];
  await fixture.renderPanel();
  expect(fixture.screen.container.querySelector("[data-thread-automations-panel]")).toBeNull();
  state.enabled = [environmentId];
  await fixture.renderPanel();
  const link = fixture.screen.getByRole("link", { name: "Workflows" });
  await expect.element(link).toBeVisible();
  await expect.element(link).toHaveAttribute("href", "/workflows?env=remote");
});

it("links a workflow step to its originating run alongside the scheduled tasks", async () => {
  await using fixture = await setup();
  state.enabled = [EnvironmentId.make("origin")];
  state.origin = {
    environmentId: state.enabled[0]!,
    runId: "run-42",
    workflow: "Review",
    step: "Check",
  };
  await fixture.renderPanel();
  await expect
    .element(fixture.screen.getByRole("link", { name: /Review.*Check/ }))
    .toHaveAttribute("href", "/workflows?env=origin&run=run-42");
  expect(fixture.byLabel("Run Daily review now")).not.toBeNull();
});

it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});
