import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeServerOptions {
  model?: string;
  /** If set, GET /v1/models lists exactly these ids (overrides the single `model`). */
  models?: string[];
  /** Content chunks streamed per completion. */
  tokens?: string[];
  /** Reasoning (thinking) deltas streamed before content tokens; counted as generated tokens. */
  reasoningTokens?: string[];
  /**
   * If set, one chunk carries both a reasoning delta and a content delta (the
   * vLLM `</think>` transition); streamed before the regular tokens.
   */
  mixedChunk?: { reasoning: string; content: string };
  /** Delta field carrying reasoning: "reasoning" (DeepSeek, factory endpoint) or "reasoning_content" (vLLM). */
  reasoningField?: "reasoning" | "reasoning_content";
  /** Delay before the first content chunk, ms. */
  ttftMs?: number;
  /** Delay between content chunks, ms. */
  interTokenMs?: number;
  /** If set, requests must send `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** If true, every request gets a 401 even with the correct key. */
  alwaysUnauthorized?: boolean;
  /** If true, accept connections and never respond (black-hole server for timeout tests). */
  blackHole?: boolean;
  /** If set, every request fails with this HTTP status and a JSON error body. */
  failStatus?: number;
  /** If set, 401 responses use this custom body instead of the default one. */
  errorBody?: (authorization: string | undefined) => string;
  /** If true, GET /v1/models is not served (the path 404s). */
  noModels?: boolean;
  /** If true, the completion stream omits the usage chunk. */
  noUsage?: boolean;
  /** If set, every Nth chat completion request (1st, 2Nth, 3Nth, ...) fails with HTTP 500. /v1/models is unaffected. */
  failEveryNth?: number;
  /** If true, usage rides on the last content chunk (with finish_reason) instead of a separate final chunk. */
  usageOnContent?: boolean;
  /** If set, the completion stream is malformed: "bad-json" sends unparseable data, "no-done" omits the terminator. */
  malformedStream?: "bad-json" | "no-done";
  /** If true, the "bad-json" stream echoes the received `Authorization` header inside the unparseable data line. */
  malformedEcho?: boolean;
  /** If set, the stream sends an in-band error chunk (vLLM/SGLang/OpenRouter style) after the first content token, then [DONE]. "legacy" uses the old `{"object":"error"}` shape. */
  streamError?: { message: string; code?: number; legacy?: boolean };
  /** If true, 401 error bodies echo the received `Authorization` header (worst case for key leaks). */
  echoAuthorization?: boolean;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

/** A recorded request as exposed by {@link FakeServer.stats}: the `authorization` header is stripped. */
export type RecordedStatsRequest = Omit<RecordedRequest, "headers"> & { headers: Record<string, string> };

/** Counters and request log for concurrency/behaviour assertions; never contains the API key. */
export interface FakeServerStats {
  /** Chat completions currently being served. */
  inFlight: number;
  /** Highest number of chat completions ever in flight at once. */
  inFlightPeak: number;
  /** Chat completion POSTs received (including forced failures). */
  chatCompletions: number;
  /** Chat completions forced to fail by `failEveryNth`. */
  chatFailed: number;
  /** Every non-stats request received, in order, without the `authorization` header. */
  requests: RecordedStatsRequest[];
}

export interface FakeServer {
  baseUrl: string;
  /** Every request received, in order, with headers and body. */
  requests: RecordedRequest[];
  /** Snapshot of the in-flight counters and the recorded request log (API key stripped). */
  stats: () => FakeServerStats;
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Bind the server to a loopback port that `fetch` can actually reach.
 *
 * Hardened Node builds refuse to connect to a set of well-known service ports
 * (they fail with "bad port"), and `listen(0)` can be handed one of those at
 * random. We probe the bound port through `/v1/__stats` — which never records
 * itself and answers even in black-hole / forced-failure modes — and re-bind on
 * a fresh port when the probe cannot connect, so tests and acceptance checks
 * never flake on an unlucky port assignment.
 */
/**
 * Bind `server` to a port the probe accepts, re-binding (on a fresh random
 * port) while it does not. Exported for tests: the probe is injectable so the
 * re-bind path can be exercised without waiting for an unlucky port.
 */
export async function listenReachable(
  server: Server,
  probe: (baseUrl: string) => Promise<boolean> = portUsable,
  maxAttempts = 6,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await listenOnce(server);
    const { port } = server.address() as AddressInfo;
    if (await probe(`http://127.0.0.1:${String(port)}/v1`)) return;
    if (attempt >= maxAttempts) {
      throw new Error("fake server could not bind a port that fetch can reach");
    }
    await closeOnce(server);
  }
}

function listenOnce(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    function onListening(): void {
      server.removeListener("error", onError);
      resolve();
    }
    function onError(err: Error): void {
      server.removeListener("listening", onListening);
      reject(err);
    }
    server.once("listening", onListening);
    server.once("error", onError);
    server.listen(0, "127.0.0.1");
  });
}

