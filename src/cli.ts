#!/usr/bin/env node
import { Command } from "commander";
import * as about from "./commands/about.js";
import { processIo } from "./lib/io.js";
import { NAME, PITCH, VERSION } from "./lib/meta.js";

const program = new Command()
  .name(NAME)
  .description(PITCH)
  .version(VERSION)
  .option("--json", "print machine-readable JSON")
  .action((opts: about.AboutOptions) => {
    process.exitCode = about.run(opts, processIo());
  });

program.parseAsync().catch((err: unknown) => {
  process.stderr.write(`${NAME}: internal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
});
