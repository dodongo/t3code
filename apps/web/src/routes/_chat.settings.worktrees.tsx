import { newWorktreesOff } from "../fork/useNewWorktreesOff";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { WorktreesSettingsPanel } from "../components/settings/WorktreesSettings";

export const Route = createFileRoute("/_chat/settings/worktrees")({
  beforeLoad: () => {
    if (newWorktreesOff) throw redirect({ to: "/settings/source-control", replace: true });
  },
  component: WorktreesSettingsPanel,
});
