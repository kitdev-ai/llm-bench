import { describe, expect, it } from "vitest";
import type { StreamChatResult, TokenTiming, Usage } from "../src/lib/client.js";
import {
  measureFailure,
  measureRequest,
  percentile,
  summarize,
  type RequestSample,
  type Sample,
} from "../src/lib/metrics.js";

/** Build a StreamChatResult with pinned timings; firstTokenMs defaults to the first token's ms. */
function result(opts: {
  startMs?: number;
  tokens?: TokenTiming[];
  firstTokenMs?: number | null;
  firstContentMs?: number | null;
  endMs?: number;
  usage?: Usage | null;
}): StreamChatResult {
  const tokens = opts.tokens ?? [];
  const firstTokenMs = opts.firstTokenMs !== undefined ? opts.firstTokenMs : (tokens[0]?.ms ?? null);
  return {
    text: "",
    reasoningText: "",
    usage: opts.usage !== undefined ? opts.usage : null,
    timings: {
      startMs: opts.startMs ?? 0,
      firstTokenMs,
      firstContentMs: opts.firstContentMs ?? null,
      tokens,
      endMs: opts.endMs ?? 0,
    },
  };
}

function tok(kind: TokenTiming["kind"], ms: number, text = "x"): TokenTiming {
  return { kind, text, ms };
}

describe("percentile (linear interpolation, PRD S3.5)", () => {
  it("pins known values for [1,2,3,4]", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBeCloseTo(2.5, 10);
    expect(percentile([1, 2, 3, 4], 90)).toBeCloseTo(3.7, 10);
    expect(percentile([1, 2, 3, 4], 95)).toBeCloseTo(3.85, 10);
    expect(percentile([1, 2, 3, 4], 99)).toBeCloseTo(3.97, 10);
  });

  it("sorts unsorted input", () => {
    expect(percentile([4, 1, 3, 2], 50)).toBeCloseTo(2.5, 10);
    expect(percentile([4, 1, 3, 2], 90)).toBeCloseTo(3.7, 10);
  });

  it("handles a single value and two values", () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([10, 20], 50)).toBeCloseTo(15, 10);
    expect(percentile([10, 20], 90)).toBeCloseTo(19, 10);
    expect(percentile([10, 20], 95)).toBeCloseTo(19.5, 10);
    expect(percentile([10, 20], 99)).toBeCloseTo(19.9, 10);
  });

  it("clamps at the ends: p0 is the min, p100 is the max", () => {
    expect(percentile([1, 2, 3], 0)).toBe(1);
    expect(percentile([1, 2, 3], 100)).toBe(3);
  });

  it("returns null for empty input", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([], 99)).toBeNull();
  });
});

