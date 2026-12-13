import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { listModels, streamChat } from "../src/lib/client.js";
import { HttpError, LlmBenchError } from "../src/lib/errors.js";
import { startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

const MESSAGES = [{ role: "user", content: "hi" }] as const;

let openServers: FakeServer[] = [];
afterEach(async () => {
  await Promise.all(openServers.map((s) => s.close()));
  openServers = [];
});

async function server(opts: Parameters<typeof startFakeOpenAiServer>[0] = {}): Promise<FakeServer> {
  const s = await startFakeOpenAiServer(opts);
  openServers.push(s);
  return s;
}

describe("streamChat", () => {
  it("returns the streamed text, usage and timings", async () => {
    const s = await server({ tokens: ["Hello", ",", " world", "!"], ttftMs: 5, interTokenMs: 2 });
    const result = await streamChat({ baseUrl: s.baseUrl, apiKey: "k", model: "fake-model", messages: [...MESSAGES] });
    expect(result.text).toBe("Hello, world!");
    expect(result.usage).toEqual({ prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 });
    expect(result.timings.tokens.map((t) => t.text)).toEqual(["Hello", ",", " world", "!"]);
    expect(result.timings.firstTokenMs).toBe(result.timings.tokens[0]?.ms);
  });

  it("times requests with start <= first token <= end", async () => {
    const s = await server({ tokens: ["a", "b", "c"], ttftMs: 10, interTokenMs: 5 });
    const { timings } = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    const { startMs, firstTokenMs, endMs, tokens } = timings;
    expect(startMs).toBeLessThanOrEqual(firstTokenMs ?? Number.POSITIVE_INFINITY);
    expect(firstTokenMs ?? Number.NaN).toBeLessThanOrEqual(endMs);
    expect(endMs).toBeGreaterThanOrEqual(startMs);
    for (const token of tokens) {
      expect(token.ms).toBeGreaterThanOrEqual(startMs);
      expect(token.ms).toBeLessThanOrEqual(endMs);
    }
    for (let i = 1; i < tokens.length; i++) {
      expect(tokens[i]?.ms).toBeGreaterThanOrEqual(tokens[i - 1]?.ms ?? 0);
    }
  });

  it("sends stream:true and stream_options.include_usage:true", async () => {
    const s = await server();
    await streamChat({
      baseUrl: s.baseUrl,
      apiKey: "secret-key",
      model: "fake-model",
      messages: [...MESSAGES],
      maxTokens: 64,
    });
    const req = s.requests[0];
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/v1/chat/completions");
    expect(req?.headers.authorization).toBe("Bearer secret-key");
    expect(req?.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(req?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "fake-model",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 64,
    });
  });

  it("works without an API key and sends no Authorization header", async () => {
    const s = await server();
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.text).toBe("Hello, world!");
    expect(s.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("returns usage null when the server sends no usage chunk", async () => {
    const s = await server({ noUsage: true });
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.text).toBe("Hello, world!");
    expect(result.usage).toBeNull();
  });

  it("captures usage sent on a content chunk, not only a separate final chunk", async () => {
    const s = await server({ usageOnContent: true });
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.text).toBe("Hello, world!");
    expect(result.usage).toEqual({ prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 });
  });

  it("records reasoning deltas as generated tokens, separate from content", async () => {
    const s = await server({ reasoningTokens: ["think ", "more"], tokens: ["answer"], ttftMs: 5, interTokenMs: 5 });
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.text).toBe("answer");
    expect(result.reasoningText).toBe("think more");
    expect(result.timings.tokens.map((t) => t.kind)).toEqual(["reasoning", "reasoning", "content"]);
    expect(result.timings.tokens.map((t) => t.text)).toEqual(["think ", "more", "answer"]);
    // firstTokenMs = first generated token of any kind (TTFT); firstContentMs = TTFC.
    expect(result.timings.firstTokenMs).toBe(result.timings.tokens[0]?.ms);
    expect(result.timings.firstContentMs).toBe(result.timings.tokens[2]?.ms);
    expect(result.timings.firstTokenMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      result.timings.firstContentMs ?? Number.NEGATIVE_INFINITY,
    );
    // usage counts reasoning tokens as generated
    expect(result.usage?.completion_tokens).toBe(3);
  });

  it("accepts the delta.reasoning_content spelling (vLLM/DeepSeek)", async () => {
    const s = await server({ reasoningTokens: ["hmm"], reasoningField: "reasoning_content", tokens: ["ok"] });
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.reasoningText).toBe("hmm");
    expect(result.text).toBe("ok");
    expect(result.timings.tokens.map((t) => t.kind)).toEqual(["reasoning", "content"]);
  });

  it("keeps both fragments when one chunk carries reasoning and content (issue #11)", async () => {
    // vLLM's reasoning parser can emit both at the </think> transition; the
    // reasoning fragment must not be dropped.
    const s = await server({ mixedChunk: { reasoning: "thinking…", content: "A" }, tokens: ["B"] });
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    expect(result.reasoningText).toBe("thinking…");
    expect(result.text).toBe("AB");
    // One token entry per fragment; the mixed chunk's two fragments share a timestamp.
    expect(result.timings.tokens.map((t) => t.kind)).toEqual(["reasoning", "content", "content"]);
    expect(result.timings.tokens[0]?.ms).toBe(result.timings.tokens[1]?.ms);
    expect(result.timings.firstTokenMs).toBe(result.timings.tokens[0]?.ms);
    expect(result.timings.firstContentMs).toBe(result.timings.tokens[1]?.ms);
  });

  it("streams slowly without losing tokens or order", async () => {
    const s = await server({ tokens: ["a", "b", "c"], ttftMs: 40, interTokenMs: 25 });
    const start = performance.now();
    const result = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] });
    const elapsed = performance.now() - start;
    expect(result.text).toBe("abc");
    expect(result.timings.tokens).toHaveLength(3);
    // setTimeout never fires early, so the nominal delays are a hard lower bound.
    expect(result.timings.endMs - result.timings.startMs).toBeGreaterThanOrEqual(80);
    expect(result.timings.firstTokenMs ?? 0).toBeGreaterThanOrEqual(result.timings.startMs + 30);
    expect(elapsed).toBeGreaterThanOrEqual(80);
  });

  it("throws http_4xx for 401", async () => {
    const s = await server({ apiKey: "server-key" });
    const err = await streamChat({ baseUrl: s.baseUrl, apiKey: "wrong", model: "m", messages: [...MESSAGES] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe("http_4xx");
    expect((err as HttpError).status).toBe(401);
    expect((err as HttpError).hint).toContain("API key");
  });

  it("throws http_5xx for 500", async () => {
    const s = await server({ failStatus: 500 });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe("http_5xx");
    expect((err as HttpError).status).toBe(500);
  });

  it("rejects an in-band stream error instead of resolving with partial text", async () => {
    const s = await server({ streamError: { message: "engine dead", code: 500 } });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("http_5xx");
    expect(String((err as Error).message)).toContain("engine dead");
  });

  it("classifies an in-band error without a numeric code as malformed_stream", async () => {
    const s = await server({ streamError: { message: "engine dead" } });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("malformed_stream");
    expect(String((err as Error).message)).toContain("engine dead");
  });

  it('handles the legacy vLLM in-band error shape ({object: "error"})', async () => {
    const s = await server({ streamError: { message: "cuda oom", code: 503, legacy: true } });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe("http_5xx");
    expect((err as HttpError).status).toBe(503);
    expect(String((err as Error).message)).toContain("cuda oom");
  });

  it("redacts the API key from in-band error messages", async () => {
    const s = await server({ streamError: { message: "engine dead", code: 500 }, echoAuthorization: true });
    const err = await streamChat({
      baseUrl: s.baseUrl,
      apiKey: "SENTINEL-KEY-9f3a",
      model: "m",
      messages: [...MESSAGES],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect(String((err as Error).message)).not.toContain("SENTINEL-KEY-9f3a");
    expect(String((err as Error).message)).toContain("[redacted]");
  });

  it("throws malformed_stream for unparseable JSON", async () => {
    const s = await server({ malformedStream: "bad-json" });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("malformed_stream");
  });

  it("throws malformed_stream when the stream ends without [DONE]", async () => {
    const s = await server({ malformedStream: "no-done" });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("malformed_stream");
  });

  it("throws timeout when the server stalls past timeoutMs", async () => {
    const s = await server({ ttftMs: 2000 });
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES], timeoutMs: 60 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("timeout");
  });

  it("throws network when the server is unreachable", async () => {
    const s = await server();
    await s.close();
    openServers = openServers.filter((x) => x !== s);
    const err = await streamChat({ baseUrl: s.baseUrl, model: "m", messages: [...MESSAGES] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("network");
    expect((err as LlmBenchError).hint).toContain("--base-url");
  });

  it("cancels the response body when it throws before consuming it", async () => {
    // A 200 with a wrong content-type and an endless body: the client must throw
    // malformed_stream AND release the socket, so the server sees the close.
    let closed = false;
    const raw = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"not": "a stream"}');
      const interval = setInterval(() => res.write(" ".repeat(64)), 5);
      res.on("close", () => {
        closed = true;
        clearInterval(interval);
      });
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
    const { port } = raw.address() as AddressInfo;
    const err = await streamChat({
      baseUrl: `http://127.0.0.1:${String(port)}/v1`,
      model: "m",
      messages: [...MESSAGES],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("malformed_stream");
    const deadline = Date.now() + 1000;
    while (!closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    raw.close();
    expect(closed).toBe(true);
  });

  it("never puts the API key into error messages, even when the server echoes it back", async () => {
    const s = await server({ apiKey: "server-key", echoAuthorization: true });
    const err = await streamChat({
      baseUrl: s.baseUrl,
      apiKey: "SENTINEL-KEY-9f3a",
      model: "m",
      messages: [...MESSAGES],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(String((err as Error).message)).not.toContain("SENTINEL-KEY-9f3a");
    expect(String((err as Error).message)).toContain("[redacted]");
  });

  it("redacts the API key before the snippet cut in malformed-stream errors", async () => {
    const sentinel = "SENTINEL-KEY-0123456789abcdefghijklmnopqrstuvwxyz";
    const s = await server({ malformedStream: "bad-json", malformedEcho: true });
    const err = await streamChat({
      baseUrl: s.baseUrl,
      apiKey: sentinel,
      model: "m",
      messages: [...MESSAGES],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("malformed_stream");
    expect(String((err as Error).message)).not.toContain("SENTINEL");
    expect(String((err as Error).message)).toContain("[redacted]");
  });
});

describe("listModels", () => {
  it("lists model ids", async () => {
    const s = await server({ model: "alpha" });
    await expect(listModels({ baseUrl: s.baseUrl, apiKey: "k" })).resolves.toEqual(["alpha"]);
    expect(s.requests[0]?.headers.authorization).toBe("Bearer k");
  });

  it("works without an API key", async () => {
    const s = await server();
    await expect(listModels({ baseUrl: s.baseUrl })).resolves.toEqual(["fake-model"]);
    expect(s.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("throws http_4xx with an API-key hint for 401", async () => {
    const s = await server({ apiKey: "server-key" });
    const err = await listModels({ baseUrl: s.baseUrl, apiKey: "wrong" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe("http_4xx");
    expect((err as HttpError).status).toBe(401);
    expect((err as HttpError).hint).toContain("API key");
  });

  it("redacts the API key before the snippet cut, so a key crossing the 200-char boundary cannot leak", async () => {
    // The key starts at ~char 183 of the body and runs past the 200-char snippet cut.
    const sentinel = "SENTINEL-KEY-0123456789abcdefghijklmnopqrstuvwxyz";
    const s = await server({
      apiKey: "server-key",
      errorBody: (auth) => JSON.stringify({ error: { message: `${"x".repeat(150)} got ${auth ?? "none"}` } }),
    });
    const err = await listModels({ baseUrl: s.baseUrl, apiKey: sentinel }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(String((err as Error).message)).not.toContain("SENTINEL");
    expect(String((err as Error).message)).toContain("[redacted]");
  });

  it("throws http_4xx with a --base-url hint for 404", async () => {
    const s = await server({ noModels: true });
    const err = await listModels({ baseUrl: s.baseUrl }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).kind).toBe("http_4xx");
    expect((err as HttpError).status).toBe(404);
    expect((err as HttpError).hint).toContain("--base-url");
  });

  it("throws network when the server is unreachable", async () => {
    const s = await server();
    await s.close();
    openServers = openServers.filter((x) => x !== s);
    const err = await listModels({ baseUrl: s.baseUrl }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("network");
  });

  it("times out against a server that accepts the connection and never answers", async () => {
    const s = await server({ blackHole: true });
    const err = await listModels({ baseUrl: s.baseUrl, timeoutMs: 80 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect((err as LlmBenchError).kind).toBe("timeout");
  }, 10_000);
});