function closeOnce(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/** True when `fetch` can complete a request to the port (any HTTP response counts). */
async function portUsable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/__stats`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false; // "bad port" or a connection error: this port is unusable for fetch
  }
}

/**
 * Minimal OpenAI-compatible server for tests: GET /v1/models and streamed
 * POST /v1/chat/completions. Also serves GET /v1/__stats (in-flight counters
 * and the recorded request log, API key stripped) so concurrency caps and
 * request bodies can be observed from outside the process, e.g. by acceptance
 * checks running the packaged CLI against this fixture.
 */
export async function startFakeOpenAiServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const model = opts.model ?? "fake-model";
  const tokens = opts.tokens ?? ["Hello", ",", " world", "!"];
  const requests: RecordedRequest[] = [];
  let inFlight = 0;
  let inFlightPeak = 0;
  let chatCompletions = 0;
  let chatFailed = 0;

  const statsSnapshot = (): FakeServerStats => ({
    inFlight,
    inFlightPeak,
    chatCompletions,
    chatFailed,
    requests: requests.map((r) => {
      const headers = { ...r.headers };
      delete headers.authorization; // the stats surface never exposes the API key
      return { method: r.method, url: r.url, headers, ...(r.body !== undefined ? { body: r.body } : {}) };
    }),
  });

  const server: Server = createServer((req, res) => {
    res.on("error", () => undefined); // a client that aborts mid-stream must never crash the fixture
    if (req.url === "/v1/__stats") {
      // The stats endpoint does not record itself; it stays observable even when
      // failStatus is set, so forced-failure modes can still be inspected.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(statsSnapshot()));
      return;
    }
    const bodyChunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
    req.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers[name] = value;
        else if (Array.isArray(value)) headers[name] = value.join(", ");
      }
      requests.push({
        method: req.method ?? "?",
        url: req.url ?? "?",
        headers,
        ...(bodyChunks.length > 0 ? { body: Buffer.concat(bodyChunks).toString("utf8") } : {}),
      });
      handle(req, res);
    });
  });

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    if (opts.blackHole === true) return; // never respond
    if (opts.failStatus !== undefined) {
      res.writeHead(opts.failStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `forced failure (${String(opts.failStatus)})` } }));
      return;
    }
    const authOk = opts.apiKey === undefined || req.headers.authorization === `Bearer ${opts.apiKey}`;
    if (!authOk || opts.alwaysUnauthorized === true) {
      res.writeHead(401, { "content-type": "application/json" });
      const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (opts.errorBody !== undefined) {
        res.end(opts.errorBody(auth));
      } else {
        const errorBody: Record<string, unknown> = { error: { message: "missing or wrong API key" } };
        if (opts.echoAuthorization === true && auth !== undefined) {
          errorBody.echo = auth;
        }
        res.end(JSON.stringify(errorBody));
      }
    } else if (req.method === "GET" && req.url === "/v1/models" && opts.noModels !== true) {
      const ids = opts.models ?? [model];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model" })) }));
    } else if (req.method === "POST" && req.url === "/v1/chat/completions") {
      chatCompletions += 1;
      inFlight += 1;
      if (inFlight > inFlightPeak) inFlightPeak = inFlight;
      res.on("close", () => {
        inFlight -= 1; // fires after the response ends or the client aborts
      });
      void (async () => {
        const failEvery = opts.failEveryNth;
        if (failEvery !== undefined && failEvery >= 1 && chatCompletions % failEvery === 0) {
          chatFailed += 1;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `forced failure (every ${String(failEvery)}th request)` } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: object, extra: object = {}) =>
          res.write(
            `data: ${JSON.stringify({
              object: "chat.completion.chunk",
              model,
              choices: [{ index: 0, delta }],
              ...extra,
            })}\n\n`,
          );
        if (opts.malformedStream === "bad-json") {
          const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
          res.write(
            opts.malformedEcho === true && auth !== undefined
              ? `data: {"broken": "${"y".repeat(150)} auth: ${auth}\n\n`
              : `data: {"object": \n\n`,
          );
          res.end();
        } else {
          chunk({ role: "assistant" });
          await sleep(opts.ttftMs ?? 0);
          if (opts.mixedChunk !== undefined) {
            const reasoningField = opts.reasoningField ?? "reasoning";
            chunk({ [reasoningField]: opts.mixedChunk.reasoning, content: opts.mixedChunk.content });
          }
          if (opts.streamError !== undefined) {
            const first = tokens[0];
            if (first !== undefined) chunk({ content: first });
            const message =
              opts.echoAuthorization === true && typeof req.headers.authorization === "string"
                ? `${opts.streamError.message} (received ${req.headers.authorization})`
                : opts.streamError.message;
            const errorChunk =
              opts.streamError.legacy === true
                ? {
                    object: "error",
                    message,
                    ...(opts.streamError.code !== undefined ? { code: opts.streamError.code } : {}),
                  }
                : {
                    error: {
                      message,
                      ...(opts.streamError.code !== undefined ? { code: opts.streamError.code } : {}),
                    },
                  };
            res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
            res.end("data: [DONE]\n\n");
            return;
          }
          const reasoning = opts.reasoningTokens ?? [];
          const reasoningField = opts.reasoningField ?? "reasoning";
          for (const r of reasoning) {
            chunk({ [reasoningField]: r });
            await sleep(opts.interTokenMs ?? 0);
          }
          for (const [i, token] of tokens.entries()) {
            if (i > 0) await sleep(opts.interTokenMs ?? 0);
            const last = i === tokens.length - 1;
            if (opts.usageOnContent === true && last) {
              const completionTokens = tokens.length + reasoning.length;
              chunk(
                { content: token },
                {
                  finish_reason: "stop",
                  usage: { prompt_tokens: 5, completion_tokens: completionTokens, total_tokens: 5 + completionTokens },
                },
              );
            } else {
              chunk({ content: token });
            }
          }
          if (opts.malformedStream === "no-done") {
            res.end();
            return;
          }
          if (opts.noUsage !== true && opts.usageOnContent !== true) {
            const completionTokens = tokens.length + (opts.reasoningTokens?.length ?? 0);
            res.write(
              `data: ${JSON.stringify({
                object: "chat.completion.chunk",
                model,
                choices: [],
                usage: { prompt_tokens: 5, completion_tokens: completionTokens, total_tokens: 5 + completionTokens },
              })}\n\n`,
            );
          }
          res.end("data: [DONE]\n\n");
        }
      })();
    } else {
      res.writeHead(404).end();
    }
  };

  await listenReachable(server);
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    stats: statsSnapshot,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
