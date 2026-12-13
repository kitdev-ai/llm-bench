import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

describe("fake OpenAI-compatible server", () => {
  let server: FakeServer;
  beforeAll(async () => {
    server = await startFakeOpenAiServer({ apiKey: "test-key" });
  });
  afterAll(() => server.close());

  it("lists models", async () => {
    const res = await fetch(`${server.baseUrl}/models`, { headers: { authorization: "Bearer test-key" } });
    expect(await res.json()).toMatchObject({ data: [{ id: "fake-model" }] });
  });

  it("rejects a wrong key", async () => {
    const res = await fetch(`${server.baseUrl}/models`);
    expect(res.status).toBe(401);
  });

  it("streams chat chunks with usage and [DONE]", async () => {
    const res = await fetch(`${server.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer test-key", "content-type": "application/json" },
      body: JSON.stringify({ model: "fake-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const body = await res.text();
    expect(body).toContain('"content":"Hello"');
    expect(body).toContain('"completion_tokens":4');
    expect(body.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
});
