import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts";

import {
  getDesktopUpdateButtonTooltip,
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  getDesktopUpdateReleaseHistoryUrl,
=======
  getDesktopUpdateIdleTooltip,
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  getDesktopUpdateActionError,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)

  it("hides the install action while checking for a newer release", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "checking",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      downloadPercent: 100,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("none");
  });
});

describe("desktop update UI helpers", () => {
  it.each(["owner/repo/extra", "owner#notes/repo", "owner/repo?tab=notes"])(
    "falls back to upstream for an invalid configured repository: %s",
    (repository) => {
      expect(getDesktopUpdateReleaseHistoryUrl(repository)).toBe(
        "https://github.com/pingdotgg/t3code/releases",
      );
      expect(getDesktopUpdateReleaseUrl("1.2.3", repository)).toBe(
        "https://github.com/pingdotgg/t3code/releases/tag/v1.2.3",
      );
    },
  );
});

describe("canCheckForUpdate", () => {
  it("returns true once an update has been downloaded so newer releases can be found", () => {
    expect(
      canCheckForUpdate({
        ...baseState,
        status: "downloaded",
        availableVersion: "1.1.0",
        downloadedVersion: "1.1.0",
      }),
    ).toBe(true);
  });
=======
});

describe("getDesktopUpdateIdleTooltip", () => {
  const selfUpdateOff: DesktopUpdateState = {
    ...baseState,
    enabled: false,
    status: "disabled",
    availableVersion: "1.1.0",
    message:
      "T3 Code 1.1.0 is out. This build does not update itself: rebase it onto v1.1.0 and rebuild.",
  };

  it("names the stable release a build without updates should rebuild from", () => {
    expect(resolveDesktopUpdateButtonAction(selfUpdateOff)).toBe("none");
    expect(getDesktopUpdateIdleTooltip(selfUpdateOff)).toEqual({
      title: "T3 Code 1.1.0 available",
      detail: selfUpdateOff.message,
    });
  });

  it("says a build without updates is on the latest stable release", () => {
    const current: DesktopUpdateState = {
      ...selfUpdateOff,
      status: "up-to-date",
      availableVersion: null,
      message: "This build is on T3 Code 1.0.0, the latest stable release.",
    };
    expect(getDesktopUpdateIdleTooltip(current)).toEqual({
      title: "No updates available",
      detail: current.message,
    });
    expect(getDesktopUpdateIdleTooltip(current, "Updates are managed.")).toEqual({
      title: "Updates unavailable",
      detail: "Updates are managed.",
    });
  });

  it("gives an administrator's denial precedence over the stable release", () => {
    expect(getDesktopUpdateIdleTooltip(selfUpdateOff, "Updates are managed.")).toEqual({
      title: "Updates unavailable",
      detail: "Updates are managed.",
    });
  });
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});
