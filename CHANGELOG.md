# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-13

### Added

- `models` command: lists the model ids an OpenAI-compatible endpoint serves (`GET /v1/models`), with `--json` output.
- `run` command: streamed chat-completions benchmark with `--requests`, `--concurrency`, `--warmup`, `--max-tokens`,
  `--timeout`, `--prompt` and `--prompt-file`. The API key is read only from an environment variable
  (`OPENAI_API_KEY` or `--api-key-env NAME`).
- Metrics: TTFT (includes reasoning tokens), TTFC, per-request decode tokens/s, aggregate throughput, p50/p90/p95/p99
  latency percentiles with linear interpolation, and error classes for failed requests. Token counts come from the
  server's `usage` field; runs without usage are marked `token_counts: "estimated"`.
- Reports: `--out` writes `report.json` (schema v1), a GitHub-renderable `report.md` and a self-contained
  `report.html`; `--format` picks a subset; the `report` command re-renders a saved `report.json`; `--save-responses`
  controls whether prompt and response text are stored (off by default).
- Cost: `--price-input` / `--price-output` (USD per 1M tokens) and `--price-per-hour` (USD per hour of hardware) add
  an estimated cost-per-1M-tokens section to the report.

### Changed

- Install from the GitHub release tarball; npm publication pending.
- Follow-ups from the M1 review (issue #11): root-level `--json` is honoured for `models` and `run` instead of being
  silently ignored; `models` gains `--timeout` (10 s default) so the timeout hint names a flag that exists; the 404
  hint suggests checking that the base URL ends in `/v1`; an unknown command or root-level unknown option prints a
  one-line message listing the available commands.
- A streamed chunk carrying both reasoning and content keeps both fragments (one timestamp per chunk), and token
  counts from generated chunks include reasoning tokens, aligned with the decode-rate definition (PRD S3.2, S3.4).
