/**
 * Display formatting shared by the Markdown and HTML renderers. The JSON keeps
 * full-precision numbers; these helpers only shape what humans read.
 */

/** A number with at most one decimal, trailing zeros kept off; "n/a" for null. */
export function fmtNum(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  const fixed = value.toFixed(digits);
  return digits > 0 ? stripTrailingZeros(fixed) : fixed;
}

function stripTrailingZeros(fixed: string): string {
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/\.?0+$/, "");
}

/** USD with up to six decimals and no trailing zeros: $0.00105, $21, $5.555556. */
export function fmtUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return `$${stripTrailingZeros(value.toFixed(6))}`;
}

/** Axis labels: plain ms values without decimals noise ("350", "120.5"). */
export function fmtAxis(ms: number): string {
  return stripTrailingZeros(ms.toFixed(1));
}
