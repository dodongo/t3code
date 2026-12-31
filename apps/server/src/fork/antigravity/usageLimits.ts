import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

export function antigravityUsageLimits(
  limits: ServerProviderUsageLimits,
  models: readonly string[],
): ServerProviderUsageLimits {
  if (models.some((slug) => /^gpt(?:-|$)/i.test(slug))) return limits;
  return {
    ...limits,
    windows: limits.windows.map((window) =>
      window.id.startsWith("3p-")
        ? { ...window, label: window.label.replace(/^Claude and GPT(?= )/i, "Claude") }
        : window,
    ),
  };
}
