import { resolveApiKey } from "../lib/auth.js";
import { listModels } from "../lib/client.js";
import { LlmBenchError } from "../lib/errors.js";
import type { Io } from "../lib/io.js";
import { NAME } from "../lib/meta.js";

export interface ModelsOptions {
  baseUrl?: string;
  json?: boolean;
  apiKeyEnv?: string;
  /** Per-request timeout in seconds (default: 10). */
  timeout?: number;
}

/**
 * Listing models must not hang on a black-hole endpoint (undici's default
 * headers timeout is 300 s). 10 s is ample for a listing call (issue #11:
 * the old 60 s default was too long).
 */
export const DEFAULT_MODELS_TIMEOUT_MS = 10_000;

/** `llm-bench models --base-url URL [--json] [--timeout S] [--api-key-env NAME]`: list model ids. */
export async function run(opts: ModelsOptions, io: Io): Promise<number> {
  if (opts.baseUrl === undefined || opts.baseUrl === "") {
    io.stderr(`${NAME}: pass --base-url, e.g. --base-url http://localhost:8000/v1\n`);
    return 1;
  }
  const timeoutS = opts.timeout ?? DEFAULT_MODELS_TIMEOUT_MS / 1000;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
    io.stderr(`${NAME}: --timeout must be seconds > 0\n`);
    return 1;
  }
  const auth = resolveApiKey(io.env, opts.apiKeyEnv);
  if (!auth.ok) {
    io.stderr(`${NAME}: ${auth.message}\n`);
    return 1;
  }
  try {
    const ids = await listModels({
      baseUrl: opts.baseUrl,
      ...(auth.apiKey !== undefined ? { apiKey: auth.apiKey } : {}),
      timeoutMs: timeoutS * 1000,
    });
    if (opts.json === true) {
      io.stdout(`${JSON.stringify(ids)}\n`);
    } else {
      for (const id of ids) io.stdout(`${id}\n`);
      if (ids.length === 0) io.stderr("the endpoint listed no models\n");
    }
    return 0;
  } catch (err) {
    if (err instanceof LlmBenchError) {
      io.stderr(`${NAME}: ${err.hint}\n`);
      return 1;
    }
    throw err; // internal error: the CLI catch-all turns it into exit code 2
  }
}
