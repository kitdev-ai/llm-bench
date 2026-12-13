#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import * as about from "./commands/about.js";
import * as models from "./commands/models.js";
import { processIo } from "./lib/io.js";
import { NAME, PITCH, VERSION } from "./lib/meta.js";

/** Build the CLI program. Exported for tests; argv is only parsed when this file is the entry point. */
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

  return program;
}

// Run only when executed directly (never when imported by tests). Compare the
// realpath: a global npm install invokes the bin through a symlink, so
// process.argv[1] is the link while import.meta.url is the real file.
function isDirectInvocation(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(invoked)).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  buildProgram()
    .parseAsync()
    .catch((err: unknown) => {
      process.stderr.write(`${NAME}: internal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    });
}
