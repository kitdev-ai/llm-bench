/**
 * The report schema (issue #6, PRD S4): the versioned JSON document that the
 * Markdown and HTML renderers consume and `llm-bench report` re-renders.
 * `report.json` is the source of truth; the other formats are views of it.
 * The full field-by-field documentation lives in `docs/report-schema.md`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunSummary, Sample } from "./metrics.js";
import { renderHtml } from "./render-html.js";
import { renderMarkdown } from "./render-markdown.js";
import { VERSION } from "./meta.js";

export type ReportFormat = "json" | "md" | "html";

export const REPORT_FORMATS: readonly ReportFormat[] = ["json", "md", "html"];

export const REPORT_FILENAMES: Record<ReportFormat, string> = {
  json: "report.json",
  md: "report.md",
  html: "report.html",
};

/** The run configuration, without secrets (PRD S4.2, S2.2): no API key, ever. */
export interface ReportConfig {
  base_url: string;
  model: string;
  requests: number;
  concurrency: number;
  warmup: number;
  max_tokens: number;
  timeout_seconds: number;
  prompt_source: "default" | "prompt" | "prompt_file";
}

/** Where the report was produced (PRD S4.2). */
export interface ReportEnvironment {
  tool_version: string;
  node: string;
  os: string;
  arch: string;
}

/**
 * The cost section (issue #7, PRD S5). Present only when a price flag was
 * given; every figure is an estimate derived from the prices the user entered.
 */
export interface CostSection {
  basis: "estimate from the prices you entered";
  prices: {
    /** USD per 1M input tokens. */
    input_per_1m_usd?: number;
    /** USD per 1M output tokens. */
    output_per_1m_usd?: number;
    /** USD per hour of self-hosted hardware. */
    per_hour_usd?: number;
  };
  total_output_tokens: number;
  /** Mean cost per successful request in USD; null when not computable. */
  cost_per_request_usd: number | null;
  /** Cost per 1M output tokens in USD; null when not computable. */
  cost_per_1m_output_tokens_usd: number | null;
}

/** `report.json` (schema_version 1). See docs/report-schema.md. */
export interface ReportJson {
  schema_version: 1;
  /** ISO 8601 UTC timestamp of the run that produced this report. */
  generated_at: string;
  config: ReportConfig;
  environment: ReportEnvironment;
  samples: Sample[];
  summary: RunSummary;
  /** Absent when no price flag was given (PRD S5.3). */
  cost?: CostSection;
}

/** Assemble a report from the run's parts; `cost` is omitted when null/undefined. */
export function buildReport(input: {
  config: ReportConfig;
  samples: Sample[];
  summary: RunSummary;
  cost?: CostSection | null;
}): ReportJson {
  const report: ReportJson = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    config: input.config,
    environment: {
      tool_version: VERSION,
      node: process.version,
      os: process.platform,
      arch: process.arch,
    },
    samples: input.samples,
    summary: input.summary,
  };
  if (input.cost !== undefined && input.cost !== null) report.cost = input.cost;
  return report;
}

/** Parse and lightly validate a `report.json` document (for the `report` command). */
export function parseReport(text: string): { ok: true; report: ReportJson } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "not a report object" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schema_version !== 1) {
    return { ok: false, error: `unsupported schema_version ${String(rec.schema_version)}; expected 1` };
  }
  for (const field of ["config", "environment", "summary"] as const) {
    if (typeof rec[field] !== "object" || rec[field] === null) {
      return { ok: false, error: `missing "${field}" object` };
    }
  }
  if (!Array.isArray(rec.samples)) return { ok: false, error: 'missing "samples" array' };
  // Every sample must be a JSON object: the renderers read properties off each
  // entry, so a null/number/string/array entry would throw mid-render (after
  // some formats were already written) instead of failing here with a clear one-line reason.
  for (let i = 0; i < rec.samples.length; i++) {
    const entry = rec.samples[i];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        error: `invalid report.json: samples[${String(i)}] is not an object; each entry must be a JSON object`,
      };
    }
  }
  return { ok: true, report: parsed as ReportJson };
}

/**
 * `Object.entries` over a `summary.errors` field that may come from a crafted
 * `report.json`: anything that is not a plain object yields no entries, so
 * re-rendering never throws on malformed input.
 */
export function errorEntries(errors: unknown): Array<[string, unknown]> {
  if (errors === null || typeof errors !== "object" || Array.isArray(errors)) return [];
  return Object.entries(errors as Record<string, unknown>);
}

/**
 * Parse a `--format` value: a comma-separated subset of json, md, html.
 * Undefined means "all three" (PRD S4.1); anything else invalid is an error
 * message for the caller to print as a one-line hint.
 */
export function parseFormats(raw: string | undefined): { formats: ReportFormat[] } | { error: string } {
  if (raw === undefined) return { formats: [...REPORT_FORMATS] };
  const formats: ReportFormat[] = [];
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (trimmed === "") continue;
    if (!(REPORT_FORMATS as readonly string[]).includes(trimmed)) {
      return { error: `unknown report format "${trimmed}"; use a comma-separated list of json, md, html` };
    }
    if (!formats.includes(trimmed as ReportFormat)) formats.push(trimmed as ReportFormat);
  }
  if (formats.length === 0) return { error: "pass --format as a comma-separated list of json, md, html" };
  return { formats };
}

/** Render one format of a report: pretty JSON, Markdown or the single-file HTML. */
export function renderFormat(format: ReportFormat, report: ReportJson): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(report, null, 2)}\n`;
    case "md":
      return renderMarkdown(report);
    case "html":
      return renderHtml(report);
  }
}

/**
 * Write the requested formats into `dir` (created if needed) and return the
 * written paths. Throws on filesystem errors; callers turn that into a hint.
 */
export function writeReports(dir: string, formats: ReportFormat[], report: ReportJson): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const format of formats) {
    const path = join(dir, REPORT_FILENAMES[format]);
    writeFileSync(path, renderFormat(format, report), "utf8");
    written.push(path);
  }
  return written;
}
