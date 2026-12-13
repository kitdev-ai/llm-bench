import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/commands/run.js";
import type { Io } from "../src/lib/io.js";
import { startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

const SENTINEL = "SENTINEL-KEY-7b2c";

function fakeIo(env: Record<string, string | undefined> = {}, opts: { stderrIsTty?: boolean; cwd?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env,
    cwd: opts.cwd ?? "/",
    ...(opts.stderrIsTty !== undefined ? { stderrIsTty: opts.stderrIsTty } : {}),
  };
  return { io, out, err };
}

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

/** Parse the stdout of a --json run; throws when stdout is not exactly one JSON object. */
function parseJson(out: string[]): Record<string, unknown> {
  const text = out.join("");
  const parsed = JSON.parse(text) as Record<string, unknown>;
  expect(text.trim().startsWith("{")).toBe(true); // nothing precedes the object
  expect(text.trim().endsWith("}")).toBe(true); // nothing follows it
  return parsed;
}

function sampleList(parsed: Record<string, unknown>): Array<Record<string, unknown>> {
  return parsed.samples as Array<Record<string, unknown>>;
}

function summaryOf(parsed: Record<string, unknown>): Record<string, unknown> {
  return parsed.summary as Record<string, unknown>;
}

function recordedBodies(s: FakeServer): Array<Record<string, unknown>> {
  return s.requests
    .filter((r) => r.url === "/v1/chat/completions" && r.body !== undefined)
    .map((r) => JSON.parse(r.body ?? "{}") as Record<string, unknown>);
}

describe("run command: defaults and load flags (PRD S1)", () => {
  it("sends 10 measured requests plus 1 warmup and exits 0 with the summary table", async () => {
    const s = await server();
    const { io, out, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model" }, io)).toBe(0);
    expect(s.stats().chatCompletions).toBe(11); // 10 measured + 1 warmup
    const stdout = out.join("");
    expect(stdout).toContain("model=fake-model");
    expect(stdout).toContain("requests=10");
    expect(stdout).toContain("(+1 warmup)");
    expect(stdout).toContain("concurrency=1");
    expect(stdout).toContain("max_tokens=256");
    expect(stdout).toContain("TTFT");
    expect(stdout).toContain("Latency");
    expect(stdout).toContain("tok/s");
    expect(stdout).toContain("Throughput");
    expect(err.join("")).toBe(""); // no progress when stderr is not a TTY
  });

  it("honours --requests, --warmup and --max-tokens", async () => {
    const s = await server();
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 3, warmup: 2, maxTokens: 64 }, io)).toBe(0);
    expect(s.stats().chatCompletions).toBe(5); // 3 measured + 2 warmup
    const bodies = recordedBodies(s);
    expect(bodies).toHaveLength(5);
    for (const body of bodies) expect(body.max_tokens).toBe(64);
  });

  it("keeps at most --concurrency requests in flight", async () => {
    const s = await server({ ttftMs: 150, interTokenMs: 10 });
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 6, concurrency: 3, warmup: 0 }, io)).toBe(0);
    expect(s.stats().inFlightPeak).toBeLessThanOrEqual(3);
    expect(s.stats().chatCompletions).toBe(6);
  });

  it("excludes warmup from samples", async () => {
    const s = await server();
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 3, json: true }, io)).toBe(0);
    expect(s.stats().chatCompletions).toBe(5); // warmup ran…
    const parsed = parseJson(out);
    expect(sampleList(parsed)).toHaveLength(2); // …but is not in samples
    expect(summaryOf(parsed).requests).toBe(2);
  });

  it("times a slow stream within +-20% of the known delays", async () => {
    const s = await server({ ttftMs: 200, interTokenMs: 50 }); // 4 default content tokens
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 3, warmup: 0, json: true }, io)).toBe(0);
    for (const sample of sampleList(parseJson(out))) {
      const ttft = sample.ttft_ms as number;
      const latency = sample.latency_ms as number;
      const decode = sample.decode_tokens_per_sec as number;
      expect(ttft).toBeGreaterThanOrEqual(160);
      expect(ttft).toBeLessThanOrEqual(240);
      expect(latency).toBeGreaterThanOrEqual(280); // ~200 + 3*50
      expect(latency).toBeLessThanOrEqual(420);
      expect(decode).toBeGreaterThanOrEqual(16); // ~1000/50 = 20 tok/s
      expect(decode).toBeLessThanOrEqual(24);
    }
  });

  it("uses the built-in default prompt when neither --prompt nor --prompt-file is given", async () => {
    const s = await server();
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0 }, io)).toBe(0);
    const bodies = recordedBodies(s);
    const messages = bodies[0]?.messages as Array<Record<string, unknown>> | undefined;
    const message = messages?.[0];
    expect(message?.role).toBe("user");
    expect(typeof message?.content).toBe("string");
    expect(String(message?.content ?? "").length).toBeGreaterThan(0);
  });
});

