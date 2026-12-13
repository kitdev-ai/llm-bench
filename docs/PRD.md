# PRD: llm-bench

Status: **draft, awaiting human approval** (factory stage `spec`). Template: `node-cli-npm`. Publish target: npm.

## 1. Summary

`llm-bench` is a command-line tool that benchmarks any OpenAI-compatible endpoint (OpenAI, OpenRouter, vLLM, SGLang,
llama.cpp, Ollama, local servers) and writes a report you can share.

- **User**: engineers who self-host or buy LLM inference and need comparable numbers: "how fast is this model on this
  box / provider, and what does it cost?"
- **One job**: point it at a base URL and a model, get tokens/s, time to first token (TTFT), latency percentiles and
  optional cost per 1M tokens, in Markdown, JSON and a single-file HTML report.

## 2. Goals and non-goals

Goals (v0.1):

- One command, sensible defaults, works against any `/v1/chat/completions` endpoint with streaming.
- Correct, documented metrics: TTFT, end-to-end latency, per-request decode tokens/s, aggregate throughput,
  p50/p90/p95/p99, error rate.
- Controlled load: number of requests, concurrency, warmup, max tokens, prompt source.
- Reports: JSON (versioned schema, the source of truth), Markdown, self-contained HTML (no network assets).
- Optional cost per 1M tokens from per-token prices or an hourly hardware price.

