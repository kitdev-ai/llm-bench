/** Error kinds llm-bench classifies failures into (PRD S3.6, S7). */
export type ErrorKind = "http_4xx" | "http_5xx" | "timeout" | "network" | "malformed_stream";

const DEFAULT_HINTS: Record<ErrorKind, string> = {
  http_4xx: "check --base-url ends with /v1 and the API key is correct",
  http_5xx: "the server returned an error; try again later or check the server logs",
  timeout: "increase --timeout or pick a faster model/server",
  network: "could not reach the server; check --base-url and that it is running",
  malformed_stream: "the server did not send a valid OpenAI-compatible stream",
};

/** One-line hint for a status code; used as the default for {@link HttpError}. */
export function hintForStatus(status: number): string {
  if (status === 401 || status === 403) return "check the API key (OPENAI_API_KEY or --api-key-env NAME)";
  // issue #11: name the /v1 suffix explicitly — the most common 404 cause.
  if (status === 404) return "check that --base-url ends in /v1 (e.g. http://localhost:8000/v1)";
  return status >= 500 ? DEFAULT_HINTS.http_5xx : DEFAULT_HINTS.http_4xx;
}

/** A user-facing error: classified with a {@link ErrorKind} and paired with a one-line hint. */
export class LlmBenchError extends Error {
  readonly kind: ErrorKind;
  readonly hint: string;

  constructor(kind: ErrorKind, message: string, hint?: string) {
    super(message);
    this.name = "LlmBenchError";
    this.kind = kind;
    this.hint = hint ?? DEFAULT_HINTS[kind];
  }
}

/** A non-2xx HTTP response, classified as http_4xx or http_5xx. Never contains the API key. */
export class HttpError extends LlmBenchError {
  readonly status: number;

  constructor(status: number, message: string, hint?: string) {
    super(status >= 500 ? "http_5xx" : "http_4xx", message, hint ?? hintForStatus(status));
    this.name = "HttpError";
    this.status = status;
  }
}
