export function isForkTest(file: string): boolean {
  return /\/(?:apps\/server|packages\/contracts)\/src\/fork\//.test(file.replaceAll("\\", "/"));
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
