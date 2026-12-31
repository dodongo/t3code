import * as Path from "effect/Path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { realTest } from "../../testkit/realTest.ts";
import { checkParity } from "./DeviceClientRemote.test-support.ts";

realTest(it.live)(
  "layerRemote: preserves all encoded local client results over loopback WebSocket",
  () => checkParity(true).pipe(Effect.provide(Path.layer)),
);
