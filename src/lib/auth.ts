/**
 * API key resolution. The key comes from `OPENAI_API_KEY` or from the env var
 * named by `--api-key-env NAME`; there is intentionally no `--api-key` flag so
 * the key can never end up in shell history, process lists or logs.
 */

export type ApiKeyResult = { ok: true; apiKey?: string } | { ok: false; message: string };

export function resolveApiKey(env: Record<string, string | undefined>, apiKeyEnv?: string): ApiKeyResult {
  if (apiKeyEnv !== undefined) {
    const value = env[apiKeyEnv];
    if (value === undefined || value === "") {
      return { ok: false, message: `environment variable ${apiKeyEnv} is not set` };
    }
    return { ok: true, apiKey: value };
  }
  // No --api-key-env: fall back to OPENAI_API_KEY; running keyless is fine (local servers).
  const value = env.OPENAI_API_KEY;
  if (value === undefined || value === "") return { ok: true };
  return { ok: true, apiKey: value };
}
