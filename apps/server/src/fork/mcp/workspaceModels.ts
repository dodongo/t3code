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

  const resolveInWorkspace = <A>(input: {
    readonly instanceId: ServerProvider["instanceId"] | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly cwd: string | undefined;
    readonly resolve: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<A, OrchestratorMcpFailure>;
  }) => {
    const { instanceId, providers, cwd, resolve } = input;
    const resolved = resolve(withWorkspaceModels(providers, cwd));
    if (instanceId === undefined) return resolved;
    return resolved.pipe(
      Effect.catchIf(
        (error) => error.code === "provider_unavailable" || error.code === "model_unavailable",
        () =>
          (cwd === undefined
            ? providerRegistry.refreshInstance(instanceId)
            : providerRegistry
                .refreshInstance(instanceId)
                .pipe(Effect.andThen(scanWorkspace(instanceId, cwd)))
          ).pipe(Effect.flatMap((refreshed) => resolve(withWorkspaceModels(refreshed, cwd)))),
      ),
    );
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

  return { listInWorkspace, resolveInWorkspace };
}