describe("run command: prompts (PRD S1.4)", () => {
  it("sends --prompt as the user message", async () => {
    const s = await server();
    const { io } = fakeIo();
    expect(
      await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, prompt: "hello world" }, io),
    ).toBe(0);
    const bodies = recordedBodies(s);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect((body.messages as Array<Record<string, unknown>>)[0]).toMatchObject({
        role: "user",
        content: "hello world",
      });
    }
  });

  it("uses --prompt-file round-robin, one prompt per line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-bench-test-"));
    const file = join(dir, "prompts.txt");
    writeFileSync(file, "line1\nline2\n");
    const s = await server();
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 4, warmup: 0, promptFile: file }, io)).toBe(
      0,
    );
    const contents = recordedBodies(s).map((body) => (body.messages as Array<Record<string, unknown>>)[0]?.content);
    expect(contents).toEqual(["line1", "line2", "line1", "line2"]);
  });
});

describe("run command: failure handling (PRD S1, S3.6)", () => {
  it("exits 1 when all requests fail, with the JSON result still on stdout", async () => {
    const s = await server({ failStatus: 500 });
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, json: true }, io)).toBe(1);
    const parsed = parseJson(out);
    const summary = summaryOf(parsed);
    expect(summary.ok).toBe(0);
    expect(summary.failed).toBe(2);
    expect(summary.errors).toEqual({ http_5xx: 2 });
    for (const sample of sampleList(parsed)) {
      expect(sample.ok).toBe(false);
      expect(sample.error_kind).toBe("http_5xx");
    }
  });

  it("exits 1 with a one-line hint when all requests fail in human mode", async () => {
    const s = await server({ failStatus: 500 });
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0 }, io)).toBe(1);
    const stderr = err.join("");
    expect(stderr.trim().split("\n")).toHaveLength(1);
    expect(stderr).not.toMatch(/\bat\s+/); // no stack trace
  });

  it("exits 0 when at least one request succeeded despite failures", async () => {
    const s = await server({ failEveryNth: 2 });
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 4, warmup: 0, json: true }, io)).toBe(0);
    const parsed = parseJson(out);
    const samples = sampleList(parsed);
    expect(samples.filter((x) => x.ok === true)).toHaveLength(2);
    expect(samples.filter((x) => x.error_kind === "http_5xx")).toHaveLength(2);
    expect(summaryOf(parsed).failed).toBe(2);
  });

  it("classifies a timeout from a black-hole endpoint", async () => {
    const s = await server({ blackHole: true });
    const { io, out } = fakeIo();
    expect(
      await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, timeout: 1, json: true }, io),
    ).toBe(1);
    const parsed = parseJson(out);
    expect(sampleList(parsed)[0]?.error_kind).toBe("timeout");
    expect(summaryOf(parsed).errors).toEqual({ timeout: 1 });
  });

  it("exits 1 with a hint when the endpoint is unreachable", async () => {
    const s = await server();
    await s.close();
    openServers = openServers.filter((x) => x !== s);
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0 }, io)).toBe(1);
    expect(err.join("")).toContain("server");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });

  it("runs warmup even when it fails, and lets measured requests decide the exit code", async () => {
    // Every 2nd request fails: with warmup 1 + measured 2, the warmup may or may
    // not fail; the exit code follows the measured requests (1 of 2 succeeds).
    const s = await server({ failEveryNth: 2 });
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 1, json: true }, io)).toBe(0);
    expect(s.stats().chatCompletions).toBe(3);
  });
});

describe("run command: --json output (PRD S1.5)", () => {
  it("prints exactly one JSON object with config, samples and summary", async () => {
    const s = await server({ apiKey: SENTINEL });
    const { io, out } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 1, json: true }, io)).toBe(0);
    const parsed = parseJson(out); // throws unless stdout is exactly one JSON object
    expect(parsed.schema_version).toBe(1);
    expect(parsed.config).toMatchObject({
      base_url: s.baseUrl,
      model: "fake-model",
      requests: 2,
      concurrency: 1,
      warmup: 1,
      max_tokens: 256,
    });
    expect(sampleList(parsed)).toHaveLength(2);
    expect(summaryOf(parsed).requests).toBe(2);
    expect(summaryOf(parsed).ok).toBe(2);
  });

  it("keeps secrets out of config and never prints the API key", async () => {
    const s = await server({ apiKey: SENTINEL });
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, json: true }, io)).toBe(0);
    const text = out.join("") + err.join("");
    expect(text).not.toContain(SENTINEL);
    const config = parseJson(out).config as Record<string, unknown>;
    expect(JSON.stringify(config)).not.toContain("api_key");
    expect(JSON.stringify(config)).not.toContain("apiKey");
  });

  it("marks token_counts estimated when the server omits usage", async () => {
    const s = await server({ noUsage: true });
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, json: true }, io)).toBe(0);
    const parsed = parseJson(out);
    expect(summaryOf(parsed).token_counts).toBe("estimated");
    for (const sample of sampleList(parsed)) {
      expect(sample.token_counts).toBe("estimated");
      expect(sample.completion_tokens).toBe(4); // counted from the generated deltas
    }
  });

  it("reports token_counts server when usage is present", async () => {
    const s = await server();
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, json: true }, io)).toBe(0);
    const parsed = parseJson(out);
    expect(summaryOf(parsed).token_counts).toBe("server");
    expect(sampleList(parsed)[0]?.completion_tokens).toBe(4);
  });
});

