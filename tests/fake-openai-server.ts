import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeServerOptions {
  model?: string;
  /** Content chunks streamed per completion. */
  tokens?: string[];
  /** Delay before the first content chunk, ms. */
  ttftMs?: number;
  /** Delay between content chunks, ms. */
  interTokenMs?: number;
  /** If set, requests must send `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
}

export interface FakeServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal OpenAI-compatible server for tests: GET /v1/models and streamed POST /v1/chat/completions. */
export async function startFakeOpenAiServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const model = opts.model ?? "fake-model";
  const tokens = opts.tokens ?? ["Hello", ",", " world", "!"];
  const server: Server = createServer((req, res) => {
    if (opts.apiKey && req.headers.authorization !== `Bearer ${opts.apiKey}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "missing or wrong API key" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      void (async () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (delta: object, extra: object = {}) =>
          res.write(
            `data: ${JSON.stringify({ object: "chat.completion.chunk", model, choices: [{ index: 0, delta }], ...extra })}\n\n`,
          );
        chunk({ role: "assistant" });
        await sleep(opts.ttftMs ?? 0);
        for (const [i, t] of tokens.entries()) {
          if (i > 0) await sleep(opts.interTokenMs ?? 0);
          chunk({ content: t });
        }
        res.write(
          `data: ${JSON.stringify({
            object: "chat.completion.chunk",
            model,
            choices: [],
            usage: { prompt_tokens: 5, completion_tokens: tokens.length, total_tokens: 5 + tokens.length },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      })();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
