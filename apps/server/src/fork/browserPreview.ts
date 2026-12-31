export const browserPreview = (userAgent: string | undefined) =>
  userAgent && /\b(?:iPhone|iPad|Android|Mobile)\b/i.test(userAgent)
    ? { quality: 78, motion: { scale: 0.8, quality: 60, intervalMs: 80 } }
    : undefined;
