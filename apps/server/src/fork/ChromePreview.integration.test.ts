import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { realTest } from "../../testkit/realTest.ts";
import { makeChromePreview } from "./ChromePreview.ts";

const helper = `
const fs = require("node:fs");
const trace = __filename + ".log";
const record = item => fs.appendFileSync(trace, item + "\\n");
const windowId = fs.existsSync(trace) ? 2 : 1;
let count = 0;
require("node:readline").createInterface({input: process.stdin}).on("line", line => {
  const {method, params, id} = JSON.parse(line);
  const send = result => console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
  if (method === "initialize") return send({protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:"chrome",version:"1"}});
  if (method !== "tools/call") return;
  const reply = structuredContent => send({content:[],structuredContent});
  const args = params.arguments;
  switch (params.name) {
    case "list_windows": return reply({windows:[{app_name:"Google Chrome",layer:0,pid:42,window_id:windowId}]});
    case "browser_prepare":
      record("prepare " + args.window_id);
      return reply({prepared:true,prepared_pid:42});
    case "get_browser_state":
      if (args.refresh_target_id === "window-1" && count === 2) {
        record("stale");
        return send({content:[],isError:true,structuredContent:{refusal:{code:"browser_binding_stale"}}});
      }
      return reply({target_id:"window-" + args.window_id,binding_quality:"exact",tabs:[{tab_id:"anchor",active:true}]});
    case "browser_cdp":
      record("create " + args.target_id);
      return require("node:net").connect(process.env.T3_CHROME_SOCKET).once("data", () => {
        reply({result:{targetId:windowId + "-" + ++count}});
      });
    case "end_session": return reply({});
    default: throw new Error(params.name);
  }
});`;

realTest(it.live)(
  "shares one helper, then rediscovers a closed window before creating the next tab",
  () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;
      const fs = yield* FileSystem.FileSystem;
      const command = `${yield* fs.makeTempDirectoryScoped()}/chrome`;
      yield* fs.writeFileString(command, `#!${yield* HostProcess.ExecutablePath}\n${helper}`, {
        mode: 0o700,
      });
      yield* fs.writeFileString(
        `${command}-focus`,
        '#!/bin/sh\nwhile read -r cmd; do if [ "$cmd" = begin ]; then echo ready; fi; done\n',
        { mode: 0o700 },
      );
      const open = yield* makeChromePreview(command);
      for (const target of ["1-1", "1-2", "2-1"]) {
        const tab = yield* open(undefined, vi.fn());
        expect(tab.targetId).toBe(target);
      }
      expect((yield* fs.readFileString(`${command}.log`)).trim().split("\n")).toEqual([
        "prepare 1",
        "create window-1",
        "create window-1",
        "stale",
        "prepare 2",
        "create window-2",
      ]);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
