import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { listenReachable, startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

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

  it("lists exactly the ids given via the models option", async () => {
    const s = await startFakeOpenAiServer({ models: ["alpha", "beta"] });
    try {
      const res = await fetch(`${s.baseUrl}/models`);
      expect(await res.json()).toMatchObject({ data: [{ id: "alpha" }, { id: "beta" }] });
    } finally {
      await s.close();
    }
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

function chatPost(baseUrl: string, authorization?: string): Promise<Response> {
  return fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization !== undefined ? { authorization: `Bearer ${authorization}` } : {}),
    },
    body: JSON.stringify({ model: "fake-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
}

describe("fake server in-flight counter", () => {
  it("peaks at the number of concurrent slow streams and returns to 0", async () => {
    const s = await startFakeOpenAiServer({ ttftMs: 200, interTokenMs: 20 });
    try {
      await Promise.all(
        [chatPost(s.baseUrl), chatPost(s.baseUrl), chatPost(s.baseUrl)].map((p) => p.then((r) => r.text())),
      );
      const stats = s.stats();
      expect(stats.inFlightPeak).toBe(3);
      expect(stats.inFlight).toBe(0);
      expect(stats.chatCompletions).toBe(3);
    } finally {
      await s.close();
    }
  });

  it("stays at 1 for sequential requests", async () => {
    const s = await startFakeOpenAiServer({ interTokenMs: 10 });
    try {
      for (let i = 0; i < 3; i++) await (await chatPost(s.baseUrl)).text();
      expect(s.stats().inFlightPeak).toBe(1);
      expect(s.stats().chatCompletions).toBe(3);
    } finally {
      await s.close();
    }
  });

  it("counts aborted streams as finished once the connection closes", async () => {
    const s = await startFakeOpenAiServer({ ttftMs: 5000 });
    try {
      const controller = new AbortController();
      const res = await fetch(`${s.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "fake-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: controller.signal,
      });
      expect(s.stats().inFlight).toBe(1); // stream open, first token still 5 s away
      controller.abort();
      await res.body?.cancel().catch(() => undefined);
      await vi.waitFor(() => expect(s.stats().inFlight).toBe(0));
    } finally {
      await s.close();
    }
  });
});

describe("fake server failEveryNth", () => {
  it("fails every 2nd chat completion with 500, leaving the others intact", async () => {
    const s = await startFakeOpenAiServer({ failEveryNth: 2 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await chatPost(s.baseUrl)).status);
      expect(statuses).toEqual([200, 500, 200, 500, 200]);
      const stats = s.stats();
      expect(stats.chatCompletions).toBe(5);
      expect(stats.chatFailed).toBe(2);
    } finally {
      await s.close();
    }
  });

  it("does not affect /v1/models", async () => {
    const s = await startFakeOpenAiServer({ failEveryNth: 1 });
    try {
      const res = await fetch(`${s.baseUrl}/models`);
      expect(res.status).toBe(200);
    } finally {
      await s.close();
    }
  });
});

describe("fake server __stats endpoint", () => {
  it("reports counters and the recorded request log", async () => {
    const s = await startFakeOpenAiServer();
    try {
      await (await chatPost(s.baseUrl)).text();
      const res = await fetch(`${s.baseUrl}/__stats`);
      expect(res.status).toBe(200);
      const stats = (await res.json()) as ReturnType<FakeServer["stats"]>;
      expect(stats.chatCompletions).toBe(1);
      expect(stats.requests).toHaveLength(1);
      expect(stats.requests[0]?.url).toBe("/v1/chat/completions");
    } finally {
      await s.close();
    }
  });

  it("never exposes the Authorization header, in the endpoint or the snapshot", async () => {
    const s = await startFakeOpenAiServer({ apiKey: "SENTINEL-KEY" });
    try {
      await (await chatPost(s.baseUrl, "SENTINEL-KEY")).text();
      // The in-process log keeps the header for auth assertions in other tests.
      expect(s.requests.some((r) => r.headers.authorization === "Bearer SENTINEL-KEY")).toBe(true);
      const body = await (await fetch(`${s.baseUrl}/__stats`)).text();
      expect(body).not.toContain("SENTINEL-KEY");
      const stats = s.stats();
      expect(JSON.stringify(stats)).not.toContain("SENTINEL-KEY");
      expect(stats.requests[0]?.headers.authorization).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  it("does not record itself in the request log", async () => {
    const s = await startFakeOpenAiServer();
    try {
      await fetch(`${s.baseUrl}/__stats`);
      await fetch(`${s.baseUrl}/__stats`);
      const stats = s.stats();
      expect(stats.requests).toHaveLength(0);
    } finally {
      await s.close();
    }
  });
});

describe("fake server port reachability (listenReachable)", () => {
  it("re-binds on a fresh port when the first one is unusable", async () => {
    const server = createServer();
    const probed: string[] = [];
    let calls = 0;
    const probe = async (baseUrl: string): Promise<boolean> => {
      calls += 1;
      probed.push(baseUrl);
      return calls >= 2; // first port "unusable" (e.g. a blocked "bad port"), second accepted
    };
    await listenReachable(server, probe, 5);
    expect(calls).toBe(2);
    expect(probed[0]).not.toBe(probed[1]); // rebound to a different port
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("gives up after maxAttempts when no port is usable", async () => {
    const server = createServer();
    let calls = 0;
    const probe = async (): Promise<boolean> => {
      calls += 1;
      return false;
    };
    await expect(listenReachable(server, probe, 3)).rejects.toThrow(/could not bind/);
    expect(calls).toBe(3);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("starts every fake server on a port fetch can reach", async () => {
    // Regression guard for the "bad port" flake: the fixture's own startup probe
    // must leave us with a baseUrl that a real fetch succeeds against.
    const s = await startFakeOpenAiServer();
    try {
      const res = await fetch(`${s.baseUrl}/__stats`);
      expect(res.ok).toBe(true);
    } finally {
      await s.close();
    }
  });
});
