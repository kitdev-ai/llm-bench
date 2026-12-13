import type { Io } from "../lib/io.js";
import { NAME, PITCH, VERSION } from "../lib/meta.js";

export interface AboutOptions {
  json?: boolean;
}

/** Placeholder command until `run` exists: prints the name and pitch. */
export function run(opts: AboutOptions, io: Io): number {
  if (opts.json) {
    io.stdout(JSON.stringify({ name: NAME, version: VERSION, description: PITCH }) + "\n");
  } else {
    io.stdout(`${NAME} ${VERSION}\n${PITCH}\n`);
  }
  return 0;
}
