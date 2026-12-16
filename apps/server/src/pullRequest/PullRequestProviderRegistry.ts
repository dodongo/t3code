import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SourceControlProviderKind } from "@t3tools/contracts";

import { PullRequestHooks } from "../fork/ForkHooks.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";

export class PullRequestProviderRegistry extends Context.Service<
  PullRequestProviderRegistry,
  {
    readonly get: (
      kind: SourceControlProviderKind,
      host: string,
    ) => Effect.Effect<PullRequestProviderApi | null>;
    readonly loaded: () => ReadonlyArray<PullRequestProviderApi>;
  }
>()("t3/pullRequest/PullRequestProviderRegistry") {}

export function findProvider(
  providers: ReadonlyArray<PullRequestProviderApi>,
  kind: SourceControlProviderKind,
  host: string | undefined,
) {
  const candidates = providers.filter((provider) => provider.kind === kind);
  if (host === undefined) return candidates[0];
  return (
    candidates.find((provider) => provider.servesHost?.(host)) ??
    candidates.find((provider) => provider.servesHost === undefined)
  );
}

export function fromProviders(
  providers: ReadonlyArray<PullRequestProviderApi>,
): PullRequestProviderRegistry["Service"] {
  return {
    get: (kind, host) => Effect.succeed(findProvider(providers, kind, host) ?? null),
    loaded: () => providers,
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const server = yield* PullRequestHooks.current;
  return PullRequestProviderRegistry.of({
    get: Effect.fn("PullRequestProviderRegistry.get")((kind, host) =>
      server?.kind === kind && server.servesHost?.(host)
        ? Effect.succeed(server)
        : drivers.get(kind).pipe(Effect.map((instance) => instance?.pullRequests ?? null)),
    ),
    loaded: () => [
      ...drivers.loaded().flatMap((instance) => instance.pullRequests ?? []),
      ...(server ? [server] : []),
    ],
  });
});

export const layer = Layer.effect(PullRequestProviderRegistry, make).pipe(
  Layer.provide(BuiltInDrivers.layer),
);
