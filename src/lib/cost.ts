/**
 * Cost estimation (issue #7, PRD S5). Pure arithmetic over the run's samples,
 * with the formulas pinned by unit tests in tests/cost.test.ts:
 *
 * - token prices:  total = (input_tokens * price_input + output_tokens * price_output) / 1e6
 * - hourly price:  cost per 1M output tokens = H / (throughput * 3600) * 1e6
 *
 * Without any price flag there is no cost section at all (PRD S5.3). Every
 * figure is an estimate derived from the prices the user entered, and the
 * section carries that label (`basis`).
 */
import type { RunSummary, RequestSample, Sample } from "./metrics.js";
import type { CostSection } from "./report.js";

export interface PriceFlags {
  /** USD per 1M input tokens. */
  priceInput?: number;
  /** USD per 1M output tokens. */
  priceOutput?: number;
  /** USD per hour of self-hosted hardware. */
  pricePerHour?: number;
}

export function computeCost(
  prices: PriceFlags,
  samples: Sample[],
  summary: RunSummary,
  wallMs: number,
): CostSection | null {
  const hasTokenPrices = prices.priceInput !== undefined || prices.priceOutput !== undefined;
  const hasHourlyPrice = prices.pricePerHour !== undefined;
  if (!hasTokenPrices && !hasHourlyPrice) return null;

  const okSamples = samples.filter((s): s is RequestSample => s.ok);
  const totalOutput = okSamples.reduce((sum, s) => sum + s.completion_tokens, 0);

  const pricesOut: CostSection["prices"] = {};
  if (prices.priceInput !== undefined) pricesOut.input_per_1m_usd = prices.priceInput;
  if (prices.priceOutput !== undefined) pricesOut.output_per_1m_usd = prices.priceOutput;
  if (prices.pricePerHour !== undefined) pricesOut.per_hour_usd = prices.pricePerHour;

  // Token-price figures. The input side needs the server's prompt_tokens; when
  // any successful sample lacks them the token figures stay null and the hourly
  // price (when given) fills the gap.
  let perRequest: number | null = null;
  let per1mOutput: number | null = null;
  if (hasTokenPrices && okSamples.length > 0 && okSamples.every((s) => s.prompt_tokens !== null)) {
    const totalInput = okSamples.reduce((sum, s) => sum + (s.prompt_tokens ?? 0), 0);
    const totalCost = (totalInput * (prices.priceInput ?? 0) + totalOutput * (prices.priceOutput ?? 0)) / 1e6;
    perRequest = totalCost / okSamples.length;
    per1mOutput = totalOutput > 0 ? (totalCost / totalOutput) * 1e6 : null;
  }

  // Hourly figures fill the gaps (PRD S5.2).
  if (hasHourlyPrice) {
    const hourly = prices.pricePerHour ?? 0;
    const throughput = summary.throughput_tokens_per_sec;
    if (per1mOutput === null && throughput !== null && throughput > 0) {
      per1mOutput = (hourly / (throughput * 3600)) * 1e6;
    }
    if (perRequest === null && okSamples.length > 0 && wallMs > 0) {
      perRequest = (hourly * (wallMs / 1000)) / (okSamples.length * 3600);
    }
  }

  return {
    basis: "estimate from the prices you entered",
    prices: pricesOut,
    total_output_tokens: totalOutput,
    cost_per_request_usd: perRequest,
    cost_per_1m_output_tokens_usd: per1mOutput,
  };
}
