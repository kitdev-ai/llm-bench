#!/usr/bin/env node
import { buildProgram } from "./program.js";
import { NAME } from "./lib/meta.js";

// Entry point: always runs, no import guard. (An earlier argv[1] guard made
// `node dist/cli` — extensionless — a silent no-op; there is no reason for a
// guard now that buildProgram lives in program.ts.)
buildProgram()
  .parseAsync()
  .catch((err: unknown) => {
    process.stderr.write(`${NAME}: internal error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
