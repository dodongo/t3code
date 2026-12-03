export function forkTestTimeLimit(
  file: string,
  name: string,
  elapsedMs: number,
  limitMs: number,
): void {
  const path = file.replaceAll("\\", "/");
  if (elapsedMs > limitMs && /\/(?:apps\/server|packages\/contracts)\/src\/fork\//.test(path)) {
    throw new Error(`${name} took ${elapsedMs.toFixed(1)} ms (fork test limit: ${limitMs} ms)`);
  }
}
