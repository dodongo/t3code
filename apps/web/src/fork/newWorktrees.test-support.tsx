import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ReactNode } from "react";
import { serverEnvironment } from "../state/server";

export function newWorktreeTestRegistry(
  environmentId: EnvironmentId,
  agentWorktrees?: boolean,
  initialValues: NonNullable<Parameters<typeof AtomRegistry.make>[0]>["initialValues"] = [],
) {
  return AtomRegistry.make({
    initialValues: [
      ...initialValues,
      [
        serverEnvironment.settingsValueAtom(environmentId),
        {
          ...DEFAULT_SERVER_SETTINGS,
          delegation: {
            ...DEFAULT_SERVER_SETTINGS.delegation,
            ...(agentWorktrees === undefined ? {} : { agentWorktrees }),
          },
        },
      ],
    ],
  });
}

export function TestRegistry({
  registry,
  children,
}: {
  registry: ReturnType<typeof AtomRegistry.make>;
  children: ReactNode;
}) {
  return <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>;
}
