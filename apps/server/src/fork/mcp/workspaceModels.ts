import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import type { ProjectService } from "../../project/ProjectService.ts";
import type { ProviderRegistry } from "../../provider/ProviderRegistry.ts";

import { CODEX_STACK_PROFILE_INSTANCE } from "../../mcp/delegationProfiles.ts";

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  } else if (
    provider.instanceId === CODEX_STACK_PROFILE_INSTANCE &&
    provider.auth.status !== "authenticated"
  ) {
    constraints.push("Codex Stack authentication is not confirmed.");
  }
  return constraints;
}

export function makeWorkspaceModels(
  projects: ProjectService["Service"],
  providerRegistry: ProviderRegistry["Service"],
) {
  const scanWorkspace = (instanceId: ServerProvider["instanceId"], cwd: string) =>
    projects
      .workspaceScanDirectory(cwd)
      .pipe(
        Effect.flatMap((scanCwd) =>
          providerRegistry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
        ),
      );

  const workspaceCatalog = (
    providers: ReadonlyArray<ServerProvider>,
    refresh?: { readonly cwd: string | undefined },
  ) => {
    let catalog = withWorkspaceModels(providers, refresh?.cwd);
    const refreshed = new Set<ServerProvider["instanceId"]>();
    const resolve = Effect.fnUntraced(function* <A>(
      instanceId: ServerProvider["instanceId"] | undefined,
      pick: (providers: ReadonlyArray<ServerProvider>) => Effect.Effect<A, OrchestratorMcpFailure>,
    ) {
      if (refresh === undefined || instanceId === undefined || refreshed.has(instanceId))
        return yield* pick(catalog);
      const result = yield* Effect.result(pick(catalog));
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      if (error.code !== "provider_unavailable" && error.code !== "model_unavailable")
        return yield* error;
      refreshed.add(instanceId);
      const updated = yield* providerRegistry.refreshInstance(instanceId);
      const { cwd } = refresh;
      catalog =
        cwd === undefined
          ? updated
          : withWorkspaceModels(yield* scanWorkspace(instanceId, cwd), cwd);
      return yield* pick(catalog);
    });
    return {
      resolve,
      refresh,
      provider: (id: ServerProvider["instanceId"]) =>
        catalog.find((entry) => entry.instanceId === id),
    };
  };

  const listInWorkspace = Effect.fnUntraced(function* (cwd: string | undefined) {
    const machineProviders = yield* providerRegistry.getProviders;
    const unscanned =
      cwd === undefined
        ? []
        : machineProviders.filter(
            (provider) =>
              provider.enabled &&
              !provider.workspaceSnapshots?.some((snapshot) => snapshot.cwd === cwd),
          );
    if (cwd !== undefined && unscanned.length > 0) {
      yield* Effect.forEach(unscanned, (provider) => scanWorkspace(provider.instanceId, cwd), {
        concurrency: "unbounded",
        discard: true,
      });
    }
    return withWorkspaceModels(
      unscanned.length > 0 ? yield* providerRegistry.getProviders : machineProviders,
      cwd,
    );
  });

  return { listInWorkspace, workspaceCatalog };
}
