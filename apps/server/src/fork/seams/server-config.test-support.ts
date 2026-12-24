import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";

export const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-seam-",
}).pipe(Layer.provide(NodeServices.layer));
