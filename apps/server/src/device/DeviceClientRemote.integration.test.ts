import * as Path from "effect/Path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { checkParity } from "./DeviceClientRemote.test-support.ts";

it.live("layerRemote: preserves all encoded local client results over loopback WebSocket", () =>
  checkParity(true).pipe(Effect.provide(Path.layer)),
);