describe("run command: progress (PRD S1, section 4)", () => {
  it("writes a progress bar to stderr when stderr is a TTY", async () => {
    const s = await server();
    const { io, err } = fakeIo({}, { stderrIsTty: true });
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 3, warmup: 0 }, io)).toBe(0);
    const stderr = err.join("");
    expect(stderr).toContain("3/3");
    expect(stderr).toContain("ok=3 failed=0");
    expect(stderr).toContain("[#");
  });

  it("never writes progress with --json, even on a TTY", async () => {
    const s = await server();
    const { io, err } = fakeIo({}, { stderrIsTty: true });
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, json: true }, io)).toBe(0);
    expect(err.join("")).toBe("");
  });

  it("never writes progress when stderr is not a TTY", async () => {
    const s = await server();
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0 }, io)).toBe(0);
    expect(err.join("")).toBe("");
  });
});

describe("run command: model auto-detection (PRD S6.2)", () => {
  it("uses the only model the endpoint lists when --model is omitted", async () => {
    const s = await server({ models: ["alpha"] });
    const { io } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(0);
    const bodies = recordedBodies(s);
    for (const body of bodies) expect(body.model).toBe("alpha");
  });

  it("exits 1 with a --model hint when the endpoint lists several models", async () => {
    const s = await server({ models: ["alpha", "beta"] });
    const { io, out, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("--model");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });

  it("exits 1 with a hint when the endpoint lists no models", async () => {
    const s = await server({ models: [] });
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(err.join("")).toContain("--model");
  });
});

describe("run command: flag validation (PRD S7)", () => {
  const invalid: Array<[string, Parameters<typeof run>[0]]> = [
    ["missing --base-url", {}],
    ["--requests 0", { baseUrl: "http://127.0.0.1:1/v1", requests: 0 }],
    ["--requests -1", { baseUrl: "http://127.0.0.1:1/v1", requests: -1 }],
    ["--requests NaN", { baseUrl: "http://127.0.0.1:1/v1", requests: Number.NaN }],
    ["--concurrency 0", { baseUrl: "http://127.0.0.1:1/v1", concurrency: 0 }],
    ["--warmup -1", { baseUrl: "http://127.0.0.1:1/v1", warmup: -1 }],
    ["--max-tokens 0", { baseUrl: "http://127.0.0.1:1/v1", maxTokens: 0 }],
    ["--timeout 0", { baseUrl: "http://127.0.0.1:1/v1", timeout: 0 }],
    ["--timeout NaN", { baseUrl: "http://127.0.0.1:1/v1", timeout: Number.NaN }],
    [
      "--prompt and --prompt-file together",
      { baseUrl: "http://127.0.0.1:1/v1", prompt: "x", promptFile: "/nonexistent" },
    ],
    ["empty --prompt", { baseUrl: "http://127.0.0.1:1/v1", prompt: "" }],
    ["missing --prompt-file", { baseUrl: "http://127.0.0.1:1/v1", promptFile: "/nonexistent/prompts.txt" }],
  ];

  for (const [name, opts] of invalid) {
    it(`exits 1 with a one-line hint for ${name}`, async () => {
      const { io, out, err } = fakeIo();
      expect(await run(opts, io)).toBe(1);
      expect(out.join("")).toBe(""); // no header, no table
      expect(err.join("").trim().split("\n")).toHaveLength(1);
    });
  }

  it("exits 1 for an empty --prompt-file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-bench-test-"));
    const file = join(dir, "empty.txt");
    writeFileSync(file, "\n\n");
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: "http://127.0.0.1:1/v1", promptFile: file }, io)).toBe(1);
    expect(err.join("")).toContain("prompt");
  });

  it("exits 1 when --api-key-env names an unset variable", async () => {
    const s = await server();
    const { io, err } = fakeIo({ OPENAI_API_KEY: "x" });
    expect(await run({ baseUrl: s.baseUrl, apiKeyEnv: "NOT_SET" }, io)).toBe(1);
    expect(err.join("")).toContain("NOT_SET");
  });

  it("never prints the API key passed through --api-key-env", async () => {
    const s = await server({ apiKey: SENTINEL, failStatus: 500 });
    const { io, out, err } = fakeIo({ MY_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl, apiKeyEnv: "MY_KEY", requests: 1, warmup: 0, json: true }, io)).toBe(1);
    expect(out.join("") + err.join("")).not.toContain(SENTINEL);
  });
});
