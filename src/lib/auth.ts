/**
 * API key resolution. The key comes from `OPENAI_API_KEY` or from the env var
 * named by `--api-key-env NAME`; there is intentionally no `--api-key` flag so
 * the key can never end up in shell history, process lists or logs.
 */

export type ApiKeyResult = { ok: true; apiKey?: string } | { ok: false; message: string };

/** A plausible environment variable name; anything else is treated as user error, never echoed back. */
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function resolveApiKey(env: Record<string, string | undefined>, apiKeyEnv?: string): ApiKeyResult {
  if (apiKeyEnv !== undefined) {
    if (!ENV_VAR_NAME.test(apiKeyEnv)) {
      // Passing the key itself instead of a variable name is an easy slip
      // (--api-key-env "$OPENAI_API_KEY"); the fixed message never echoes it.
      return { ok: false, message: "--api-key-env takes an environment variable name" };
    }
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
