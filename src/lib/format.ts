/**
 * Display formatting shared by the Markdown and HTML renderers. The JSON keeps
 * full-precision numbers; these helpers only shape what humans read.
 *
 * The renderers also re-render arbitrary `report.json` files (`llm-bench
 * report`), whose fields are only lightly validated at parse time. Every
 * numeric helper below therefore accepts `unknown` and coerces with `Number()`
 * + `Number.isFinite`, so a crafted document can never interpolate markup —
 * non-finite values render "n/a".
 */

/** Coerce an untrusted field to a finite number: `Number()` + `Number.isFinite`; anything else is `null`. */
export function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Display text for an untrusted numeric field: the coerced number, or "n/a" (integer fields keep full precision). */
export function numText(value: unknown): string {
  const n = toFiniteNumber(value);
  return n === null ? "n/a" : String(n);
}

/** A number with at most one decimal, trailing zeros kept off; "n/a" for non-finite values. */
export function fmtNum(value: unknown, digits = 1): string {
  const n = toFiniteNumber(value);
  if (n === null) return "n/a";
  const fixed = n.toFixed(digits);
  return digits > 0 ? stripTrailingZeros(fixed) : fixed;
}

function stripTrailingZeros(fixed: string): string {
  if (!fixed.includes(".")) return fixed;
  return fixed.replace(/\.?0+$/, "");
}

/** USD with up to six decimals and no trailing zeros: $0.00105, $21, $5.555556; "n/a" for non-finite values. */
export function fmtUsd(value: unknown): string {
  const n = toFiniteNumber(value);
  if (n === null) return "n/a";
  return `$${stripTrailingZeros(n.toFixed(6))}`;
}

/** Axis labels: plain ms values without decimals noise ("350", "120.5"); "n/a" for non-finite values. */
export function fmtAxis(ms: unknown): string {
  const n = toFiniteNumber(ms);
  return n === null ? "n/a" : stripTrailingZeros(n.toFixed(1));
}
