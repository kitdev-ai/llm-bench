/**
 * Metrics for `llm-bench run` (PRD S3). Pure functions only: no I/O, no clocks
 * beyond the timestamps handed in, so every number is unit-testable with pinned
 * values. Field names here are snake_case because they are the wire format of
 * the `--json` output and of `report.json` (PRD S4: the JSON is the source of
 * truth).
 */
import type { StreamChatResult } from "./client.js";
import type { ErrorKind } from "./errors.js";

/** Where a request's token counts came from: the server's `usage`, or our delta estimate. */
export type TokenCounts = "server" | "estimated";

/** One measured request that completed. All timings are durations in ms. */
export interface RequestSample {
  ok: true;
  /**
   * Time to the first _generated_ token, reasoning included (PRD S3.1);
   * null when the stream generated nothing.
   */
  ttft_ms: number | null;
  /** Time to the first content token (PRD S3.1); null when no content arrived. */
  ttfc_ms: number | null;
  /** Request start to stream end. */
  latency_ms: number;
  completion_tokens: number;
  /** Prompt tokens from the server's `usage`; null when the server sent none (PRD S3.4). */
  prompt_tokens: number | null;
  /** `(completion_tokens - 1) / (t_last_token - t_first_token)` in tokens/s (PRD S3.2); null when not measurable. */
  decode_tokens_per_sec: number | null;
  token_counts: TokenCounts;
  /** The prompt sent with this request; stored only with `--save-responses` (PRD section 6). */
  prompt?: string;
  /** Response content text; stored only with `--save-responses` (PRD section 6). */
  response_text?: string;
  /** Reasoning text; stored only with `--save-responses`, and only when non-empty. */
  reasoning_text?: string;
}

/** One measured request that failed. Excluded from every timing statistic (PRD S3.6). */
export interface FailedSample {
  ok: false;
  error_kind: ErrorKind;
  error_message: string;
}

export type Sample = RequestSample | FailedSample;

/** p50/p90/p95/p99 of one metric, linear interpolation (PRD S3.5). */
export interface Percentiles {
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface RunSummary {
  /** Measured requests (warmup never reaches the samples). */
  requests: number;
  ok: number;
  failed: number;
  /** "estimated" when any successful request lacked server usage (PRD S3.4). */
  token_counts: TokenCounts;
  ttft_ms: Percentiles | null;
  ttfc_ms: Percentiles | null;
  latency_ms: Percentiles | null;
  decode_tokens_per_sec: Percentiles | null;
  /** Total completion tokens / measured wall time, in tokens/s (PRD S3.3); null when nothing succeeded. */
  throughput_tokens_per_sec: number | null;
  /** Failed requests by error kind; the run exits 0 with at least one success, 1 when all failed (PRD S3.6). */
  errors: Partial<Record<ErrorKind, number>>;
}

/**
 * Percentile with linear interpolation between the closest ranks (PRD S3.5):
 * the rank is `(n - 1) * p / 100` into the sorted values, and the result
 * interpolates between the two neighbours. `null` for empty input; `p` is
 * clamped to [0, 100] so p0/p100 are the min/max.
 */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return percentileSorted(sorted, clampPercentile(p));
}

function clampPercentile(p: number): number {
  if (!Number.isFinite(p)) return 0;
  return Math.min(100, Math.max(0, p));
}

function percentileSorted(sorted: number[], p: number): number {
  const rank = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const low = sorted[lo];
  const high = sorted[hi];
  if (low === undefined || high === undefined) return Number.NaN; // unreachable: rank is within bounds
  return low + (rank - lo) * (high - low);
}

/** The four pinned percentiles of a non-empty value list, or null when empty. */
function percentiles(values: number[]): Percentiles | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentileSorted(sorted, 50),
    p90: percentileSorted(sorted, 90),
    p95: percentileSorted(sorted, 95),
    p99: percentileSorted(sorted, 99),
  };
}

function nonNull<T>(values: Array<T | null>): T[] {
  return values.filter((v): v is T => v !== null);
}

/**
 * Turn one completed stream into a sample. Token counts come from the server's
 * `usage` when it sent them; otherwise they are estimated from the generated
 * deltas (reasoning included, since reasoning tokens are generated tokens,
 * PRD S3.2/S3.4) and the request is marked `"estimated"`.
 */
export function measureRequest(stream: StreamChatResult): RequestSample {
  const { timings, usage } = stream;
  const tokens = timings.tokens;
  const serverTokens = usage?.completion_tokens;
  const estimated = serverTokens === undefined || !Number.isFinite(serverTokens);
  const completionTokens = estimated ? tokens.length : serverTokens;
  const serverPrompt = usage?.prompt_tokens;
  const firstMs = timings.firstTokenMs;
  const lastMs = tokens.length > 0 ? (tokens[tokens.length - 1]?.ms ?? null) : null;
  let decode: number | null = null;
  if (firstMs !== null && lastMs !== null && completionTokens > 1 && lastMs > firstMs) {
    decode = (completionTokens - 1) / ((lastMs - firstMs) / 1000);
  }
  return {
    ok: true,
    ttft_ms: firstMs === null ? null : firstMs - timings.startMs,
    ttfc_ms: timings.firstContentMs === null ? null : timings.firstContentMs - timings.startMs,
    latency_ms: timings.endMs - timings.startMs,
    completion_tokens: completionTokens,
    prompt_tokens: serverPrompt !== undefined && Number.isFinite(serverPrompt) ? serverPrompt : null,
    decode_tokens_per_sec: decode,
    token_counts: estimated ? "estimated" : "server",
  };
}

/** Turn one failed request into a sample; it is excluded from every timing statistic. */
export function measureFailure(err: { kind: ErrorKind; message: string }): FailedSample {
  return { ok: false, error_kind: err.kind, error_message: err.message };
}

/**
 * Summarize the measured samples. `phase` is the measured wall time: the
 * `performance.now()` timestamps around the measured phase (warmup excluded).
 * Aggregate throughput is total completion tokens over that wall time
 * (PRD S3.3); percentiles cover successful samples only (PRD S3.6).
 */
export function summarize(samples: Sample[], phase: { startMs: number; endMs: number }): RunSummary {
  const okSamples = samples.filter((s): s is RequestSample => s.ok);
  const errors: Partial<Record<ErrorKind, number>> = {};
  for (const sample of samples) {
    if (!sample.ok) errors[sample.error_kind] = (errors[sample.error_kind] ?? 0) + 1;
  }
  const wallMs = phase.endMs - phase.startMs;
  const totalTokens = okSamples.reduce((sum, s) => sum + s.completion_tokens, 0);
  return {
    requests: samples.length,
    ok: okSamples.length,
    failed: samples.length - okSamples.length,
    token_counts: okSamples.some((s) => s.token_counts === "estimated") ? "estimated" : "server",
    ttft_ms: percentiles(nonNull(okSamples.map((s) => s.ttft_ms))),
    ttfc_ms: percentiles(nonNull(okSamples.map((s) => s.ttfc_ms))),
    latency_ms: percentiles(okSamples.map((s) => s.latency_ms)),
    decode_tokens_per_sec: percentiles(nonNull(okSamples.map((s) => s.decode_tokens_per_sec))),
    throughput_tokens_per_sec: okSamples.length > 0 && wallMs > 0 ? totalTokens / (wallMs / 1000) : null,
    errors,
  };
}
