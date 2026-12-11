import { ProviderInstanceId, type OrchestrationV2AppThread } from "@t3tools/contracts";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";
import { makeProviderSessionSelection } from "./ProviderSessionSelection.ts";

const providerInstanceId = ProviderInstanceId.make("pi");
const select = makeProviderSessionSelection(
  {
    derive: { providerSession: () => "shared" },
    allocate: { providerSession: () => Effect.succeed("own") },
  } as unknown as IdAllocatorV2["Service"],
  {} as FileSystem.FileSystem,
  {} as ProjectionStoreV2Shape,
  {} as ProviderSessionManagerV2Shape,
);
const adapter = {
  getCapabilities: () =>
    Effect.succeed({ sessions: { supportsMultipleProviderThreadsPerSession: true } }),
} as unknown as ProviderAdapterV2["Service"];
const thread = (fields: Partial<OrchestrationV2AppThread>) =>
  ({ id: "thread", worktreePath: null, ...fields }) as OrchestrationV2AppThread;

describe("providerSessionIdFor", () => {
  it.effect(
    "shares a session for an unprofiled thread and gives a profiled thread its own",
    Effect.fnUntraced(function* () {
      expect(yield* select({ adapter, providerInstanceId, thread: thread({}) })).toBe("shared");
      expect(
        yield* select({
          adapter,
          providerInstanceId,
          thread: thread({ delegationProfile: "coworker" }),
        }),
      ).toBe("own");
    }),
  );
});
