/**
 * `llm-bench report <report.json> --format ... --out ...` (PRD S4.5):
 * re-render Markdown/HTML from a saved report.json. No network, no auth:
 * the file is the only input.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Io } from "../lib/io.js";
import { parseFormats, parseReport, writeReports } from "../lib/report.js";
import { NAME } from "../lib/meta.js";

export interface ReportCommandOptions {
  /** Comma-separated subset of json, md, html; default all three. */
  format?: string;
  /** Output directory for the rendered files (created if needed). */
  out?: string;
}

/** `llm-bench report <report.json> [--format ...] --out <dir>`: re-render a saved report. */
export async function run(reportPath: string, opts: ReportCommandOptions, io: Io): Promise<number> {
  if (opts.out === undefined || opts.out === "") {
    return flagError(io, "pass --out <dir>, e.g. --out ./re-rendered");
  }
  const parsedFormats = parseFormats(opts.format);
  if ("error" in parsedFormats) return flagError(io, parsedFormats.error);

  const path = isAbsolute(reportPath) ? reportPath : resolve(io.cwd, reportPath);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return flagError(io, `cannot read ${reportPath}`);
  }
  const parsed = parseReport(text);
  if (!parsed.ok) return flagError(io, `${reportPath}: ${parsed.error}`);

  try {
    const written = writeReports(resolve(io.cwd, opts.out), parsedFormats.formats, parsed.report);
    io.stdout(`Wrote ${written.join(", ")}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return flagError(io, `cannot write reports to ${opts.out}: ${message.replace(/\s+/g, " ")}`);
  }
  return 0;
}

function flagError(io: Io, message: string): 1 {
  io.stderr(`${NAME}: ${message}\n`);
  return 1;
}
