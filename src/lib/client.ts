/**
 * OpenAI-compatible streaming client: `streamChat` and `listModels` on top of
 * the built-in fetch. No SDK dependencies. The API key is only ever sent as an
 * `Authorization: Bearer` header and is redacted from every error message.
 */
import { HttpError, LlmBenchError } from "./errors.js";
import { SseParser, type SseEvent } from "./sse.js";

export interface ChatMessage {
  role: string;
  content: string;
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/** One generated token and the `performance.now()` timestamp (ms) at which it arrived. */
export interface TokenTiming {
  /** "content" for answer text, "reasoning" for thinking deltas (reasoning_content/reasoning). */
  kind: "content" | "reasoning";
  text: string;
  ms: number;
}

/** Per-request timings; all values are `performance.now()` timestamps in ms. */
export interface StreamTimings {
  startMs: number;
  /**
   * Time of the first generated token, reasoning or content (TTFT per PRD S3.1);
   * null when the stream generated nothing.
   */
  firstTokenMs: number | null;
  /** Time of the first content token (TTFC); null when no content token arrived. */
  firstContentMs: number | null;
  /** Every generated token in arrival order, reasoning and content alike. */
  tokens: TokenTiming[];
  endMs: number;
}

export interface StreamChatResult {
  /** Content text only; reasoning text is kept separate in {@link reasoningText}. */
  text: string;
  /** Reasoning (thinking) text, separate from {@link text}. */
  reasoningText: string;
  /** Server-reported usage, or null when the server sends none. */
  usage: Usage | null;
  timings: StreamTimings;
}

export interface StreamChatOptions {
  /** Base URL of an OpenAI-compatible endpoint, e.g. `http://localhost:8000/v1`. */
  baseUrl: string;
  /** API key, sent as `Authorization: Bearer` when set. Never logged or included in errors. */
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  maxTokens?: number;
  /** Whole-request timeout in ms; exceeding it fails with kind "timeout". */
  timeoutMs?: number;
}

export interface ListModelsOptions {
  baseUrl: string;
  apiKey?: string;
  /** Whole-request timeout in ms; exceeding it fails with kind "timeout". */
  timeoutMs?: number;
}

interface Accumulator {
  tokens: TokenTiming[];
  textParts: string[];
  reasoningParts: string[];
  firstContentMs: number | null;
  usage: Usage | null;
  sawDone: boolean;
}

/** POST `{baseUrl}/chat/completions` with `stream: true` and collect text, usage and timings. */
export async function streamChat(opts: StreamChatOptions): Promise<StreamChatResult> {
  const url = joinUrl(opts.baseUrl, "chat/completions");
  const startMs = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, opts.timeoutMs);
  }
  const body = JSON.stringify({
    model: opts.model,
    messages: opts.messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
  });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: authHeaders(opts.apiKey, { "content-type": "application/json" }),
      body,
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new HttpError(
        res.status,
        redact(`POST ${url} returned ${res.status}${await errorDetail(res, opts.apiKey)}`, opts.apiKey),
      );
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      throw new LlmBenchError(
        "malformed_stream",
        `POST ${url} returned content-type ${contentType === "" ? "(none)" : contentType}, expected text/event-stream`,
      );
    }
    if (res.body === null) {
      throw new LlmBenchError("malformed_stream", `POST ${url} returned an empty body`);
    }
    const acc: Accumulator = {
      tokens: [],
      textParts: [],
      reasoningParts: [],
      firstContentMs: null,
      usage: null,
      sawDone: false,
    };
    const parser = new SseParser();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) consumeEvents(parser.feed(value), acc, url, opts.apiKey);
      }
      consumeEvents(parser.flush(), acc, url, opts.apiKey);
    } catch (err) {
      if (err instanceof LlmBenchError) throw err;
      if (timedOut) throw new LlmBenchError("timeout", `POST ${url} timed out after ${String(opts.timeoutMs)}ms`);
      throw new LlmBenchError("network", `connection to ${url} failed: ${describeError(err)}`);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (!acc.sawDone) {
      throw new LlmBenchError("malformed_stream", `stream from ${url} ended without "data: [DONE]"`);
    }
    return {
      text: acc.textParts.join(""),
      reasoningText: acc.reasoningParts.join(""),
      usage: acc.usage,
      timings: {
        startMs,
        firstTokenMs: acc.tokens[0]?.ms ?? null,
        firstContentMs: acc.firstContentMs,
        tokens: acc.tokens,
        endMs: performance.now(),
      },
    };
  } catch (err) {
    if (timedOut) throw new LlmBenchError("timeout", `POST ${url} timed out after ${String(opts.timeoutMs)}ms`);
    if (err instanceof LlmBenchError) throw err;
    throw new LlmBenchError("network", `could not reach ${url}: ${describeError(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Release the response body/socket on every path after the headers: an early
    // throw (e.g. content-type mismatch) must not leave the connection busy until
    // GC. Harmless after a completed or already-failed stream.
    controller.abort();
  }
}

/** GET `{baseUrl}/models` and return the model ids, in the order the server listed them. */
export async function listModels(opts: ListModelsOptions): Promise<string[]> {
  const url = joinUrl(opts.baseUrl, "models");
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, opts.timeoutMs);
  }
  try {
    const res = await fetch(url, { headers: authHeaders(opts.apiKey), signal: controller.signal });
    if (!res.ok) {
      throw new HttpError(
        res.status,
        redact(`GET ${url} returned ${res.status}${await errorDetail(res, opts.apiKey)}`, opts.apiKey),
      );
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new LlmBenchError("malformed_stream", `GET ${url} did not return JSON`);
    }
    const data = asRecord(body)?.data;
    if (!Array.isArray(data)) {
      throw new LlmBenchError("malformed_stream", `GET ${url} returned an unexpected shape (no "data" array)`);
    }
    const ids: string[] = [];
    for (const item of data) {
      const id = asRecord(item)?.id;
      if (typeof id === "string" && id !== "") ids.push(id);
    }
    return ids;
  } catch (err) {
    if (timedOut) throw new LlmBenchError("timeout", `GET ${url} timed out after ${String(opts.timeoutMs)}ms`);
    if (err instanceof LlmBenchError) throw err;
    throw new LlmBenchError("network", `could not reach ${url}: ${describeError(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort(); // release the body/socket on every path
  }
}

type ParsedEvent =
  | { kind: "done" }
  | { kind: "token"; tokenKind: "content" | "reasoning"; text: string; usage?: Usage }
  | { kind: "usage"; usage: Usage }
  | { kind: "ignored" };

function consumeEvents(events: SseEvent[], acc: Accumulator, url: string, apiKey: string | undefined): void {
  for (const event of events) {
    const parsedAll = parseEvents(event, url, apiKey);
    // One timestamp per chunk: a chunk carrying both a reasoning and a content
    // fragment arrived together (issue #11).
    const ms = performance.now();
    for (const parsed of parsedAll) {
      if (parsed.kind === "done") acc.sawDone = true;
      else if (parsed.kind === "token") {
        acc.tokens.push({ kind: parsed.tokenKind, text: parsed.text, ms });
        if (parsed.tokenKind === "content") {
          acc.textParts.push(parsed.text);
          if (acc.firstContentMs === null) acc.firstContentMs = ms;
        } else {
          acc.reasoningParts.push(parsed.text);
        }
        if (parsed.usage !== undefined) acc.usage = parsed.usage;
      } else if (parsed.kind === "usage") acc.usage = parsed.usage;
    }
  }
}

function parseEvents(event: SseEvent, url: string, apiKey: string | undefined): ParsedEvent[] {
  if (event.data === "[DONE]") return [{ kind: "done" }];
  let chunk: unknown;
  try {
    chunk = JSON.parse(event.data);
  } catch {
    throw new LlmBenchError(
      "malformed_stream",
      redact(`invalid JSON in stream from ${url}: ${snippet(redact(event.data, apiKey))}`, apiKey),
    );
  }
  const inBand = inBandStreamError(chunk, url, apiKey);
  if (inBand !== null) throw inBand;
  const tokens = extractTokens(chunk);
  const usage = extractUsage(chunk); // some providers put usage on a content chunk
  if (tokens.length > 0) {
    return tokens.map((token) =>
      usage !== null
        ? { kind: "token" as const, tokenKind: token.kind, text: token.text, usage }
        : { kind: "token" as const, tokenKind: token.kind, text: token.text },
    );
  }
  if (usage !== null) return [{ kind: "usage", usage }];
  return [{ kind: "ignored" }]; // role-only chunk, or anything else we do not measure
}

/**
 * vLLM, SGLang and OpenRouter report generation failures in-band: after the
 * 200 headers they send `data: {"error": {...}}` (older vLLM:
 * `{"object": "error", ...}`) and then `[DONE]`. Such a chunk is a failed
 * request (PRD S3.6), never a successful stream with partial text.
 */
function inBandStreamError(chunk: unknown, url: string, apiKey: string | undefined): LlmBenchError | null {
  const rec = asRecord(chunk);
  if (rec === null) return null;
  const errorRec = asRecord(rec.error);
  const isErrorString = typeof rec.error === "string" && rec.error !== "";
  const isObjectError = rec.object === "error";
  if (errorRec === null && !isErrorString && !isObjectError) return null;
  let message: string | undefined;
  let code: unknown;
  if (errorRec !== null) {
    message = typeof errorRec.message === "string" ? errorRec.message : undefined;
    code = errorRec.code;
  } else if (typeof rec.error === "string") {
    message = rec.error;
  }
  if (isObjectError) {
    if (message === undefined && typeof rec.message === "string") message = rec.message;
    if (code === undefined) code = rec.code;
  }
  const detail = redact(message ?? "the server reported an error in the stream", apiKey);
  if (typeof code === "number" && Number.isFinite(code)) {
    return new HttpError(Math.trunc(code), `stream error from ${url}: ${detail}`);
  }
  return new LlmBenchError("malformed_stream", `stream error from ${url}: ${detail}`);
}

/**
 * The generated fragments of a chunk, if any. A chunk can carry both a
 * reasoning delta and a content delta (vLLM's reasoning parser emits both at
 * the `</think>` transition); both are kept, one token entry per fragment, so
 * no reasoning text is lost (issue #11). Reasoning arrives as
 * `delta.reasoning_content` (vLLM, DeepSeek) or `delta.reasoning` (the factory
 * endpoint).
 */
function extractTokens(chunk: unknown): Array<{ kind: "content" | "reasoning"; text: string }> {
  const choices = asRecord(chunk)?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const delta = asRecord(asRecord(choices[0] as unknown)?.delta);
  if (delta === null) return [];
  const tokens: Array<{ kind: "content" | "reasoning"; text: string }> = [];
  const reasoningContent = delta.reasoning_content;
  const reasoning = delta.reasoning;
  if (typeof reasoningContent === "string" && reasoningContent !== "")
    tokens.push({ kind: "reasoning", text: reasoningContent });
  else if (typeof reasoning === "string" && reasoning !== "") tokens.push({ kind: "reasoning", text: reasoning });
  const content = delta.content;
  if (typeof content === "string" && content !== "") tokens.push({ kind: "content", text: content });
  return tokens;
}

function extractUsage(chunk: unknown): Usage | null {
  const usage = asRecord(asRecord(chunk)?.usage);
  if (usage === null) return null;
  const out: Usage = {};
  const prompt = asNumber(usage.prompt_tokens);
  const completion = asNumber(usage.completion_tokens);
  const total = asNumber(usage.total_tokens);
  if (prompt !== undefined) out.prompt_tokens = prompt;
  if (completion !== undefined) out.completion_tokens = completion;
  if (total !== undefined) out.total_tokens = total;
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path}`;
}

function authHeaders(apiKey: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (apiKey === undefined || apiKey === "") return extra;
  return { ...extra, authorization: `Bearer ${apiKey}` };
}

/** Replace any occurrence of the API key so it can never leak into output, errors or logs. */
function redact(text: string, apiKey: string | undefined): string {
  if (apiKey === undefined || apiKey === "") return text;
  return text.split(apiKey).join("[redacted]");
}

/**
 * Short, single-line snippet of an error response body for diagnostics.
 * Redaction runs on the FULL body before the cut, so a key crossing the
 * 200-character boundary can never leak its prefix.
 */
async function errorDetail(res: Response, apiKey: string | undefined): Promise<string> {
  try {
    const safe = snippet(redact(await res.text(), apiKey));
    return safe === "" ? "" : `: ${safe}`;
  } catch {
    return "";
  }
}

function snippet(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}...`;
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = err.cause instanceof Error ? `: ${err.cause.message}` : "";
    return `${err.message}${cause}`;
  }
  return String(err);
}
