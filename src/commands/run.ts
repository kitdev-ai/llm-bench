/**
 * `llm-bench run`: the load generator (PRD S1) with metrics (PRD S3).
 *
 * Sends streamed chat completions to an OpenAI-compatible endpoint with at most
 * `--concurrency` requests in flight, keeps `--warmup` requests out of the
 * samples, and prints either the human summary (PRD section 4) or one JSON
 * object on stdout (`--json`). The exit code is 0 when at least one measured
 * request succeeded and 1 when all failed (PRD S3.6).
 */
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { resolveApiKey } from "../lib/auth.js";
import { listModels, streamChat, type ChatMessage } from "../lib/client.js";
import { computeCost } from "../lib/cost.js";
import { LlmBenchError } from "../lib/errors.js";
import { fmtUsd } from "../lib/format.js";
import type { Io } from "../lib/io.js";
import { measureFailure, measureRequest, summarize, type RunSummary, type Sample } from "../lib/metrics.js";
import { NAME, VERSION } from "../lib/meta.js";
import { buildReport, parseFormats, writeReports, type CostSection, type ReportConfig } from "../lib/report.js";

export interface RunOptions {
  baseUrl?: string;
  model?: string;
  requests?: number;
  concurrency?: number;
  warmup?: number;
  maxTokens?: number;
  /** Per-request timeout in seconds. */
  timeout?: number;
  prompt?: string;
  promptFile?: string;
  json?: boolean;
  apiKeyEnv?: string;
  /** Write report.json/md/html into this directory (created if needed). */
  out?: string;
  /** Comma-separated subset of json, md, html for --out; default all three. */
  format?: string;
  /** Store prompt and response text in the samples (PRD section 6); off by default. */
  saveResponses?: boolean;
  /** USD per 1M input tokens (PRD S5.1). */
  priceInput?: number;
  /** USD per 1M output tokens (PRD S5.1). */
  priceOutput?: number;
  /** USD per hour of self-hosted hardware (PRD S5.2). */
  pricePerHour?: number;
}

const DEFAULT_REQUESTS = 10;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_WARMUP = 1;
const DEFAULT_MAX_TOKENS = 256;
const DEFAULT_TIMEOUT_S = 120;
/** Model auto-detection must not hang on a black-hole endpoint (same bound as the models command). */
const MODEL_LIST_TIMEOUT_MS = 60_000;
const PROGRESS_WIDTH = 20;
const DEFAULT_PROMPT = "Write a haiku about the sea.";

type PromptSource = "default" | "prompt" | "prompt_file";

