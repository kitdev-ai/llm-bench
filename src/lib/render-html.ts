/**
 * The HTML report (PRD S4.4): one self-contained file — inline CSS, inline SVG
 * charts (latency histogram, TTFT per request), no scripts, no external
 * assets, no network requests. Charts are hand-written SVG (PRD section 7);
 * every user- or server-controlled string is HTML-escaped before interpolation.
 */
import type { CostSection, ReportJson } from "./report.js";
import { errorEntries } from "./report.js";
import type { Sample } from "./metrics.js";
import { FOOTER_LINK_URL, FOOTER_TOOLS_URL, LOGO_SVG } from "./brand.js";
import { fmtAxis, fmtNum, fmtUsd, numText, toFiniteNumber } from "./format.js";

const COST_LABEL = "estimate from the prices you entered";

/**
 * A numeric field from (possibly crafted) input JSON, in a mono cell: coerced
 * with Number()/Number.isFinite by numText, "n/a" when not a finite number.
 */
function numCell(value: unknown): string {
  return `<span class="mono">${numText(value)}</span>`;
}

/** A string field from (possibly crafted) input JSON: String() then HTML-escape; missing values render empty. */
function strCell(value: unknown): string {
  return escapeHtml(value === null || value === undefined ? "" : String(value));
}

