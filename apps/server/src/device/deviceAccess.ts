import { DeviceToolUnavailableError } from "@t3tools/contracts/device";

export const deviceAccessOff = () =>
  new DeviceToolUnavailableError({
    reason:
      "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
  });
