# llm-bench report

- **Model:** `qwen4-35b`
- **Endpoint:** `http://127.0.0.1:8000/v1`
- **Generated:** 2026-12-13T14:25:03.150Z
- **Tool:** llm-bench 0.1.0 (node v24.18.1, linux x64)

## Config

| setting | value |
| --- | --- |
| base_url | `http://127.0.0.1:8000/v1` |
| model | `qwen4-35b` |
| requests | 20 |
| concurrency | 4 |
| warmup | 1 |
| max_tokens | 256 |
| timeout_seconds | 120 |
| prompt_source | default |

## Summary

| requests | ok | failed | token_counts | throughput (tokens/s) |
| --- | --- | --- | --- | --- |
| 20 | 20 | 0 | server | 664.7 |

## Cost

All figures are estimates from the prices you entered.

| figure | value |
| --- | --- |
| Cost per request | $0.00016 (estimate from the prices you entered) |
| Cost per 1M output tokens | $0.626855 (estimate from the prices you entered) |
| Prices | $1.5 per hour |
| Total output tokens | 5120 |

## Percentiles

| metric | p50 | p90 | p95 | p99 |
| --- | --- | --- | --- | --- |
| TTFT (ms) | 73.8 | 90.3 | 116.7 | 123.9 |
| TTFC (ms) | n/a | n/a | n/a | n/a |
| latency (ms) | 1456.5 | 1693.1 | 1732.9 | 1771.3 |
| decode (tokens/s) | 184.7 | 205.7 | 208.2 | 209 |

## Samples

| # | status | TTFT (ms) | TTFC (ms) | latency (ms) | completion tokens | prompt tokens | decode (tokens/s) | error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ok | 87.4 | n/a | 1474.8 | 256 | 30 | 183.8 | |
| 2 | ok | 84.7 | n/a | 1310 | 256 | 30 | 208.1 | |
| 3 | ok | 86.9 | n/a | 1730.3 | 256 | 30 | 155.2 | |
| 4 | ok | 86.5 | n/a | 1391.8 | 256 | 30 | 195.4 | |
| 5 | ok | 72.1 | n/a | 1322.5 | 256 | 30 | 204 | |
| 6 | ok | 72.1 | n/a | 1689 | 256 | 30 | 157.7 | |
| 7 | ok | 71.2 | n/a | 1687.2 | 256 | 30 | 157.8 | |
| 8 | ok | 69.2 | n/a | 1443 | 256 | 30 | 185.6 | |
| 9 | ok | 75.4 | n/a | 1636.2 | 256 | 30 | 163.4 | |
| 10 | ok | 70.3 | n/a | 1439.3 | 256 | 30 | 186.3 | |
| 11 | ok | 125.7 | n/a | 1513.5 | 256 | 30 | 183.7 | |
| 12 | ok | 116.3 | n/a | 1429.1 | 256 | 30 | 194.3 | |
| 13 | ok | 71.4 | n/a | 1376.3 | 256 | 30 | 195.4 | |
| 14 | ok | 71.6 | n/a | 1780.9 | 256 | 30 | 149.2 | |
| 15 | ok | 75.2 | n/a | 1547.5 | 256 | 30 | 173.2 | |
| 16 | ok | 69.5 | n/a | 1288.7 | 256 | 30 | 209.2 | |
| 17 | ok | 73.2 | n/a | 1549 | 256 | 30 | 172.8 | |
| 18 | ok | 72.8 | n/a | 1470 | 256 | 30 | 182.5 | |
| 19 | ok | 76.2 | n/a | 1317.5 | 256 | 30 | 205.5 | |
| 20 | ok | 74.5 | n/a | 1400.5 | 256 | 30 | 192.3 | |

---

Made by [kitdev.ai](https://kitdev.ai/?utm_source=llm-bench&utm_medium=report) · https://kitdev.ai/tools/llm-bench/

