import type { OrchestratorMcpFailure, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ProjectService } from "../../project/ProjectService.ts";
import type { ProviderRegistry } from "../../provider/ProviderRegistry.ts";

export function makeWorkspaceModels(
  projects: ProjectService["Service"],
  providerRegistry: ProviderRegistry["Service"],
  withWorkspaceModels: (
    providers: ReadonlyArray<ServerProvider>,
    cwd: string | undefined,
  ) => ReadonlyArray<ServerProvider>,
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
    return { resolve, refresh };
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
