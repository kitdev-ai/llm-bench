import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeServerOptions {
  model?: string;
  /** Content chunks streamed per completion. */
  tokens?: string[];
  /** Reasoning (thinking) deltas streamed before content tokens; counted as generated tokens. */
  reasoningTokens?: string[];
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

export interface FakeServer {
  baseUrl: string;
  /** Every request received, in order, with headers and body. */
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal OpenAI-compatible server for tests: GET /v1/models and streamed POST /v1/chat/completions. */
export async function startFakeOpenAiServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const model = opts.model ?? "fake-model";
  const tokens = opts.tokens ?? ["Hello", ",", " world", "!"];
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    res.on("error", () => undefined); // a client that aborts mid-stream must never crash the fixture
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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
    } else if (req.method === "POST" && req.url === "/v1/chat/completions") {
      void (async () => {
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

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
