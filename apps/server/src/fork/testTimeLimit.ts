export function isForkTest(file: string): boolean {
  return /\/(?:apps\/server|packages\/contracts)\/src\/fork\//.test(file.replaceAll("\\", "/"));
}

/** Stretches a fork test's limit while the 1-minute load average exceeds one process per CPU. */
export function loadScaledLimit(limitMs: number, loadAverage: number, cpus: number): number {
  return Math.ceil(limitMs * Math.max(1, loadAverage / cpus));
}

export function forkTestTimeLimit(
  file: string,
  name: string,
  elapsedMs: number,
  limitMs: number,
): void {
  if (elapsedMs > limitMs && isForkTest(file)) {
    throw new Error(`${name} took ${elapsedMs.toFixed(1)} ms (fork test limit: ${limitMs} ms)`);
  }
}
