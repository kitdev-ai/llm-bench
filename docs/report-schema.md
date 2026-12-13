# report.json schema (version 1)

`report.json` is the source of truth for an `llm-bench` run. `report.md` and
`report.html` are views of it, and `llm-bench report <report.json>` re-renders
those views from a saved file. The file is produced by `run --out <dir>` (and
`run --json` prints the same object on stdout). It never contains the API key
or any other secret.

```jsonc
{
  "schema_version": 1,          // this document's version; `report` rejects anything else
  "generated_at": "2026-12-13T12:00:00.000Z", // ISO 8601 UTC, when the run happened
  "config": { ... },            // the run configuration, without secrets
  "environment": { ... },       // where the report was produced
  "samples": [ ... ],           // one entry per measured request, in request order
  "summary": { ... },           // aggregates over the samples
  "cost": { ... }               // present only when a price flag was given (issue #7)
}
```

## config

The knobs the run was made with. No secrets, ever (PRD S2.2): there is no API
key field, and the key is never written to any output.

| field             | type   | meaning                                            |
| ----------------- | ------ | -------------------------------------------------- |
| `base_url`        | string | endpoint base URL, e.g. `http://localhost:8000/v1` |
| `model`           | string | model that was benchmarked                         |
| `requests`        | number | measured requests sent (`--requests`)              |
| `concurrency`     | number | maximum requests in flight (`--concurrency`)       |
| `warmup`          | number | warmup requests excluded from samples (`--warmup`) |
| `max_tokens`      | number | max tokens per request (`--max-tokens`)            |
| `timeout_seconds` | number | per-request timeout (`--timeout`)                  |
| `prompt_source`   | string | `"default"`, `"prompt"` or `"prompt_file"`         |

## environment

| field          | type   | meaning                                 |
| -------------- | ------ | --------------------------------------- |
| `tool_version` | string | llm-bench version that produced the run |
| `node`         | string | Node.js version, e.g. `v24.18.1`        |
| `os`           | string | `process.platform`, e.g. `linux`        |
| `arch`         | string | `process.arch`, e.g. `x64`              |

## samples

One entry per measured request, in request order (warmup requests are not
included). Successful entries:

| field                   | type           | meaning                                                                              |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------ |
| `ok`                    | `true`         | discriminates successful samples                                                     |
| `ttft_ms`               | number \| null | time to the first generated token, reasoning included; null if nothing was generated |
| `ttfc_ms`               | number \| null | time to the first content token; null if no content arrived                          |
| `latency_ms`            | number         | request start to stream end                                                          |
| `completion_tokens`     | number         | from the server's `usage`, or estimated from generated deltas                        |
| `prompt_tokens`         | number \| null | from the server's `usage`; null when the server sent none                            |
| `decode_tokens_per_sec` | number \| null | `(completion_tokens - 1) / (t_last_token - t_first_token)` in tokens/s               |
| `token_counts`          | string         | `"server"` or `"estimated"` (PRD S3.4)                                               |

Failed entries (excluded from every timing statistic, PRD S3.6):

| field           | type    | meaning                                                          |
| --------------- | ------- | ---------------------------------------------------------------- |
| `ok`            | `false` | discriminates failed samples                                     |
| `error_kind`    | string  | `http_4xx`, `http_5xx`, `timeout`, `network`, `malformed_stream` |
| `error_message` | string  | one-line, redacted description of the failure                    |

### Response text (`--save-responses`)

By default samples store lengths only. With `--save-responses`, successful
samples additionally carry:

| field            | type   | meaning                                     |
| ---------------- | ------ | ------------------------------------------- |
| `prompt`         | string | the prompt sent with this request           |
| `response_text`  | string | the response content text                   |
| `reasoning_text` | string | reasoning text; present only when non-empty |

Response text is stored in `report.json` only; the Markdown and HTML reports
never render it, so they stay safe to share.

## summary

| field                       | type           | meaning                                                 |
| --------------------------- | -------------- | ------------------------------------------------------- |
| `requests`                  | number         | measured requests (samples length)                      |
| `ok`                        | number         | successful requests                                     |
| `failed`                    | number         | failed requests                                         |
| `token_counts`              | string         | `"estimated"` when any successful sample lacked usage   |
| `ttft_ms`                   | object \| null | p50/p90/p95/p99 over successful samples; null if none   |
| `ttfc_ms`                   | object \| null | same for time to first content token                    |
| `latency_ms`                | object \| null | same for end-to-end latency                             |
| `decode_tokens_per_sec`     | object \| null | same for per-request decode rate                        |
| `throughput_tokens_per_sec` | number \| null | total completion tokens / measured wall time (PRD S3.3) |
| `errors`                    | object         | failed requests by error kind, e.g. `{"http_5xx": 2}`   |

Each percentile object has `p50`, `p90`, `p95`, `p99` (linear interpolation,
PRD S3.5).

## cost

Present only when at least one price flag was given (`--price-input`,
`--price-output`, `--price-per-hour`); without them there is no cost section
(PRD S5.3). Every figure is an estimate derived from the prices the user
entered — they are labelled as such in the Markdown and HTML reports.

| field                           | type           | meaning                                                        |
| ------------------------------- | -------------- | -------------------------------------------------------------- |
| `basis`                         | string         | `"estimate from the prices you entered"`                       |
| `prices.input_per_1m_usd`       | number         | USD per 1M input tokens, when given                            |
| `prices.output_per_1m_usd`      | number         | USD per 1M output tokens, when given                           |
| `prices.per_hour_usd`           | number         | USD per hour of hardware, when given                           |
| `total_output_tokens`           | number         | completion tokens over successful samples                      |
| `cost_per_request_usd`          | number \| null | mean USD cost per successful request; null when not computable |
| `cost_per_1m_output_tokens_usd` | number \| null | USD per 1M output tokens; null when not computable             |

Formulas (PRD S5):

- token prices: total cost = `(total_input_tokens * price_input + total_output_tokens * price_output) / 1e6`,
  with `cost_per_request_usd = total_cost / ok` and
  `cost_per_1m_output_tokens_usd = total_cost / total_output_tokens * 1e6`.
  The input side needs `prompt_tokens` from the server's `usage`; when any
  successful sample lacks it, the token-price figures are `null`.
- hourly price: `cost_per_1m_output_tokens_usd = price_per_hour / (throughput_tokens_per_sec * 3600) * 1e6`,
  and `cost_per_request_usd = price_per_hour * wall_seconds / (ok * 3600)`.
- when both token prices and an hourly price are given, the token-price figures
  win where they are computable; the hourly figure fills the gaps.
