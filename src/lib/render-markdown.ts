/**
 * The Markdown report (PRD S4.3): config, summary and percentile tables plus
 * the per-request samples. GitHub-flavoured Markdown only — plain tables, no
 * HTML, no external assets. The cost section appears only when price flags
 * were given (PRD S5.3), and every cost figure carries its estimate label.
 */
import type { CostSection, ReportJson } from "./report.js";
import { errorEntries } from "./report.js";
import { footerMarkdown } from "./brand.js";
import { fmtNum, fmtUsd, numText } from "./format.js";

export function renderMarkdown(report: ReportJson): string {
  const { config, environment, summary, samples } = report;
  const lines: string[] = [];
  lines.push("# llm-bench report");
  lines.push("");
  lines.push(`- **Model:** \`${escapeCell(config.model)}\``);
  lines.push(`- **Endpoint:** \`${escapeCell(config.base_url)}\``);
  lines.push(`- **Generated:** ${escapeCell(report.generated_at)}`);
  lines.push(
    `- **Tool:** llm-bench ${escapeCell(environment.tool_version)} (node ${escapeCell(environment.node)}, ${escapeCell(environment.os)} ${escapeCell(environment.arch)})`,
  );
  lines.push("");

  lines.push("## Config");
  lines.push("");
  lines.push("| setting | value |");
  lines.push("| --- | --- |");
  lines.push(`| base_url | \`${escapeCell(config.base_url)}\` |`);
  lines.push(`| model | \`${escapeCell(config.model)}\` |`);
  lines.push(`| requests | ${numText(config.requests)} |`);
  lines.push(`| concurrency | ${numText(config.concurrency)} |`);
  lines.push(`| warmup | ${numText(config.warmup)} |`);
  lines.push(`| max_tokens | ${numText(config.max_tokens)} |`);
  lines.push(`| timeout_seconds | ${numText(config.timeout_seconds)} |`);
  lines.push(`| prompt_source | ${escapeCell(config.prompt_source)} |`);
  lines.push("");

  lines.push("## Summary");
  lines.push("");
  lines.push("| requests | ok | failed | token_counts | throughput (tokens/s) |");
  lines.push("| --- | --- | --- | --- | --- |");
  lines.push(
    `| ${numText(summary.requests)} | ${numText(summary.ok)} | ${numText(summary.failed)} | ${escapeCell(summary.token_counts)} | ${fmtNum(summary.throughput_tokens_per_sec)} |`,
  );
  lines.push("");

  if (report.cost !== undefined && report.cost !== null) lines.push(...costLines(report.cost));

  lines.push("## Percentiles");
  lines.push("");
  lines.push("| metric | p50 | p90 | p95 | p99 |");
  lines.push("| --- | --- | --- | --- | --- |");
  lines.push(percentileRow("TTFT (ms)", summary.ttft_ms));
  lines.push(percentileRow("TTFC (ms)", summary.ttfc_ms));
  lines.push(percentileRow("latency (ms)", summary.latency_ms));
  lines.push(percentileRow("decode (tokens/s)", summary.decode_tokens_per_sec));
  lines.push("");

  const errorKinds = errorEntries(summary.errors);
  if (errorKinds.length > 0) {
    lines.push("## Errors");
    lines.push("");
    lines.push("| error kind | count |");
    lines.push("| --- | --- |");
    for (const [kind, count] of errorKinds) lines.push(`| ${escapeCell(kind)} | ${numText(count)} |`);
    lines.push("");
  }

  lines.push("## Samples");
  lines.push("");
  lines.push(
    "| # | status | TTFT (ms) | TTFC (ms) | latency (ms) | completion tokens | prompt tokens | decode (tokens/s) | error |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  samples.forEach((sample, index) => {
    const n = String(index + 1);
    if (sample.ok) {
      lines.push(
        `| ${n} | ok | ${fmtNum(sample.ttft_ms)} | ${fmtNum(sample.ttfc_ms)} | ${fmtNum(sample.latency_ms)} | ` +
          `${numText(sample.completion_tokens)} | ${numText(sample.prompt_tokens)} | ` +
          `${fmtNum(sample.decode_tokens_per_sec)} | |`,
      );
    } else {
      lines.push(
        `| ${n} | failed |  |  |  |  |  |  | ${escapeCell(`${sample.error_kind}: ${sample.error_message}`)} |`,
      );
    }
  });
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(footerMarkdown());
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function costLines(cost: CostSection): string[] {
  const lines: string[] = [];
  lines.push("## Cost");
  lines.push("");
  lines.push("All figures are estimates from the prices you entered.");
  lines.push("");
  lines.push("| figure | value |");
  lines.push("| --- | --- |");
  lines.push(`| Cost per request | ${fmtUsd(cost.cost_per_request_usd)} (${COST_LABEL}) |`);
  lines.push(`| Cost per 1M output tokens | ${fmtUsd(cost.cost_per_1m_output_tokens_usd)} (${COST_LABEL}) |`);
  lines.push(`| Prices | ${escapeCell(pricesText(cost.prices))} |`);
  lines.push(`| Total output tokens | ${numText(cost.total_output_tokens)} |`);
  lines.push("");
  return lines;
}

export const COST_LABEL = "estimate from the prices you entered";

function pricesText(prices: unknown): string {
  const p = prices !== null && typeof prices === "object" ? (prices as CostSection["prices"]) : {};
  const parts: string[] = [];
  if (p.input_per_1m_usd !== undefined) parts.push(`${fmtUsd(p.input_per_1m_usd)} per 1M input tokens`);
  if (p.output_per_1m_usd !== undefined) parts.push(`${fmtUsd(p.output_per_1m_usd)} per 1M output tokens`);
  if (p.per_hour_usd !== undefined) parts.push(`${fmtUsd(p.per_hour_usd)} per hour`);
  return parts.join(", ");
}

function percentileRow(label: string, p: unknown): string {
  const percentiles = p !== null && typeof p === "object" ? (p as Record<string, unknown>) : null;
  if (percentiles === null) return `| ${label} | n/a | n/a | n/a | n/a |`;
  return `| ${label} | ${fmtNum(percentiles.p50)} | ${fmtNum(percentiles.p90)} | ${fmtNum(percentiles.p95)} | ${fmtNum(percentiles.p99)} |`;
}

/**
 * Keep one table row on one line; escape the pipe character and angle
 * brackets so crafted strings can never contribute markup to the document.
 */
function escapeCell(text: unknown): string {
  return (text === null || text === undefined ? "" : String(text))
    .replace(/\s+/g, " ")
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}
