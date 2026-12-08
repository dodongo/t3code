export interface ClaudeContextLimits {
  readonly maxTokens: number;
  readonly autoCompactThreshold?: number;
}

export function claudeContextLimits(
  usage: ClaudeContextLimits & {
    readonly isAutoCompactEnabled: boolean;
  },
): ClaudeContextLimits {
  return {
    maxTokens: usage.maxTokens,
    ...(usage.isAutoCompactEnabled && usage.autoCompactThreshold !== undefined
      ? { autoCompactThreshold: usage.autoCompactThreshold }
      : {}),
  };
}

export function claudeEffectiveContextLimits(
  limits: ClaudeContextLimits | undefined,
  modelWindow: number | null,
  autoCompactWindow: string,
) {
  const maxTokens = limits?.maxTokens ?? modelWindow;
  const configuredWindow = Number(autoCompactWindow);
  const autoCompactThreshold =
    limits === undefined
      ? configuredWindow > 0 && (maxTokens === null || configuredWindow < maxTokens)
        ? configuredWindow - 33_000
        : undefined
      : limits.autoCompactThreshold;
  return { maxTokens, autoCompactThreshold };
}
