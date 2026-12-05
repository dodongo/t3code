import { DeviceToolUnavailableError, type ServerSettings } from "@t3tools/contracts";

/** Device access for a thread whose project does not resolve: any project override withholds it. */
export const deviceAccessWithoutProject = (
  settings: Pick<
    ServerSettings,
    "enableDeviceSupport" | "enableAgentDeviceAccess" | "projectSettingsOverrides"
  >,
) =>
  settings.enableDeviceSupport &&
  settings.enableAgentDeviceAccess &&
  !Object.values(settings.projectSettingsOverrides).some(
    (entry) => entry.enableAgentDeviceAccess !== undefined,
  );

export const deviceAccessOff = () =>
  new DeviceToolUnavailableError({
    reason:
      "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
  });
