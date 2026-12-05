import { ServerSettingsError, ThreadId } from "@t3tools/contracts";
import { DeviceCaller } from "@t3tools/device/DeviceCaller";
import { DeviceEnvironment } from "@t3tools/device/DeviceEnvironment";
import * as DeviceService from "@t3tools/device/DeviceService";
import { handlers } from "@t3tools/device/handlers";
import { DeviceToolkit } from "@t3tools/device/tools";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { Toolkit } from "effect/ai";
import packageJson from "../../package.json" with { type: "json" };
import { ServerConfig } from "../config.ts";
import { deviceAccessOff, deviceAccessWithoutProject } from "./deviceAccess.ts";
import {
  deviceStdioLayer,
  provideRegistrationServices,
  registerAdvertisedToolkit,
  registerImageTool,
} from "../mcp/McpHttpServer.ts";
import {
  decodeAsAdvertised,
  deviceScreenshotFailureText,
  imageToolOptions,
} from "../mcp/McpToolWire.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import { readServerSettingsFromDisk, readSettingsFileFromDisk } from "../serverSettings.ts";

const { device_list, device_open, device_close, device_screenshot } = DeviceToolkit.tools;
export const standardToolkit = Toolkit.make(device_list, device_open, device_close);
export const screenshotToolkit = Toolkit.make(device_screenshot);

const registrations = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* registerAdvertisedToolkit(standardToolkit);
    const screenshot = yield* decodeAsAdvertised(screenshotToolkit);
    const services = yield* Effect.context<DeviceCaller | DeviceService.DeviceService>();
    yield* registerImageTool(
      imageToolOptions(
        screenshotToolkit.tools.device_screenshot,
        (payload) =>
          screenshot
            .handle("device_screenshot", payload)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideContext(services),
            ),
        "screenshot",
        deviceScreenshotFailureText,
      ),
    );
  }),
).pipe(Layer.provide(DeviceToolkit.toLayer(handlers)));

/** Device state lives in a directory of this process's own, removed when it stops. */
export const standaloneEnvironment = Layer.effect(
  DeviceEnvironment,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const getSettings = yield* Effect.context<
      ServerConfig | ManagedPolicy.ManagedPolicy | FileSystem.FileSystem
    >().pipe(
      Effect.map((services) => readServerSettingsFromDisk.pipe(Effect.provideContext(services))),
    );
    const processesDir = path.join(config.stateDir, "device-mcp");
    yield* fs.makeDirectory(processesDir, { recursive: true });
    return {
      baseDir: config.baseDir,
      stateDir: yield* fs.makeTempDirectoryScoped({ directory: processesDir }),
      environmentIdPath: config.environmentIdPath,
      getSettings,
      subscribeChanges: Effect.succeed(
        fs.watch(path.dirname(config.settingsPath)).pipe(
          Stream.filter(
            (event) =>
              path.resolve(path.dirname(config.settingsPath), event.path) === config.settingsPath,
          ),
          Stream.mapEffect(() => getSettings),
          Stream.ignoreCause({ log: true }),
        ),
      ),
      updateSettings: Effect.fn("DeviceEnvironment.updateSettings")(() =>
        Effect.fail(
          new ServerSettingsError({ settingsPath: config.settingsPath, operation: "write-file" }),
        ),
      ),
    };
  }),
);

export const deviceMcpLayer = (threadId: ThreadId, cwd: string) => {
  const caller = Layer.effect(
    DeviceCaller,
    Effect.gen(function* () {
      const services = yield* Effect.context<
        ServerConfig | ManagedPolicy.ManagedPolicy | FileSystem.FileSystem
      >();
      return {
        requireDeviceAccess: readSettingsFileFromDisk.pipe(
          Effect.provideContext(services),
          Effect.flatMap((file) =>
            file.valid && deviceAccessWithoutProject(file.settings)
              ? Effect.succeed(threadId)
              : Effect.fail(deviceAccessOff()),
          ),
        ),
        workspaceRoot: Effect.fn("DeviceCaller.workspaceRoot")(() => Effect.succeed(cwd)),
      };
    }),
  );
  const devices = DeviceService.layer.pipe(
    Layer.provide(SecretResolver.layerFromSettings(readServerSettingsFromDisk)),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  return deviceStdioLayer(
    packageJson.version,
    registrations.pipe(
      Layer.provide(
        provideRegistrationServices<DeviceCaller | DeviceService.DeviceService>().layer,
      ),
      Layer.provide(caller),
      Layer.provide(devices),
      Layer.provide(standaloneEnvironment),
    ),
  );
};