/** `llm-bench run ...`: benchmark an endpoint. Returns the process exit code. */
export async function run(opts: RunOptions, io: Io): Promise<number> {
  // Flag validation first: no output, no network for bad input (PRD S7).
  const baseUrl = opts.baseUrl;
  if (baseUrl === undefined || baseUrl === "") {
    return flagError(io, "pass --base-url, e.g. --base-url http://localhost:8000/v1");
  }
  const requests = opts.requests ?? DEFAULT_REQUESTS;
  if (!isPositiveInt(requests)) return flagError(io, "--requests must be an integer >= 1");
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  if (!isPositiveInt(concurrency)) return flagError(io, "--concurrency must be an integer >= 1");
  const warmup = opts.warmup ?? DEFAULT_WARMUP;
  if (!isNonNegativeInt(warmup)) return flagError(io, "--warmup must be an integer >= 0");
  const maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (!isPositiveInt(maxTokens)) return flagError(io, "--max-tokens must be an integer >= 1");
  const timeoutS = opts.timeout ?? DEFAULT_TIMEOUT_S;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) return flagError(io, "--timeout must be seconds > 0");
  if (opts.out !== undefined && opts.out === "") return flagError(io, "pass --out <dir>, e.g. --out ./bench");
  const formats = parseFormats(opts.format);
  if ("error" in formats) return flagError(io, formats.error);
  for (const [flag, value] of [
    ["--price-input", opts.priceInput],
    ["--price-output", opts.priceOutput],
    ["--price-per-hour", opts.pricePerHour],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      return flagError(io, `${flag} must be a number >= 0 (USD)`);
    }
  }

  const prompts = loadPrompts(opts, io);
  if (prompts === null) return 1; // loadPrompts already printed the one-line hint

  const auth = resolveApiKey(io.env, opts.apiKeyEnv);
  if (!auth.ok) {
    io.stderr(`${NAME}: ${auth.message}\n`);
    return 1;
  }
  const apiKey = auth.apiKey;

  const model = await resolveModel(opts, baseUrl, apiKey, io);
  if (model === null) return 1; // resolveModel already printed the one-line hint

  if (!opts.json) {
    const warmupPart = warmup > 0 ? ` (+${String(warmup)} warmup)` : "";
    io.stdout(
      `${NAME} ${VERSION}  model=${model}  requests=${String(requests)}${warmupPart}` +
        `  concurrency=${String(concurrency)}  max_tokens=${String(maxTokens)}\n`,
    );
  }

  const streamOpts = {
    baseUrl,
    model,
    maxTokens,
    timeoutMs: timeoutS * 1000,
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
  const promptFor = (index: number): string => prompts.list[index % prompts.list.length] ?? DEFAULT_PROMPT;
  const messageFor = (index: number): ChatMessage[] => [{ role: "user", content: promptFor(index) }];

  // Warmup runs first under the same concurrency cap; its results are dropped.
  if (warmup > 0) {
    await runPool(warmup, concurrency, async (index) => {
      try {
        await streamChat({ ...streamOpts, messages: messageFor(index) });
      } catch {
        /* warmup results are discarded; measured requests decide the exit code */
      }
    });
  }

  // Measured phase: the wall time around it is the throughput denominator.
  const results: Array<{ index: number; sample: Sample }> = [];
  let done = 0;
  let okCount = 0;
  let failCount = 0;
  let firstError: LlmBenchError | undefined;
  const progress = opts.json !== true && io.stderrIsTty === true;
  const phaseStart = performance.now();
  await runPool(requests, concurrency, async (index) => {
    try {
      const stream = await streamChat({ ...streamOpts, messages: messageFor(index) });
      const sample = measureRequest(stream);
      // Response text is stored only with --save-responses (PRD section 6).
      if (opts.saveResponses === true) {
        sample.prompt = promptFor(index);
        sample.response_text = stream.text;
        if (stream.reasoningText !== "") sample.reasoning_text = stream.reasoningText;
      }
      results.push({ index, sample });
      okCount += 1;
    } catch (err) {
      if (!(err instanceof LlmBenchError)) throw err; // internal error: exit 2 via the CLI catch-all
      firstError ??= err;
      results.push({ index, sample: measureFailure({ kind: err.kind, message: err.message }) });
      failCount += 1;
    }
    done += 1;
    if (progress) writeProgress(io, done, okCount, failCount, requests, done === requests);
  });
  const phaseEnd = performance.now();

  results.sort((a, b) => a.index - b.index); // samples in request order, not completion order
  const samples = results.map((r) => r.sample);
  const summary = summarize(samples, { startMs: phaseStart, endMs: phaseEnd });

  const config: ReportConfig = {
    base_url: baseUrl,
    model,
    requests,
    concurrency,
    warmup,
    max_tokens: maxTokens,
    timeout_seconds: timeoutS,
    prompt_source: prompts.source,
  };
  const cost = computeCost(
    {
      ...(opts.priceInput !== undefined ? { priceInput: opts.priceInput } : {}),
      ...(opts.priceOutput !== undefined ? { priceOutput: opts.priceOutput } : {}),
      ...(opts.pricePerHour !== undefined ? { pricePerHour: opts.pricePerHour } : {}),
    },
    samples,
    summary,
    phaseEnd - phaseStart,
  );
  const report = buildReport({ config, samples, summary, cost });

  if (opts.json === true) {
    io.stdout(`${JSON.stringify(report)}\n`);
  } else {
    printHuman(io, summary, cost);
  }

  if (opts.out !== undefined) {
    try {
      const written = writeReports(resolve(io.cwd, opts.out), formats.formats, report);
      if (opts.json !== true) io.stdout(`Wrote ${written.join(", ")}\n`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return flagError(io, `cannot write reports to ${opts.out}: ${message.replace(/\s+/g, " ")}`);
    }
  }

  if (summary.ok === 0) {
    // PRD S3.6/S7: exit 1 with a one-line hint when nothing succeeded.
    const kind = firstError !== undefined ? ` (${firstError.kind})` : "";
    io.stderr(`${NAME}: all ${String(summary.failed)} requests failed${kind} — ${firstError?.hint ?? "see errors"}\n`);
    return 1;
  }
  return 0;
}

function flagError(io: Io, message: string): 1 {
  io.stderr(`${NAME}: ${message}\n`);
  return 1;
}

function isPositiveInt(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function loadPrompts(opts: RunOptions, io: Io): { list: string[]; source: PromptSource } | null {
  if (opts.prompt !== undefined) {
    if (opts.prompt === "") {
      flagError(io, "--prompt must not be empty");
      return null;
    }
    return { list: [opts.prompt], source: "prompt" };
  }
  if (opts.promptFile !== undefined) {
    const path = isAbsolute(opts.promptFile) ? opts.promptFile : resolve(io.cwd, opts.promptFile);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      flagError(io, `cannot read --prompt-file ${opts.promptFile}`);
      return null;
    }
    const list = text.split(/\r?\n/).filter((line) => line !== "");
    if (list.length === 0) {
      flagError(io, `--prompt-file ${opts.promptFile} contains no prompts`);
      return null;
    }
    return { list, source: "prompt_file" };
  }
  return { list: [DEFAULT_PROMPT], source: "default" };
}

/** The model to benchmark: `--model`, or the endpoint's only model when omitted (PRD S6.2). */
async function resolveModel(
  opts: RunOptions,
  baseUrl: string,
  apiKey: string | undefined,
  io: Io,
): Promise<string | null> {
  if (opts.model !== undefined && opts.model !== "") return opts.model;
  try {
    const ids = await listModels({
      baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      timeoutMs: MODEL_LIST_TIMEOUT_MS,
    });
    if (ids.length === 1) return ids[0] ?? null;
    if (ids.length === 0) {
      flagError(io, "the endpoint listed no models; pass --model NAME");
      return null;
    }
    flagError(io, `the endpoint listed ${String(ids.length)} models; pass --model NAME`);
    return null;
  } catch (err) {
    if (err instanceof LlmBenchError) {
      io.stderr(`${NAME}: ${err.hint}\n`);
      return null;
    }
    throw err; // internal error: exit 2 via the CLI catch-all
  }
}

/** Run `worker` for indices 0..total-1 with at most `concurrency` calls in flight. */
async function runPool(total: number, concurrency: number, worker: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, total) }, () => {
    const loop = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= total) return;
        await worker(index);
      }
    };
    return loop();
  });
  await Promise.all(runners);
}

