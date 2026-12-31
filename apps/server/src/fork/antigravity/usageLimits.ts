import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

export function antigravityUsageLimits(provider: ServerProvider): ServerProvider {
  const limits = provider.usageLimits;
  if (
    provider.driver !== ProviderDriverKind.make("antigravity") ||
    !limits ||
    provider.models.some(({ slug }) => /^gpt(?:-|$)/i.test(slug))
  )
    return provider;
  return {
    ...provider,
    usageLimits: {
      ...limits,
      windows: limits.windows.map((window) =>
        window.id.startsWith("3p-")
          ? { ...window, label: window.label.replace(/^Claude and GPT(?= )/i, "Claude") }
          : window,
      ),
    },
  };
}
