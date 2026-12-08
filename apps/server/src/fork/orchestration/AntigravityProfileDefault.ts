export function antigravityProfileDefaultModel(
  pickerModel: string | undefined,
  manifestModel: string | undefined,
): string | undefined {
  if (pickerModel === undefined) return manifestModel;
  return manifestModel?.replace(/-(low|medium|high)$/, "") === pickerModel
    ? manifestModel
    : pickerModel;
}
