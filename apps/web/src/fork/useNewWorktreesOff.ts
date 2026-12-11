import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../state/server";

const newWorktreesOffAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) =>
    environmentId === null
      ? false
      : get(serverEnvironment.settingsValueAtom(environmentId))?.delegation?.agentWorktrees ===
        false,
  ),
);

export function useNewWorktreesOff(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(newWorktreesOffAtom(environmentId));
}
