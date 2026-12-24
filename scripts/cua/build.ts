import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Schema from "effect/Schema";
class ChromeBuildError extends Schema.TaggedError<ChromeBuildError>()("ChromeBuildError", {
  message: Schema.String,
}) {}
export const buildChromeHelper = Effect.fn("buildChromeHelper")(function* (
  resources: string,
  arch: number,
) {
  const platform = yield* HostProcess.Platform;
  const cpu = yield* HostProcess.Architecture;
  if (platform !== "darwin" || arch !== ({ x64: 1, arm64: 3 } as Record<string, number>)[cpu]) {
    return yield* new ChromeBuildError({
      message: `Cua helper requires a native macOS build (host ${cpu}, Electron arch ${arch})`,
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cua-" });
  const run = Effect.fn(function* (
    name: string,
    args: string[],
    cwd = scratch,
    env?: Record<string, string>,
  ) {
    const code = yield* spawner.exitCode(
      ChildProcess.make(name, args, {
        cwd,
        env,
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (code !== 0)
      return yield* new ChromeBuildError({ message: `Chrome helper: ${name} exited with ${code}` });
  });
  const focus = yield* path.fromFileUrl(new URL("Focus.swift", import.meta.url));
  yield* run("swiftc", [focus, "-o", path.join(resources, "t3-chrome-focus")]);
  const patch = yield* path.fromFileUrl(new URL("preview.patch", import.meta.url));
  const module = yield* path.fromFileUrl(new URL("preview.rs", import.meta.url));
  const revision = "202c54051f97dd5f1533a4377aa9bb3860662232";
  const archive = path.join(scratch, "cua.tar.gz");
  yield* run("curl", [
    "-fsSL",
    "-o",
    archive,
    `https://codeload.github.com/trycua/cua/tar.gz/${revision}`,
  ]);
  const bytes = yield* fs.readFile(archive);
  const digest = Buffer.from(
    yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new Uint8Array(bytes))),
  ).toString("hex");
  if (digest !== "b77f3e2cac7ef40b6b6f87babd6c470b002147fb25a81d5db2ce694d0f089bc0") {
    return yield* new ChromeBuildError({ message: `Unexpected Cua archive SHA-256: ${digest}` });
  }
  yield* run("tar", [
    "-xf",
    archive,
    "--strip-components",
    "1",
    ...["libs/cua-driver", "libs/cua", "libs/images/sandbox-images.json", "LICENSE.md"].map(
      (entry) => `cua-${revision}/${entry}`,
    ),
  ]);
  yield* run("patch", ["--batch", "--forward", "-p1", "-i", patch]);
  const rust = path.join(scratch, "libs/cua-driver/rust");
  yield* fs.copyFile(module, path.join(rust, "crates/cua-driver-core/src/browser/preview.rs"));
  yield* run(
    "mise",
    ["x", "rust@1.99.1", "--", "cargo", "build", "-p", "cua-driver", "--locked"],
    rust,
    {
      CARGO_PROFILE_DEV_DEBUG: "0",
      CARGO_PROFILE_DEV_STRIP: "symbols",
      CARGO_TARGET_DIR: path.join(rust, "target"),
    },
  );
  const binary = path.join(resources, "t3-chrome");
  yield* fs.copyFile(path.join(rust, "target/debug/cua-driver"), binary);
  yield* fs.chmod(binary, 0o755);
  yield* fs.copyFile(
    path.join(scratch, "LICENSE.md"),
    path.join(resources, "t3-chrome-LICENSE.md"),
  );
}, Effect.scoped);