Non-goals (v0.1): non-OpenAI APIs (Anthropic, Gemini native), embeddings/images/audio, quality or accuracy evals,
GPU/system metrics, a hosted dashboard or result upload, comparing multiple runs in one report (later), a config file
(later), the legacy `/v1/completions` endpoint (later milestone), tokenizer-exact token counting (we trust the
server's `usage`).

## 3. User stories and acceptance criteria

Every check runs against the fake OpenAI-compatible server in `tests/` unless it says "real endpoint". Priority in
brackets.

**S1. Run a benchmark** [must]

1. `llm-bench run --base-url http://localhost:8000/v1 --model m` sends 10 streamed chat requests (default),
   concurrency 1, 1 warmup request excluded from stats, and exits 0.
2. Human output prints a summary table: requests ok/failed, TTFT p50/p95, latency p50/p95, decode tokens/s p50,
   aggregate output tokens/s.
3. `--requests N --concurrency C --warmup W --max-tokens T` are honoured; at most C requests are in flight at once.
4. `--prompt "<text>"` or `--prompt-file <path>` (one prompt per line, used round-robin); a built-in default prompt
   otherwise.
5. `--json` prints the full result JSON (S4 schema) to stdout and nothing else.

**S2. Authenticate safely** [must]

1. The API key is read from `OPENAI_API_KEY`, or from the env var named by `--api-key-env NAME`. There is no
   `--api-key` flag.
2. The key never appears in stdout, stderr, reports or error messages (test: a run with a known key, grep all outputs).
3. Works with no key (local servers that do not need one).

**S3. Measure correctly** [must]

1. TTFT = time from request start to the first _generated_ token chunk (reasoning or content; not the role-only chunk). TTFC — time to first content token — is recorded as a separate field. (Resolved 2026-12-13: reasoning models think before they speak; the headline TTFT counts reasoning tokens and TTFC marks the start of content, so reports can show both.)
2. Latency = request start to stream end. Decode tokens/s = `(completion_tokens - 1) / (t_last_token - t_first_token)`; reasoning tokens count as generated tokens in the token timings and the decode rate (resolved 2026-12-13). The client keeps reasoning text separate from content text.
3. Aggregate throughput = total completion tokens / wall time of the measured phase.
4. Token counts come from `usage` (requests send `stream_options.include_usage: true`); if the server omits usage,
   count generated chunks — reasoning and content alike, per S3.2 — and mark the run `token_counts: "estimated"`.
5. Percentiles use linear interpolation; unit tests pin values for known inputs.
6. Failed requests (HTTP error, timeout `--timeout`, malformed stream) are counted with their error class and excluded
   from latency stats; the run exits 0 if at least one request succeeded, 1 if all failed.

**S4. Reports** [must]

1. `--out <dir>` writes `report.json`, `report.md` and `report.html`; `--format json,md,html` picks a subset.
2. `report.json` has `schema_version: 1`, the run config (minus secrets), environment (tool version, Node version,
   OS), per-request samples, and the summary.
3. `report.md` renders in GitHub: config table, summary table, percentile table.
4. `report.html` is one file with inline CSS and inline SVG charts (latency histogram, TTFT per request); it makes no
   network requests (test: no `http` URLs in `src`/`href` attributes).
5. `llm-bench report <report.json> --format html,md --out <dir>` re-renders from a saved JSON.

**S5. Cost** [should]

1. `--price-input X --price-output Y` (USD per 1M tokens) adds cost per request and cost per 1M output tokens.
2. `--price-per-hour H` (self-hosted hardware) adds cost per 1M output tokens = `H / (throughput * 3600) * 1e6`.
3. Without price flags, reports have no cost section.

**S6. Discover models** [should]

1. `llm-bench models --base-url URL` lists `/v1/models` ids; `--json` prints them as JSON.
2. If `--model` is omitted from `run` and the endpoint lists exactly one model, it is used; otherwise exit 1 with a
   hint to pass `--model`.

**S7. Errors and help** [must]

1. Bad flags, unreachable endpoint, 401/404 → exit 1 with a one-line hint (e.g. "check --base-url ends with /v1").
2. Internal errors → exit 2. `--help` and `--version` work offline.

## 4. UX

```text
$ llm-bench run --base-url http://localhost:8000/v1 --model qwen --requests 20 --concurrency 4 --out ./bench
llm-bench 0.1.0  model=qwen  requests=20 (+1 warmup)  concurrency=4  max_tokens=256
[####################] 20/20  ok=20 failed=0

           p50      p95      p99
TTFT     182 ms   240 ms   251 ms
Latency  4.1 s    4.6 s    4.7 s
Decode   61 tok/s (p50)   Throughput 228 tok/s (aggregate)
Wrote bench/report.json, bench/report.md, bench/report.html
```

Progress goes to stderr (hidden when not a TTY or with `--json`). Commands: `run`, `report`, `models`.

## 5. Data and integrations

- HTTP: `POST {base}/chat/completions` (stream, SSE), `GET {base}/models`. Node's built-in `fetch`; no SDK dependency.
- Timing: `performance.now()`. No storage beyond the files the user asks for. No telemetry.

## 6. Non-functional

- Client overhead per streamed chunk under 1 ms; the tool must not be the bottleneck at concurrency 64.
- Node >= 22.12.0. Runtime dependencies: `commander` only, unless a PR justifies another.
- Privacy: prompts and responses are kept only in `report.json` samples when `--save-responses` is set; default
  stores lengths only (settled default, 2026-12-13).

## 7. Stack

`node-cli-npm` template (TypeScript strict, tsup, vitest, ESLint, Prettier, pnpm). Additions: none planned. Charts are
hand-written SVG to keep the HTML report dependency-free.

## 8. Release plan

- License: MIT (settled by the owner, 2026-12-13).
- v0.1.0 on npm as unscoped `llm-bench` (name free on 2026-12-13; confirmed unscoped 2026-12-13). `next` tag for
  prereleases; `latest` needs human approval.
- Repo goes public at the first release.
- The human provides: the npm account, the npm trusted publisher for `release.yml` (no token stored), and the `npm`
  GitHub environment. The package name is settled: unscoped `llm-bench`.

## 9. Milestones (v0.1)

| #   | Milestone                                                                                  | Stories              |
| --- | ------------------------------------------------------------------------------------------ | -------------------- |
| M0  | Scaffold: CLI skeleton, CI, fake OpenAI server for tests                                   | —                    |
| M1  | Streaming client: SSE parsing, timing, usage, auth, errors, `models`                       | S2, S6, S7 (partial) |
| M2  | `run` command: load generator (requests, concurrency, warmup, prompts, timeout)            | S1                   |
| M3  | Metrics: TTFT, latency, decode tokens/s, throughput, percentiles, error classes            | S3                   |
| M4  | Reports: JSON schema v1, Markdown, self-contained HTML, `report` re-render                 | S4                   |
| M5  | Cost per 1M tokens                                                                         | S5                   |
| M6  | Release readiness: README, end-to-end test vs a real endpoint, `npm pack` check, CHANGELOG | S7                   |

Later milestone (post-v0.1, settled 2026-12-13): support for the legacy `/v1/completions` endpoint. v0.1 is chat
completions only.

## 10. Decisions (settled by the owner, 2026-12-13)

The former open questions are settled; none remain open.

1. **License: MIT** (see `LICENSE`).
2. **npm name: unscoped `llm-bench`.**
3. **Response text is not saved by default.** `--save-responses` turns it on; the default stores lengths only
   (section 6).
4. **Legacy `/v1/completions` is not in v0.1** — chat completions only; it is noted as a later milestone
   (section 9).