function writeProgress(io: Io, done: number, ok: number, failed: number, total: number, final: boolean): void {
  const filled = Math.round((PROGRESS_WIDTH * done) / total);
  const bar = "#".repeat(filled) + "-".repeat(PROGRESS_WIDTH - filled);
  const line = `\r[${bar}] ${String(done)}/${String(total)}  ok=${String(ok)} failed=${String(failed)}`;
  io.stderr(final ? `${line}\n` : line);
}

/** The human summary: PRD section 4, plus the cost line when price flags were given (PRD S5). */
function printHuman(io: Io, summary: RunSummary, cost: CostSection | null): void {
  io.stdout("\n");
  if (summary.ok > 0) {
    const {
      ttft_ms: ttft,
      latency_ms: latency,
      decode_tokens_per_sec: decode,
      throughput_tokens_per_sec: throughput,
    } = summary;
    const col = (value: string): string => value.padStart(9);
    io.stdout(`${" ".repeat(9)}${"  p50".padStart(9)}${"  p95".padStart(9)}${"  p99".padStart(9)}\n`);
    io.stdout(
      `TTFT${" ".repeat(5)}${col(formatMs(ttft?.p50 ?? null))}${col(formatMs(ttft?.p95 ?? null))}${col(formatMs(ttft?.p99 ?? null))}\n`,
    );
    io.stdout(
      `Latency${" ".repeat(2)}${col(formatMs(latency?.p50 ?? null))}${col(formatMs(latency?.p95 ?? null))}${col(formatMs(latency?.p99 ?? null))}\n`,
    );
    const decodePart = decode !== null ? `${String(Math.round(decode.p50))} tok/s` : "n/a";
    const throughputPart = throughput !== null ? `${String(Math.round(throughput))} tok/s` : "n/a";
    io.stdout(`Decode${" ".repeat(3)}${decodePart} (p50)   Throughput ${throughputPart} (aggregate)\n`);
    if (cost !== null) io.stdout(costLine(cost));
    if (summary.failed > 0) io.stdout(`${errorLine(summary)}\n`);
  } else {
    io.stdout(`Requests${" ".repeat(1)}${String(summary.ok)} ok / ${String(summary.failed)} failed\n`);
    if (cost !== null) io.stdout(costLine(cost));
    io.stdout(`${errorLine(summary)}\n`);
  }
}

/** One labelled line: every cost figure says it is an estimate from the entered prices. */
function costLine(cost: CostSection): string {
  return (
    `Cost${" ".repeat(3)}` +
    `${fmtUsd(cost.cost_per_request_usd)} per request · ${fmtUsd(cost.cost_per_1m_output_tokens_usd)} per 1M output tokens` +
    ` (estimate from the prices you entered)\n`
  );
}

function errorLine(summary: RunSummary): string {
  const parts = Object.entries(summary.errors).map(([kind, count]) => `${kind}: ${String(count)}`);
  return `${"Errors".padEnd(9)}${parts.join("  ")}`;
}

function formatMs(ms: number | null): string {
  if (ms === null) return "n/a";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${String(Math.round(ms))} ms`;
}
