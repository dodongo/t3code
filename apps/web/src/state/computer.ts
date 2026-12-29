import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const available = Atom.family((id: EnvironmentId | undefined) =>
  connectionAtomRuntime.atom((get) => {
    const prepared =
      id && Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    if (!prepared) return Effect.succeed(false);
    return Effect.gen(function* () {
      const { httpBase, query, credentials } = yield* resolveDeviceHubAccess({
        prepared,
        hubBasePath: "/api/computer",
      });
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(httpBase, { urlParams: query }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          credentials: credentials ? "include" : "omit",
          redirect: "error",
          cache: "no-store",
        }),
      );
      if (response.status !== 200) return false;
      const body = yield* response.json;
      return (
        typeof body === "object" && body !== null && "available" in body && body.available === true
      );
    });
  }),
);

export function useComputerAvailable(id: EnvironmentId | undefined) {
  return AsyncResult.getOrElse(useAtomValue(available(id)), () => false);
}

const access = Atom.family((id: EnvironmentId) =>
  connectionAtomRuntime.atom((get) => {
    const prepared = Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    return prepared
      ? resolveDeviceHubAccess({ prepared, hubBasePath: "/api/computer/ws" })
      : Effect.never;
  }),
);

export async function readComputerUrl(id: EnvironmentId, signal: AbortSignal) {
  const atom = access(id);
  appAtomRegistry.refresh(atom);
  const { wsBase, query } = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
    ),
    { signal },
  );
  const url = new URL(wsBase);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.href;
}
