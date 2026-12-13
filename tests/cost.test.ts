/**
 * M5 cost (issue #7, PRD S5): pure arithmetic with pinned values. The formulas
 * come from the PRD, not from the implementation:
 * - token prices: cost = (input_tokens * price_input + output_tokens * price_output) / 1e6
 * - hourly price: cost per 1M output tokens = H / (throughput * 3600) * 1e6
 */
import { describe, expect, it } from "vitest";
import { computeCost } from "../src/lib/cost.js";
import type { RequestSample, Sample } from "../src/lib/metrics.js";
import type { RunSummary } from "../src/lib/metrics.js";

function okSample(overrides: Partial<RequestSample> = {}): RequestSample {
  return {
    ok: true,
    ttft_ms: 100,
    ttfc_ms: 100,
    latency_ms: 200,
    completion_tokens: 50,
    prompt_tokens: 100,
    decode_tokens_per_sec: 20,
    token_counts: "server",
    ...overrides,
  };
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    requests: 2,
    ok: 2,
    failed: 0,
    token_counts: "server",
    ttft_ms: { p50: 100, p90: 100, p95: 100, p99: 100 },
    ttfc_ms: { p50: 100, p90: 100, p95: 100, p99: 100 },
    latency_ms: { p50: 200, p90: 200, p95: 200, p99: 200 },
    decode_tokens_per_sec: { p50: 20, p90: 20, p95: 20, p99: 20 },
    throughput_tokens_per_sec: 100,
    errors: {},
    ...overrides,
  };
}

const TWO_SAMPLES: Sample[] = [okSample(), okSample()];

describe("computeCost: no price flags", () => {
  it("returns null — there is no cost section without price flags (PRD S5.3)", () => {
    expect(computeCost({}, TWO_SAMPLES, summary(), 2000)).toBeNull();
  });
});

describe("computeCost: token prices (PRD S5.1)", () => {
  // 2 requests × (100 input + 50 output) tokens at $3 / $15 per 1M:
  // total = (200*3 + 100*15) / 1e6 = 0.0021; per request = 0.00105;
  // per 1M output = 0.0021 / 100 * 1e6 = 21.
  it("pins cost per request and per 1M output tokens", () => {
    const cost = computeCost({ priceInput: 3, priceOutput: 15 }, TWO_SAMPLES, summary(), 2000);
    expect(cost).not.toBeNull();
    expect(cost?.basis).toBe("estimate from the prices you entered");
    expect(cost?.prices).toEqual({ input_per_1m_usd: 3, output_per_1m_usd: 15 });
    expect(cost?.total_output_tokens).toBe(100);
    expect(cost?.cost_per_request_usd).toBeCloseTo(0.00105, 12);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(21, 10);
  });

  it("only the output price still gives a per-1M figure", () => {
    const cost = computeCost({ priceOutput: 15 }, TWO_SAMPLES, summary(), 2000);
    expect(cost?.cost_per_request_usd).toBeCloseTo(0.00075, 12); // 100*15/1e6 / 2
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(15, 10);
  });

  it("only the input price still gives a per-1M output figure", () => {
    const cost = computeCost({ priceInput: 3 }, TWO_SAMPLES, summary(), 2000);
    // total = 200*3/1e6 = 0.0006; per 1M output = 0.0006/100*1e6 = 6.
    expect(cost?.cost_per_request_usd).toBeCloseTo(0.0003, 12);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(6, 10);
  });

  it("figures are null when prompt tokens are unknown (server sent no usage)", () => {
    const samples: Sample[] = [okSample({ prompt_tokens: null }), okSample({ prompt_tokens: null })];
    const cost = computeCost({ priceInput: 3, priceOutput: 15 }, samples, summary(), 2000);
    expect(cost).not.toBeNull();
    expect(cost?.cost_per_request_usd).toBeNull();
    expect(cost?.cost_per_1m_output_tokens_usd).toBeNull();
    expect(cost?.total_output_tokens).toBe(100);
  });

  it("failed requests contribute nothing", () => {
    const samples: Sample[] = [okSample(), { ok: false, error_kind: "http_5xx", error_message: "boom" }];
    const cost = computeCost(
      { priceInput: 3, priceOutput: 15 },
      samples,
      summary({ ok: 1, requests: 2, failed: 1 }),
      2000,
    );
    // one successful request: 100 in + 50 out at 3/15 -> 0.00105 total, per request 0.00105.
    expect(cost?.total_output_tokens).toBe(50);
    expect(cost?.cost_per_request_usd).toBeCloseTo(0.00105, 12);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(21, 10);
  });

  it("a zero total (no successful requests) yields null figures, not NaN", () => {
    const samples: Sample[] = [{ ok: false, error_kind: "timeout", error_message: "slow" }];
    const cost = computeCost(
      { priceInput: 3, priceOutput: 15 },
      samples,
      summary({ ok: 0, requests: 1, throughput_tokens_per_sec: null }),
      2000,
    );
    expect(cost?.total_output_tokens).toBe(0);
    expect(cost?.cost_per_request_usd).toBeNull();
    expect(cost?.cost_per_1m_output_tokens_usd).toBeNull();
  });
});

describe("computeCost: hourly price (PRD S5.2)", () => {
  // H / (throughput * 3600) * 1e6 with H = 2 and throughput = 100 tok/s:
  // 2 / (100 * 3600) * 1e6 = 5.5555...
  it("pins cost per 1M output tokens from the hourly price", () => {
    const cost = computeCost({ pricePerHour: 2 }, TWO_SAMPLES, summary(), 2000);
    expect(cost?.prices).toEqual({ per_hour_usd: 2 });
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo((2 / (100 * 3600)) * 1e6, 10);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(5.5555555556, 9);
  });

  it("per-request cost from the hourly price spreads the wall time over the successful requests", () => {
    // 2 s wall time, 2 successful requests: 2 USD/h * (2/3600 h) / 2 = 0.000555...
    const cost = computeCost({ pricePerHour: 2 }, TWO_SAMPLES, summary(), 2000);
    expect(cost?.cost_per_request_usd).toBeCloseTo((2 * 2) / (2 * 3600), 12);
  });

  it("hourly per-1M figure is null when there is no throughput", () => {
    const cost = computeCost({ pricePerHour: 2 }, TWO_SAMPLES, summary({ throughput_tokens_per_sec: null }), 2000);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeNull();
    // Per-request cost spreads the wall time over the requests; it needs no throughput.
    expect(cost?.cost_per_request_usd).toBeCloseTo((2 * 2) / (2 * 3600), 12);
  });

  it("token prices win over the hourly price where computable", () => {
    const cost = computeCost({ priceInput: 3, priceOutput: 15, pricePerHour: 2 }, TWO_SAMPLES, summary(), 2000);
    expect(cost?.cost_per_request_usd).toBeCloseTo(0.00105, 12);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(21, 10);
  });

  it("the hourly price fills the gap when input tokens are unknown", () => {
    const samples: Sample[] = [okSample({ prompt_tokens: null }), okSample({ prompt_tokens: null })];
    const cost = computeCost({ priceInput: 3, priceOutput: 15, pricePerHour: 2 }, samples, summary(), 2000);
    expect(cost?.cost_per_request_usd).toBeCloseTo((2 * 2) / (2 * 3600), 12);
    expect(cost?.cost_per_1m_output_tokens_usd).toBeCloseTo((2 / (100 * 3600)) * 1e6, 10);
  });
});
