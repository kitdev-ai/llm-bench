import { Command } from "commander";
import * as about from "./commands/about.js";
import * as models from "./commands/models.js";
import * as reportCommand from "./commands/report.js";
import * as runCommand from "./commands/run.js";
import { processIo } from "./lib/io.js";
import { NAME, PITCH, VERSION } from "./lib/meta.js";

/** Commander option parser: integers pass through, anything else becomes NaN (rejected by the command). */
const integerValue = (value: string): number => {
  const n = Number(value);
  return Number.isInteger(n) ? n : Number.NaN;
};

/** Commander option parser: finite numbers pass through, anything else becomes NaN (rejected by the command). */
const numberValue = (value: string): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : Number.NaN;
};

/**
 * Build the CLI program. No side effects on import, so tests can inspect and
 * parse with it; `cli.ts` is the entry point that runs it.
 */
export function buildProgram(): Command {
  const program = new Command()
    .name(NAME)
    .description(PITCH)
    .version(VERSION)
    .option("--json", "print machine-readable JSON")
    // Root options must precede the subcommand, so `models --json` reaches the
    // subcommand's own --json instead of being swallowed by the root option.
    .enablePositionalOptions()
    .action((opts: about.AboutOptions) => {
      process.exitCode = about.run(opts, processIo());
    });

  program
    .command("models")
    .description("list model ids from an OpenAI-compatible endpoint")
    .option("--base-url <url>", "endpoint base URL, e.g. http://localhost:8000/v1")
    .option("--json", "print machine-readable JSON")
    .option("--api-key-env <name>", "name of the env var holding the API key (default: OPENAI_API_KEY)")
    .action(async (opts: models.ModelsOptions) => {
      process.exitCode = await models.run(opts, processIo());
    });

  program
    .command("run")
    .description("benchmark an OpenAI-compatible endpoint: TTFT, latency, tokens/s, throughput")
    .option("--base-url <url>", "endpoint base URL, e.g. http://localhost:8000/v1")
    .option("--model <name>", "model to benchmark (default: the only model the endpoint lists)")
    .option("--requests <n>", "measured requests to send (default: 10)", integerValue)
    .option("--concurrency <n>", "maximum requests in flight (default: 1)", integerValue)
    .option("--warmup <n>", "warmup requests excluded from samples (default: 1)", integerValue)
    .option("--max-tokens <n>", "max tokens per request (default: 256)", integerValue)
    .option("--timeout <seconds>", "per-request timeout in seconds (default: 120)", numberValue)
    .option("--prompt <text>", "prompt text sent with every request")
    .option("--prompt-file <path>", "file with one prompt per line, used round-robin")
    .option("--json", "print machine-readable JSON")
    .option("--out <dir>", "write report.json, report.md and report.html into this directory")
    .option("--format <list>", "comma-separated subset of json, md, html for --out (default: all three)")
    .option("--save-responses", "store prompt and response text in the report samples (off by default)")
    .option("--price-input <usd>", "USD per 1M input tokens; adds a cost section (estimate)", numberValue)
    .option("--price-output <usd>", "USD per 1M output tokens; adds a cost section (estimate)", numberValue)
    .option("--price-per-hour <usd>", "USD per hour of hardware; adds a cost section (estimate)", numberValue)
    .option("--api-key-env <name>", "name of the env var holding the API key (default: OPENAI_API_KEY)")
    .action(async (opts: runCommand.RunOptions) => {
      process.exitCode = await runCommand.run(opts, processIo());
    });

  program
    .command("report")
    .description("re-render a saved report.json as Markdown and/or HTML")
    .argument("<report-json>", "path to a report.json written by `llm-bench run --out`")
    .option("--format <list>", "comma-separated subset of json, md, html (default: all three)")
    .option("--out <dir>", "write the rendered reports into this directory")
    .action(async (reportPath: string, opts: reportCommand.ReportCommandOptions) => {
      process.exitCode = await reportCommand.run(reportPath, opts, processIo());
    });

  return program;
}
