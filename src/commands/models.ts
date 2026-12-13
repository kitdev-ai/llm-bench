import { resolveApiKey } from "../lib/auth.js";
import { listModels } from "../lib/client.js";
import { LlmBenchError } from "../lib/errors.js";
import type { Io } from "../lib/io.js";
import { NAME } from "../lib/meta.js";

export interface ModelsOptions {
  baseUrl?: string;
  json?: boolean;
  apiKeyEnv?: string;
}

/** Listing models should not hang on a black-hole endpoint (undici's default headers timeout is 300 s). */
const DEFAULT_MODELS_TIMEOUT_MS = 60_000;

/** `llm-bench models --base-url URL [--json] [--api-key-env NAME]`: list model ids. */
export async function run(opts: ModelsOptions, io: Io): Promise<number> {
  if (opts.baseUrl === undefined || opts.baseUrl === "") {
    io.stderr(`${NAME}: pass --base-url, e.g. --base-url http://localhost:8000/v1\n`);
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
      timeoutMs: DEFAULT_MODELS_TIMEOUT_MS,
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