export function renderHtml(report: ReportJson): string {
  const { config, environment, summary, samples } = report;
  // Charts consume coerced, finite numbers only: crafted input drops out.
  const latencies = samples.flatMap((s) => {
    const ms = s.ok ? toFiniteNumber(s.latency_ms) : null;
    return ms === null ? [] : [ms];
  });
  const body = [
    header(config, environment, report),
    section("Config", configTable(config)),
    section("Summary", summaryTable(summary)),
    report.cost !== undefined && report.cost !== null ? section("Cost", costTable(report.cost)) : "",
    section("Percentiles", percentileTable(summary)),
    summary.failed > 0 ? section("Errors", errorTable(summary)) : "",
    section("Latency distribution (ms)", histogram(latencies)),
    section("Time to first token (ms)", ttftChart(samples)),
    section("Samples", samplesTable(samples)),
  ]
    .filter((part) => part !== "")
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>llm-bench report — ${strCell(config.model)}</title>
<style>
${CSS}
</style>
</head>
<body>
<main>
${body}
</main>
<footer>
<span class="logo">${LOGO_SVG}</span>
<span>Made by <a href="${FOOTER_LINK_URL}">kitdev.ai</a> · ${escapeHtml(FOOTER_TOOLS_URL)}</span>
</footer>
</body>
</html>
`;
}

function section(title: string, content: string): string {
  return `<section>\n<h2>${escapeHtml(title)}</h2>\n${content}\n</section>`;
}

function header(config: ReportJson["config"], environment: ReportJson["environment"], report: ReportJson): string {
  return `<header>
<h1>llm-bench report</h1>
<p class="meta">model <code>${strCell(config.model)}</code> · endpoint <code>${strCell(config.base_url)}</code></p>
<p class="meta">generated <span class="mono">${strCell(report.generated_at)}</span> · llm-bench ${strCell(environment.tool_version)} · node ${strCell(environment.node)} · ${strCell(environment.os)} ${strCell(environment.arch)}</p>
</header>`;
}

function configTable(config: ReportJson["config"]): string {
  const rows: Array<[string, string]> = [
    ["base_url", strCell(config.base_url)],
    ["model", strCell(config.model)],
    ["requests", numCell(config.requests)],
    ["concurrency", numCell(config.concurrency)],
    ["warmup", numCell(config.warmup)],
    ["max_tokens", numCell(config.max_tokens)],
    ["timeout_seconds", numCell(config.timeout_seconds)],
    ["prompt_source", strCell(config.prompt_source)],
  ];
  return table(["setting", "value"], rows);
}

function summaryTable(summary: ReportJson["summary"]): string {
  return table(
    ["requests", "ok", "failed", "token_counts", "throughput (tokens/s)"],
    [
      [
        numCell(summary.requests),
        numCell(summary.ok),
        numCell(summary.failed),
        strCell(summary.token_counts),
        `<span class="mono">${fmtNum(summary.throughput_tokens_per_sec)}</span>`,
      ],
    ],
  );
}

function percentileTable(summary: ReportJson["summary"]): string {
  const row = (label: string, p: unknown): string[] => {
    const percentiles = p !== null && typeof p === "object" ? (p as Record<string, unknown>) : null;
    return percentiles === null
      ? [label, "n/a", "n/a", "n/a", "n/a"]
      : [label, ...["p50", "p90", "p95", "p99"].map((key) => `<span class="mono">${fmtNum(percentiles[key])}</span>`)];
  };
  return table(
    ["metric", "p50", "p90", "p95", "p99"],
    [
      row("TTFT (ms)", summary.ttft_ms),
      row("TTFC (ms)", summary.ttfc_ms),
      row("latency (ms)", summary.latency_ms),
      row("decode (tokens/s)", summary.decode_tokens_per_sec),
    ],
  );
}

function errorTable(summary: ReportJson["summary"]): string {
  return table(
    ["error kind", "count"],
    errorEntries(summary.errors).map(([kind, count]) => [strCell(kind), numCell(count)]),
  );
}

function costTable(cost: CostSection): string {
  const rows: string[][] = [
    ["Cost per request", usdCell(cost.cost_per_request_usd), COST_LABEL],
    ["Cost per 1M output tokens", usdCell(cost.cost_per_1m_output_tokens_usd), COST_LABEL],
    ["Prices", strCell(pricesText(cost.prices)), ""],
    ["Total output tokens", numCell(cost.total_output_tokens), ""],
  ];
  return `<p class="basis">All figures are ${COST_LABEL}.</p>\n${table(["figure", "value", "basis"], rows)}`;
}

function usdCell(value: unknown): string {
  return `<span class="mono">${fmtUsd(value)}</span>`;
}

function pricesText(prices: unknown): string {
  const p = prices !== null && typeof prices === "object" ? (prices as CostSection["prices"]) : {};
  const parts: string[] = [];
  if (p.input_per_1m_usd !== undefined) parts.push(`${fmtUsd(p.input_per_1m_usd)} per 1M input tokens`);
  if (p.output_per_1m_usd !== undefined) parts.push(`${fmtUsd(p.output_per_1m_usd)} per 1M output tokens`);
  if (p.per_hour_usd !== undefined) parts.push(`${fmtUsd(p.per_hour_usd)} per hour`);
  return parts.join(", ");
}

function samplesTable(samples: Sample[]): string {
  const rows = samples.map((sample, index) => {
    const n = `<span class="mono">${String(index + 1)}</span>`;
    if (sample.ok) {
      return [
        n,
        "ok",
        `<span class="mono">${fmtNum(sample.ttft_ms)}</span>`,
        `<span class="mono">${fmtNum(sample.ttfc_ms)}</span>`,
        `<span class="mono">${fmtNum(sample.latency_ms)}</span>`,
        numCell(sample.completion_tokens),
        numCell(sample.prompt_tokens),
        `<span class="mono">${fmtNum(sample.decode_tokens_per_sec)}</span>`,
        "",
      ];
    }
    return [n, "failed", "", "", "", "", "", "", strCell(`${sample.error_kind}: ${sample.error_message}`)];
  });
  return table(
    [
      "#",
      "status",
      "TTFT (ms)",
      "TTFC (ms)",
      "latency (ms)",
      "completion tokens",
      "prompt tokens",
      "decode (tokens/s)",
      "error",
    ],
    rows,
  );
}

function table(headers: string[], rows: string[][]): string {
  const head = headers.map((h) => `<th>${h}</th>`).join("");
  const body = rows.map((cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("\n");
  return `<table>\n<thead><tr>${head}</tr></thead>\n<tbody>\n${body}\n</tbody>\n</table>`;
}

/* --- charts: hand-written SVG, no libraries (PRD section 7) ---------------- */

const CHART_W = 640;
const CHART_H = 240;
const MARGIN = { top: 12, right: 12, bottom: 30, left: 46 };

function plotWidth(): number {
  return CHART_W - MARGIN.left - MARGIN.right;
}

function plotHeight(): number {
  return CHART_H - MARGIN.top - MARGIN.bottom;
}

function svgOpen(label: string): string {
  return `<svg viewBox="0 0 ${String(CHART_W)} ${String(CHART_H)}" role="img" aria-label="${escapeHtml(label)}" xmlns="http://www.w3.org/2000/svg">`;
}

/** Latency histogram: nice round bins over the successful samples' latencies. */
function histogram(latencies: number[]): string {
  if (latencies.length === 0) return emptyChart();
  const min = Math.min(...latencies);
  const max = Math.max(...latencies);
  const step = binStep(max - min);
  const start = Math.floor(min / step) * step;
  let end = Math.ceil((max + 1e-9) / step) * step;
  if (end <= start) end = start + step;
  const binCount = Math.max(1, Math.round((end - start) / step));
  const counts: number[] = Array.from({ length: binCount }, () => 0);
  for (const value of latencies) {
    const index = Math.min(binCount - 1, Math.max(0, Math.floor((value - start) / step)));
    counts[index] = (counts[index] ?? 0) + 1;
  }
  const maxCount = Math.max(...counts);
  const pw = plotWidth();
  const ph = plotHeight();
  const barW = pw / binCount;

  let bars = "";
  for (let i = 0; i < binCount; i++) {
    const count = counts[i] ?? 0;
    const height = maxCount > 0 ? (count / maxCount) * ph : 0;
    const x = MARGIN.left + i * barW;
    const y = MARGIN.top + ph - height;
    const lo = start + i * step;
    const hi = lo + step;
    const label = `${fmtAxis(lo)}–${fmtAxis(hi)} ms: ${String(count)} request${count === 1 ? "" : "s"}`;
    bars += `<rect class="bar" x="${round(x)}" y="${round(y)}" width="${round(Math.max(barW - 2, 1))}" height="${round(height)}" rx="2"><title>${escapeHtml(label)}</title></rect>`;
  }

  // Bin-edge labels along the x axis; thin them out when there are many bins.
  const everyOther = binCount > 8;
  let xLabels = "";
  for (let i = 0; i <= binCount; i++) {
    if (everyOther && i % 2 !== 0) continue;
    const x = MARGIN.left + i * barW;
    xLabels += `<text x="${round(x)}" y="${String(CHART_H - 10)}" text-anchor="middle">${fmtAxis(start + i * step)}</text>`;
  }

  return `${svgOpen("Latency histogram")}
<line class="axis" x1="${String(MARGIN.left)}" y1="${String(MARGIN.top + ph)}" x2="${String(MARGIN.left + pw)}" y2="${String(MARGIN.top + ph)}"/>
${gridline(0, maxCount)}
${gridline(maxCount, maxCount)}
${bars}
${xLabels}
</svg>`;
}

/** One dot per successful request with a finite TTFT, in request order; crafted values drop out. */
function ttftChart(samples: Sample[]): string {
  const points = samples.flatMap((sample, index) => {
    const ttft = sample.ok ? toFiniteNumber(sample.ttft_ms) : null;
    return ttft === null ? [] : [{ request: index + 1, ttft }];
  });
  if (points.length === 0) return emptyChart();
  const yMax = niceCeil(Math.max(...points.map((p) => p.ttft)));
  const pw = plotWidth();
  const ph = plotHeight();
  const xFor = (request: number): number => MARGIN.left + ((request - 0.5) / samples.length) * pw;
  const yFor = (ttft: number): number => MARGIN.top + ph - (ttft / yMax) * ph;

  const path = points.map((p) => `${round(xFor(p.request))},${round(yFor(p.ttft))}`).join(" ");
  const dots = points
    .map(
      (p) =>
        `<circle cx="${round(xFor(p.request))}" cy="${round(yFor(p.ttft))}" r="3.5"><title>request ${String(p.request)}: ${fmtAxis(p.ttft)} ms</title></circle>`,
    )
    .join("\n");

  return `${svgOpen("Time to first token per request")}
<line class="axis" x1="${String(MARGIN.left)}" y1="${String(MARGIN.top + ph)}" x2="${String(MARGIN.left + pw)}" y2="${String(MARGIN.top + ph)}"/>
${gridline(0, yMax)}
${gridline(yMax / 2, yMax)}
${gridline(yMax, yMax)}
<polyline class="line" points="${path}"/>
${dots}
<text x="${String(MARGIN.left)}" y="${String(CHART_H - 10)}">1</text>
<text x="${String(MARGIN.left + pw)}" y="${String(CHART_H - 10)}" text-anchor="end">${String(samples.length)}</text>
</svg>`;
}

function gridline(value: number, yMax: number): string {
  const ph = plotHeight();
  const y = MARGIN.top + ph - (value / yMax) * ph;
  const label = `<text x="${String(MARGIN.left - 6)}" y="${round(y + 3)}" text-anchor="end">${fmtAxis(value)}</text>`;
  if (value === 0) return label; // the axis line itself marks zero
  return `<line class="grid" x1="${String(MARGIN.left)}" y1="${round(y)}" x2="${String(MARGIN.left + plotWidth())}" y2="${round(y)}"/>\n${label}`;
}

function emptyChart(): string {
  return `<p class="empty">No successful requests to chart.</p>`;
}

/** A "nice" bin width for the histogram: 1/2/5 × 10^k close to span/8. */
function binStep(span: number): number {
  if (!(span > 0)) return 1;
  const rough = span / 8;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const normalized = rough / magnitude;
  const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return nice * magnitude;
}

function niceCeil(value: number): number {
  if (!(value > 0)) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
  const normalized = value / magnitude;
  const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return nice * magnitude;
}

function round(value: number): string {
  return String(Math.round(value * 100) / 100);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* --- inline CSS: the only styling; no external fonts, no network (PRD S4.4) */

const CSS = `:root {
  --primary: #255DDA;
  --ink: #060D1A;
  --bg: #ffffff;
  --card: #f4f7fd;
  --border: #dce4f2;
  --muted: #4f5d75;
}
@media (prefers-color-scheme: dark) {
  :root {
    --primary: #66A5FF;
    --ink: #e9eef8;
    --bg: #060D1A;
    --card: #0e1930;
    --border: #243450;
    --muted: #a3b3cd;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0 auto;
  padding: 32px 20px 48px;
  max-width: 860px;
  background: var(--bg);
  color: var(--ink);
  font-family: Inter, "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 15px;
  line-height: 1.55;
}
header h1 { font-size: 22px; margin: 0 0 4px; }
.meta { color: var(--muted); margin: 2px 0; font-size: 13px; }
code { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.92em; background: var(--card); padding: 1px 5px; border-radius: 4px; }
.mono { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
a { color: var(--primary); }
section { margin-top: 28px; }
h2 { font-size: 16px; margin: 0 0 10px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
th, td { text-align: left; padding: 5px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; background: var(--card); }
tbody tr:last-child td { border-bottom: none; }
svg { width: 100%; height: auto; display: block; }
svg .bar { fill: var(--primary); }
svg .line { fill: none; stroke: var(--primary); stroke-width: 1.5; }
svg circle { fill: var(--primary); }
svg .axis { stroke: var(--muted); stroke-width: 1; }
svg .grid { stroke: var(--border); stroke-width: 1; }
svg text { fill: var(--muted); font-size: 10px; font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.empty { color: var(--muted); font-style: italic; }
.basis { color: var(--muted); font-size: 13px; margin: 0 0 8px; }
footer {
  margin-top: 40px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 8px;
}
footer .logo svg { width: 16px; height: 16px; display: block; }`;