describe("measureRequest (PRD S3.1, S3.2, S3.4)", () => {
  it("computes TTFT, TTFC and latency from pinned timings", () => {
    const sample = measureRequest(
      result({
        startMs: 1000,
        tokens: [tok("content", 1182), tok("content", 1240)],
        firstTokenMs: 1182,
        firstContentMs: 1182,
        endMs: 1240,
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
    );
    expect(sample).toMatchObject({
      ok: true,
      ttft_ms: 182,
      ttfc_ms: 182,
      latency_ms: 240,
      completion_tokens: 2,
      token_counts: "server",
    });
  });

  it("counts the first reasoning token as TTFT and keeps TTFC separate (S3.1)", () => {
    const sample = measureRequest(
      result({
        startMs: 0,
        tokens: [tok("reasoning", 100), tok("reasoning", 150), tok("content", 200), tok("content", 350)],
        firstTokenMs: 100,
        firstContentMs: 200,
        endMs: 350,
        usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
      }),
    );
    expect(sample.ttft_ms).toBe(100);
    expect(sample.ttfc_ms).toBe(200);
    expect(sample.ttfc_ms ?? 0).toBeGreaterThan(sample.ttft_ms ?? 0);
  });

  it("decode tokens/s = (completion_tokens - 1) / (t_last - t_first) in seconds (S3.2)", () => {
    // 11 completion tokens between t=1000 and t=2000 -> 10 tokens / 1 s = 10 tok/s.
    const sample = measureRequest(
      result({
        startMs: 900,
        tokens: [tok("content", 1000), tok("content", 1500), tok("content", 2000)],
        firstTokenMs: 1000,
        firstContentMs: 1000,
        endMs: 2000,
        usage: { prompt_tokens: 5, completion_tokens: 11, total_tokens: 16 },
      }),
    );
    expect(sample.decode_tokens_per_sec).toBeCloseTo(10, 10);
  });

  it("reasoning tokens count in the decode rate via usage (S3.2)", () => {
    // usage.completion_tokens = 6 (2 reasoning + 4 content); first token at 100, last at 350.
    const sample = measureRequest(
      result({
        startMs: 0,
        tokens: [tok("reasoning", 100), tok("reasoning", 150), tok("content", 200), tok("content", 350)],
        firstTokenMs: 100,
        firstContentMs: 200,
        endMs: 350,
        usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
      }),
    );
    // (6 - 1) / ((350 - 100) / 1000) = 5 / 0.25 = 20 tok/s.
    expect(sample.decode_tokens_per_sec).toBeCloseTo(20, 10);
  });

  it("estimates completion tokens from generated deltas when usage is missing (S3.4)", () => {
    const sample = measureRequest(
      result({
        startMs: 0,
        tokens: [tok("reasoning", 10), tok("content", 20), tok("content", 30)],
        firstTokenMs: 10,
        firstContentMs: 20,
        endMs: 30,
        usage: null,
      }),
    );
    expect(sample.completion_tokens).toBe(3); // all generated deltas, reasoning included
    expect(sample.token_counts).toBe("estimated");
    // (3 - 1) / ((30 - 10) / 1000) = 100 tok/s.
    expect(sample.decode_tokens_per_sec).toBeCloseTo(100, 10);
  });

  it("trusts the server usage count over the delta count when both exist", () => {
    const sample = measureRequest(
      result({
        startMs: 0,
        tokens: [tok("content", 10), tok("content", 20)],
        firstTokenMs: 10,
        firstContentMs: 10,
        endMs: 20,
        usage: { prompt_tokens: 5, completion_tokens: 42, total_tokens: 47 },
      }),
    );
    expect(sample.completion_tokens).toBe(42);
    expect(sample.token_counts).toBe("server");
  });

  it("yields null TTFT/TTFC/decode when nothing was generated", () => {
    const sample = measureRequest(result({ startMs: 0, endMs: 50, usage: null }));
    expect(sample.ttft_ms).toBeNull();
    expect(sample.ttfc_ms).toBeNull();
    expect(sample.decode_tokens_per_sec).toBeNull();
    expect(sample.completion_tokens).toBe(0);
    expect(sample.latency_ms).toBe(50);
  });

  it("yields null decode for a single generated token or zero token span", () => {
    const oneToken = measureRequest(
      result({
        tokens: [tok("content", 100)],
        firstTokenMs: 100,
        firstContentMs: 100,
        endMs: 100,
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      }),
    );
    expect(oneToken.decode_tokens_per_sec).toBeNull();

    const sameMs = measureRequest(
      result({
        tokens: [tok("content", 100), tok("content", 100)],
        firstTokenMs: 100,
        firstContentMs: 100,
        endMs: 100,
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
    );
    expect(sameMs.decode_tokens_per_sec).toBeNull();
  });
});

describe("measureFailure", () => {
  it("keeps the error kind and message", () => {
    expect(measureFailure({ kind: "http_5xx", message: "POST ... returned 500" })).toEqual({
      ok: false,
      error_kind: "http_5xx",
      error_message: "POST ... returned 500",
    });
  });
});

describe("summarize (PRD S3.3, S3.5, S3.6)", () => {
  function okSample(overrides: Partial<RequestSample> = {}): RequestSample {
    return {
      ok: true,
      ttft_ms: 100,
      ttfc_ms: 100,
      latency_ms: 200,
      completion_tokens: 4,
      prompt_tokens: 5,
      decode_tokens_per_sec: 20,
      token_counts: "server",
      ...overrides,
    };
  }

  it("counts requests and errors by kind", () => {
    const samples: Sample[] = [
      okSample(),
      okSample(),
      { ok: false, error_kind: "http_5xx", error_message: "boom" },
      { ok: false, error_kind: "http_4xx", error_message: "nope" },
      { ok: false, error_kind: "http_4xx", error_message: "nope" },
    ];
    const summary = summarize(samples, { startMs: 0, endMs: 1000 });
    expect(summary.requests).toBe(5);
    expect(summary.ok).toBe(2);
    expect(summary.failed).toBe(3);
    expect(summary.errors).toEqual({ http_5xx: 1, http_4xx: 2 });
  });

  it("pins percentiles over successful samples only", () => {
    const samples: Sample[] = [
      okSample({ ttft_ms: 100, latency_ms: 1000, decode_tokens_per_sec: 10 }),
      okSample({ ttft_ms: 200, latency_ms: 2000, decode_tokens_per_sec: 20 }),
      okSample({ ttft_ms: 300, latency_ms: 3000, decode_tokens_per_sec: 30 }),
      okSample({ ttft_ms: 400, latency_ms: 4000, decode_tokens_per_sec: 40 }),
      { ok: false, error_kind: "timeout", error_message: "slow" },
    ];
    const summary = summarize(samples, { startMs: 0, endMs: 8000 });
    // [100,200,300,400]: p50=250, p90=370, p95=385, p99=397 (linear interpolation).
    expect(summary.ttft_ms).toEqual({ p50: 250, p90: 370, p95: 385, p99: 397 });
    expect(summary.latency_ms?.p50).toBe(2500);
    expect(summary.decode_tokens_per_sec?.p50).toBe(25);
    expect(summary.ttfc_ms).not.toBeNull();
  });

  it("computes aggregate throughput over the measured wall time (S3.3)", () => {
    const samples: Sample[] = [
      okSample({ completion_tokens: 8 }),
      okSample({ completion_tokens: 8 }),
      { ok: false, error_kind: "network", error_message: "down" },
    ];
    // 16 completion tokens over a 2000 ms measured phase -> 8 tok/s.
    const summary = summarize(samples, { startMs: 500, endMs: 2500 });
    expect(summary.throughput_tokens_per_sec).toBeCloseTo(8, 10);
  });

  it("marks the run estimated when any successful sample lacked usage (S3.4)", () => {
    const mixed = summarize([okSample({ token_counts: "estimated" }), okSample()], { startMs: 0, endMs: 100 });
    expect(mixed.token_counts).toBe("estimated");
    const serverOnly = summarize([okSample(), okSample()], { startMs: 0, endMs: 100 });
    expect(serverOnly.token_counts).toBe("server");
  });

  it("returns nulls when nothing succeeded", () => {
    const summary = summarize([{ ok: false, error_kind: "timeout", error_message: "slow" }], {
      startMs: 0,
      endMs: 100,
    });
    expect(summary.ok).toBe(0);
    expect(summary.failed).toBe(1);
    expect(summary.ttft_ms).toBeNull();
    expect(summary.ttfc_ms).toBeNull();
    expect(summary.latency_ms).toBeNull();
    expect(summary.decode_tokens_per_sec).toBeNull();
    expect(summary.throughput_tokens_per_sec).toBeNull();
    expect(summary.errors).toEqual({ timeout: 1 });
  });

  it("handles an empty sample list", () => {
    const summary = summarize([], { startMs: 0, endMs: 0 });
    expect(summary).toMatchObject({ requests: 0, ok: 0, failed: 0 });
    expect(summary.errors).toEqual({});
    expect(summary.throughput_tokens_per_sec).toBeNull();
  });
});
