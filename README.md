<img src="assets/logo-mark.svg" alt="Kitdev" width="48">

# llm-bench

Benchmark any OpenAI-compatible endpoint. Measured, not guessed.

[![CI](https://github.com/kitdev-ai/llm-bench/actions/workflows/ci.yml/badge.svg)](https://github.com/kitdev-ai/llm-bench/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

`llm-bench` sends streamed chat-completion requests to any endpoint that speaks the OpenAI API and reports
time to first token, decode tokens/s, latency percentiles and optional cost per 1M tokens, as Markdown, JSON and a
single-file HTML report. It talks to vLLM, SGLang, Ollama, LiteLLM, hosted APIs and anything else with a
`/v1/chat/completions` endpoint.

## Install

The npm package is coming soon — it is not published yet. Until then, install from the GitHub release tarball:

```sh
npm install -g https://github.com/kitdev-ai/llm-bench/releases/download/v0.1.0/llm-bench-0.1.0.tgz
```

Node >= 22.12 required. On npm 12, package URLs from hosts other than the registry are blocked by default: if the
install fails with `EALLOWREMOTE`, add `--allow-remote=all`.

Prefer to build from source?

```sh
git clone https://github.com/kitdev-ai/llm-bench.git
cd llm-bench
pnpm install
pnpm build
node dist/cli.js --help
```

## Quick start

Point it at a local endpoint:

- **vLLM**: `vllm serve <model> --port 8000` → base URL `http://localhost:8000/v1`
- **Ollama**: OpenAI-compatible API at `http://localhost:11434/v1`
- **LiteLLM**: proxy at `http://localhost:4000/v1`

```sh
# what does the endpoint serve?
llm-bench models --base-url http://localhost:8000/v1

# benchmark it: 10 measured requests, 1 warmup, concurrency 1
llm-bench run --base-url http://localhost:8000/v1 --model qwen

# heavier load, with reports written to ./bench
llm-bench run --base-url http://localhost:8000/v1 --model qwen --requests 20 --concurrency 4 --out ./bench
```

If the endpoint lists exactly one model, `--model` can be omitted. Hosted endpoints that need a key read it from
`OPENAI_API_KEY` (see [Privacy](#privacy)).

## Commands

### `models`

List the model ids an endpoint serves.

```sh
llm-bench models --base-url http://localhost:8000/v1
llm-bench models --base-url http://localhost:11434/v1 --json
```

| Flag                   | Default          | Description                                                   |
| ---------------------- | ---------------- | ------------------------------------------------------------- |
| `--base-url <url>`     | —                | endpoint base URL, e.g. `http://localhost:8000/v1` (required) |
| `--json`               | off              | print the ids as JSON                                         |
| `--timeout <seconds>`  | 10               | per-request timeout in seconds                                |
| `--api-key-env <name>` | `OPENAI_API_KEY` | name of the env var holding the API key                       |

### `run`

Benchmark an endpoint: TTFT, latency, tokens/s, throughput.

```sh
llm-bench run --base-url http://localhost:8000/v1 --model qwen --requests 20 --concurrency 4 --out ./bench
llm-bench run --base-url http://localhost:4000/v1 --model gpt-4o-mini --requests 50 --concurrency 8 --price-output 0.60
```

| Flag                     | Default                           | Description                                                            |
| ------------------------ | --------------------------------- | ---------------------------------------------------------------------- |
| `--base-url <url>`       | —                                 | endpoint base URL, e.g. `http://localhost:8000/v1` (required)          |
| `--model <name>`         | the only model the endpoint lists | model to benchmark                                                     |
| `--requests <n>`         | 10                                | measured requests to send                                              |
| `--concurrency <n>`      | 1                                 | maximum requests in flight                                             |
| `--warmup <n>`           | 1                                 | warmup requests excluded from samples                                  |
| `--max-tokens <n>`       | 256                               | max tokens per request                                                 |
| `--timeout <seconds>`    | 120                               | per-request timeout                                                    |
| `--prompt <text>`        | built-in default prompt           | prompt text sent with every request                                    |
| `--prompt-file <path>`   | —                                 | file with one prompt per line, used round-robin                        |
| `--json`                 | off                               | print the full result JSON to stdout and nothing else                  |
| `--out <dir>`            | —                                 | write `report.json`, `report.md` and `report.html` into this directory |
| `--format <list>`        | `json,md,html`                    | comma-separated subset of formats for `--out`                          |
| `--save-responses`       | off                               | store prompt and response text in the report samples                   |
| `--price-input <usd>`    | —                                 | USD per 1M input tokens; adds a cost section (estimate)                |
| `--price-output <usd>`   | —                                 | USD per 1M output tokens; adds a cost section (estimate)               |
| `--price-per-hour <usd>` | —                                 | USD per hour of hardware; adds a cost section (estimate)               |
| `--api-key-env <name>`   | `OPENAI_API_KEY`                  | name of the env var holding the API key                                |

### `report`

Re-render a saved `report.json` as Markdown and/or HTML.

```sh
llm-bench report bench/report.json --format md,html --out ./bench-rendered
```

## Metrics

Definitions, exactly as measured:

- **TTFT (time to first token)** — time from request start to the first _generated_ token chunk. Reasoning or
  content; the role-only chunk does not count. For reasoning models this includes the thinking phase.
- **TTFC (time to first content token)** — time from request start to the first _content_ token chunk. Recorded as
  a separate field, so a report can show both when a model thinks before it speaks.
- **Latency** — request start to stream end.
- **Decode tokens/s** — `(completion_tokens - 1) / (t_last_token - t_first_token)`. Reasoning tokens count as
  generated tokens in the token timings and the decode rate.
- **Aggregate throughput** — total completion tokens / wall time of the measured phase.
- **Percentiles** — p50, p90, p95, p99 over TTFT, TTFC, latency and decode rate, computed with linear
  interpolation.
- **Token counts** — taken from the server's `usage` field (requests send `stream_options.include_usage: true`).
  If the server omits usage, generated chunks are counted — reasoning and content alike — and the run is marked
  `token_counts: "estimated"`.
- **Failures** — failed requests (HTTP error, timeout, malformed stream) are counted with their error class and
  excluded from latency stats. A run exits 0 if at least one request succeeded, 1 if all failed.

## Cost

Cost is an estimate from the prices you enter, not a bill. Pass `--price-input` / `--price-output` (USD per 1M
tokens, hosted APIs) or `--price-per-hour` (USD per hour, self-hosted hardware) and the report gains a cost section:
cost per request and cost per 1M output tokens. For self-hosted hardware,
cost per 1M output tokens = `price_per_hour / (aggregate_throughput × 3600) × 1,000,000`. Without price flags the
reports have no cost section.

## Exit codes

| Code | Meaning                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 0    | success — `run`: at least one measured request succeeded                                                |
| 1    | user error — bad flags, unreachable endpoint, 401/404, all requests failed; always with a one-line hint |
| 2    | internal error                                                                                          |

`--help` and `--version` work offline.

## Privacy

- The API key is read only from an environment variable: `OPENAI_API_KEY`, or the variable named by
  `--api-key-env NAME`. There is no `--api-key` flag. The key never appears in stdout, stderr, reports or error
  messages.
- Prompt and response text is stored in `report.json` samples only with `--save-responses`. By default the report
  stores token lengths only.
- No telemetry, and no storage beyond the files you ask for with `--out`.

## Example report

Measured on the kitdev.ai workserver, local vLLM, qwen4-35b FP8. 20 requests at concurrency 4 (1 warmup,
256 max tokens), cost from an entered hardware price of $1.50 per hour:

```sh
llm-bench run --base-url http://localhost:8000/v1 --model qwen4-35b \
  --requests 20 --concurrency 4 --price-per-hour 1.5 --out examples/qwen4-35b --format json,md,html
```

| requests | ok  | failed | token_counts | throughput (tokens/s) |
| -------- | --- | ------ | ------------ | --------------------- |
| 20       | 20  | 0      | server       | 664.7                 |

| metric            | p50    | p90    | p95    | p99    |
| ----------------- | ------ | ------ | ------ | ------ |
| TTFT (ms)         | 73.8   | 90.3   | 116.7  | 123.9  |
| TTFC (ms)         | n/a    | n/a    | n/a    | n/a    |
| latency (ms)      | 1456.5 | 1693.1 | 1732.9 | 1771.3 |
| decode (tokens/s) | 184.7  | 205.7  | 208.2  | 209    |

The full report: [HTML](examples/qwen4-35b/report.html) · [JSON](examples/qwen4-35b/report.json) ·
[Markdown](examples/qwen4-35b/report.md)

---

Made by [kitdev.ai](https://kitdev.ai/?utm_source=llm-bench&utm_medium=readme) · https://kitdev.ai/tools/llm-bench/

Benchmark notes from real hardware every two weeks: [The Bench newsletter](https://kitdev.ai/newsletter/)
