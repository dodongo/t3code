import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function buildChromeHelper(resources: string, arch: number): void {
  if (process.platform !== "darwin" || arch !== ({ x64: 1, arm64: 3 } as Record<string, number>)[process.arch]) {
    throw new Error(`Cua helper requires a native macOS build (host ${process.arch}, Electron arch ${arch})`);
  }
  const patch = fileURLToPath(new URL("preview.patch", import.meta.url));
  const module = fileURLToPath(new URL("preview.rs", import.meta.url));
  const patchContent = readFileSync(patch);
  const revision = "202c54051f97dd5f1533a4377aa9bb3860662232";
  const scratch = mkdtempSync(join(tmpdir(), "t3-cua-"));
  try {
    const archive = join(scratch, "cua.tar.gz");
    execFileSync("curl", ["-fsSL", "-o", archive, `https://codeload.github.com/trycua/cua/tar.gz/${revision}`], { stdio: "inherit" });
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (digest !== "b77f3e2cac7ef40b6b6f87babd6c470b002147fb25a81d5db2ce694d0f089bc0") {
      throw new Error(`Unexpected Cua archive SHA-256: ${digest}`);
    }
    execFileSync("tar", ["-xf", archive, "--strip-components", "1", ...["libs/cua-driver", "libs/cua", "libs/images/sandbox-images.json", "LICENSE.md"].map((entry) => `cua-${revision}/${entry}`)], { cwd: scratch, stdio: "inherit" });
    execFileSync("patch", ["--batch", "--forward", "-p1"], { cwd: scratch, input: patchContent, stdio: ["pipe", "inherit", "inherit"] });
    const rust = join(scratch, "libs/cua-driver/rust");
    copyFileSync(module, join(rust, "crates/cua-driver-core/src/browser/preview.rs"));
    execFileSync("mise", ["x", "rust@1.99.1", "--", "cargo", "build", "-p", "cua-driver", "--locked"], { cwd: rust, env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: "0", CARGO_TARGET_DIR: join(rust, "target") }, stdio: "inherit" });
    const binary = join(resources, "t3-chrome");
    copyFileSync(join(rust, "target/debug/cua-driver"), binary);
    chmodSync(binary, 0o755);
    copyFileSync(join(scratch, "LICENSE.md"), join(resources, "t3-chrome-LICENSE.md"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
