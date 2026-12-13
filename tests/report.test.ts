/**
 * M4 reports (issue #6, PRD S4): report.json schema, Markdown/HTML renderers,
 * `run --out --format`, `--save-responses` and the `report` re-render command.
 * Behaviour is driven through the real commands against the fake server and
 * through the pure renderers with pinned fixtures — never by mirroring code.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as runCommand } from "../src/commands/run.js";
import { run as reportCommand } from "../src/commands/report.js";
import { buildReport, parseFormats, parseReport, type ReportJson } from "../src/lib/report.js";
import { renderHtml } from "../src/lib/render-html.js";
import { renderMarkdown } from "../src/lib/render-markdown.js";
import { measureRequest } from "../src/lib/metrics.js";
import { VERSION } from "../src/lib/meta.js";
import type { Io } from "../src/lib/io.js";
import { startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

const SENTINEL = "SENTINEL-KEY-m4reports";

function fakeIo(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env,
    cwd: "/",
  };
  return { io, out, err };
}

const openServers: FakeServer[] = [];
const openDirs: string[] = [];
afterEach(async () => {
  await Promise.all(openServers.map((s) => s.close()));
  openServers.length = 0;
  for (const dir of openDirs) rmSync(dir, { recursive: true, force: true });
  openDirs.length = 0;
});

async function server(opts: Parameters<typeof startFakeOpenAiServer>[0] = {}): Promise<FakeServer> {
  const s = await startFakeOpenAiServer(opts);
  openServers.push(s);
  return s;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "llm-bench-report-"));
  openDirs.push(dir);
  return dir;
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

/** A pinned report fixture for the renderers: 2 successful samples + 1 failed. */
function fixtureReport(): ReportJson {
  return {
    schema_version: 1,
    generated_at: "2026-12-13T00:00:00.000Z",
    config: {
      base_url: "http://127.0.0.1:8000/v1",
      model: "fake-model",
      requests: 3,
      concurrency: 2,
      warmup: 1,
      max_tokens: 256,
      timeout_seconds: 120,
      prompt_source: "default",
    },
    environment: { tool_version: VERSION, node: "v24.0.0", os: "linux", arch: "x64" },
    samples: [
      {
        ok: true,
        ttft_ms: 120.6,
        ttfc_ms: 130.2,
        latency_ms: 450.2,
        completion_tokens: 40,
        prompt_tokens: 5,
        decode_tokens_per_sec: 90.5,
        token_counts: "server",
      },
      {
        ok: true,
        ttft_ms: 98.2,
        ttfc_ms: 110,
        latency_ms: 380.75,
        completion_tokens: 42,
        prompt_tokens: 5,
        decode_tokens_per_sec: 105.3,
        token_counts: "server",
      },
      {
        ok: false,
        error_kind: "http_5xx",
        error_message: "POST http://127.0.0.1:8000/v1/chat/completions returned 500",
      },
    ],
    summary: {
      requests: 3,
      ok: 2,
      failed: 1,
      token_counts: "server",
      ttft_ms: { p50: 109.4, p90: 118.1, p95: 119.6, p99: 120.1 },
      ttfc_ms: { p50: 120.1, p90: 128.04, p95: 129.52, p99: 129.8 },
      latency_ms: { p50: 415.48, p90: 443.15, p95: 447.11, p99: 447.88 },
      decode_tokens_per_sec: { p50: 97.9, p90: 103.6, p95: 104.7, p99: 104.9 },
      throughput_tokens_per_sec: 41.02,
      errors: { http_5xx: 1 },
    },
  };
}

describe("run --out: report files (issue #6, PRD S4.1)", () => {
  it("writes report.json, report.md and report.html with --format json,md,html", async () => {
    const s = await server();
    const dir = tempDir();
    const { io, out, err } = fakeIo();
    const code = await runCommand(
      { baseUrl: s.baseUrl, model: "fake-model", requests: 3, warmup: 0, out: dir, format: "json,md,html" },
      io,
    );
    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(read(join(dir, "report.json"))).toContain('"schema_version": 1');
    expect(read(join(dir, "report.md"))).toContain("fake-model");
    expect(read(join(dir, "report.html"))).toContain("<!doctype html>");
    expect(out.join("")).toContain("Wrote");
    expect(out.join("")).toContain("report.json");
  });

  it("report.json carries schema_version 1, config without secrets, environment, samples and summary", async () => {
    const s = await server({ apiKey: SENTINEL });
    const dir = tempDir();
    const { io } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 3, warmup: 1, out: dir, format: "json" },
        io,
      ),
    ).toBe(0);
    const report = JSON.parse(read(join(dir, "report.json"))) as Record<string, unknown>;
    expect(report.schema_version).toBe(1);
    expect(report.config).toMatchObject({
      base_url: s.baseUrl,
      model: "fake-model",
      requests: 3,
      concurrency: 1,
      warmup: 1,
      max_tokens: 256,
      timeout_seconds: 120,
      prompt_source: "default",
    });
    expect(report.environment).toMatchObject({ tool_version: VERSION, os: expect.any(String) });
    expect((report.environment as Record<string, unknown>).node).toMatch(/^v\d+/);
    expect(report.samples).toHaveLength(3);
    expect(report.summary).toMatchObject({ requests: 3, ok: 3, failed: 0 });
    // The sentinel key must not appear anywhere in the file.
    expect(read(join(dir, "report.json"))).not.toContain(SENTINEL);
    expect(JSON.stringify(report.config)).not.toContain("api_key");
  });

  it("writes all three formats by default and only the requested subset with --format", async () => {
    const s = await server();
    const dirAll = tempDir();
    const dirMd = tempDir();
    const { io } = fakeIo();
    expect(await runCommand({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dirAll }, io)).toBe(
      0,
    );
    expect(readdirSync(dirAll).sort()).toEqual(["report.html", "report.json", "report.md"]);
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dirMd, format: "md" },
        io,
      ),
    ).toBe(0);
    expect(readdirSync(dirMd)).toEqual(["report.md"]);
  });

  it("exits 1 with a one-line hint for an unknown format token and writes nothing", async () => {
    const s = await server();
    const dir = tempDir();
    const { io, err } = fakeIo();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dir, format: "md,txt" },
        io,
      ),
    ).toBe(1);
    expect(err.join("").trim().split("\n")).toHaveLength(1);
    expect(readdirSync(dir)).toEqual([]);
    expect(s.stats().chatCompletions).toBe(0); // validation happens before any request
  });

  it("writes the report even when every request failed (exit 1)", async () => {
    const s = await server({ failStatus: 500 });
    const dir = tempDir();
    const { io } = fakeIo();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, out: dir, format: "json" },
        io,
      ),
    ).toBe(1);
    const report = JSON.parse(read(join(dir, "report.json"))) as Record<string, unknown>;
    expect(report.summary).toMatchObject({ ok: 0, failed: 2 });
  });

  it("keeps --json output exactly one JSON object that equals report.json", async () => {
    const s = await server();
    const dir = tempDir();
    const { io, out } = fakeIo();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, out: dir, format: "json", json: true },
        io,
      ),
    ).toBe(0);
    const fromStdout = JSON.parse(out.join(""));
    const fromFile = JSON.parse(read(join(dir, "report.json")));
    expect(fromStdout).toEqual(fromFile);
    expect(fromStdout.schema_version).toBe(1);
    expect(fromStdout.environment.tool_version).toBe(VERSION);
  });
});

describe("run --save-responses (issue #6, PRD section 6)", () => {
  it("stores response text in samples only with --save-responses", async () => {
    const s = await server({ tokens: ["Hello", " there"] });
    const dir = tempDir();
    const { io } = fakeIo();
    expect(
      await runCommand(
        {
          baseUrl: s.baseUrl,
          model: "fake-model",
          requests: 1,
          warmup: 0,
          out: dir,
          format: "json",
          saveResponses: true,
        },
        io,
      ),
    ).toBe(0);
    const withText = JSON.parse(read(join(dir, "report.json"))) as { samples: Array<Record<string, unknown>> };
    expect(withText.samples[0]?.response_text).toBe("Hello there");
    expect(withText.samples[0]?.prompt).toBeDefined();

    const dir2 = tempDir();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dir2, format: "json" },
        io,
      ),
    ).toBe(0);
    const withoutText = JSON.parse(read(join(dir2, "report.json"))) as { samples: Array<Record<string, unknown>> };
    expect(withoutText.samples[0]?.response_text).toBeUndefined();
    expect(withoutText.samples[0]?.prompt).toBeUndefined();
    expect(read(join(dir2, "report.json"))).not.toContain("Hello there");
  });

  it("never leaks the API key into the stored response files", async () => {
    const s = await server({ apiKey: SENTINEL, tokens: ["ok"] });
    const dir = tempDir();
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(
      await runCommand(
        {
          baseUrl: s.baseUrl,
          model: "fake-model",
          requests: 1,
          warmup: 0,
          out: dir,
          format: "json,md,html",
          saveResponses: true,
        },
        io,
      ),
    ).toBe(0);
    const allFiles = readdirSync(dir)
      .map((f) => read(join(dir, f)))
      .join("\n");
    expect(allFiles).not.toContain(SENTINEL);
    expect(out.join("") + err.join("")).not.toContain(SENTINEL);
  });
});

describe("llm-bench report: re-render from a saved report.json (PRD S4.5)", () => {
  /** Run a run --out to produce a real report.json, then re-render it. */
  async function withSavedReport(): Promise<{ saved: string; s: FakeServer }> {
    const s = await server({ model: "re-render-model" });
    const saved = tempDir();
    const { io } = fakeIo();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "re-render-model", requests: 2, warmup: 0, out: saved, format: "json" },
        io,
      ),
    ).toBe(0);
    return { saved, s };
  }

  it("re-renders md and html from report.json into --out", async () => {
    const { saved } = await withSavedReport();
    const dir = tempDir();
    const { io, out, err } = fakeIo();
    expect(await reportCommand(join(saved, "report.json"), { format: "md,html", out: dir }, io)).toBe(0);
    expect(err.join("")).toBe("");
    expect(readdirSync(dir).sort()).toEqual(["report.html", "report.md"]);
    expect(read(join(dir, "report.md"))).toContain("re-render-model");
    expect(read(join(dir, "report.html"))).toContain("re-render-model");
    expect(out.join("")).toContain("Wrote");
  });

  it("writes all three formats by default; the JSON round-trips unchanged", async () => {
    const { saved } = await withSavedReport();
    const dir = tempDir();
    const { io } = fakeIo();
    expect(await reportCommand(join(saved, "report.json"), { out: dir }, io)).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["report.html", "report.json", "report.md"]);
    expect(JSON.parse(read(join(dir, "report.json")))).toEqual(JSON.parse(read(join(saved, "report.json"))));
  });

  it("exits 1 with a one-line hint when the file is missing", async () => {
    const { io, err } = fakeIo();
    expect(await reportCommand("/nonexistent/report.json", { out: tempDir() }, io)).toBe(1);
    expect(err.join("").trim().split("\n")).toHaveLength(1);
    expect(err.join("")).not.toMatch(/\bat\s+/); // no stack trace
  });

  it("exits 1 when the file is not valid JSON", async () => {
    const dir = tempDir();
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    const { io, err } = fakeIo();
    expect(await reportCommand(bad, { out: tempDir() }, io)).toBe(1);
    expect(err.join("")).toContain("JSON");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });

  it("exits 1 when schema_version is not 1", async () => {
    const dir = tempDir();
    const future = join(dir, "future.json");
    writeFileSync(future, JSON.stringify({ schema_version: 2, config: {}, samples: [], summary: {} }));
    const { io, err } = fakeIo();
    expect(await reportCommand(future, { out: tempDir() }, io)).toBe(1);
    expect(err.join("")).toContain("schema_version");
  });

  it("exits 1 with a clear one-line 'invalid report.json' message for malformed samples, before writing anything", async () => {
    const dir = tempDir();
    const craftedPath = join(dir, "crafted.json");
    const badSamplesList: unknown[][] = [[null], [5], ["x"], [[]], [{ ok: true }, null]];
    for (const badSamples of badSamplesList) {
      writeFileSync(
        craftedPath,
        JSON.stringify({
          schema_version: 1,
          generated_at: "2026-12-13T00:00:00.000Z",
          config: {},
          environment: {},
          samples: badSamples,
          summary: {},
        }),
      );
      const outDir = join(dir, "out");
      const { io, err } = fakeIo();
      expect(await reportCommand(craftedPath, { out: outDir }, io)).toBe(1);
      const text = err.join("");
      expect(text.trim().split("\n")).toHaveLength(1); // one line, no stack trace
      expect(text).toContain("invalid report.json");
      expect(text).toMatch(new RegExp(`samples\\[${String(badSamples.length - 1)}\\]`)); // names the offending index
      expect(text).not.toContain("cannot write"); // the cause is the document, not the output
      expect(existsSync(outDir)).toBe(false); // fails before any format is written
    }
  });

  it("exits 1 for an unknown --format token and a missing --out", async () => {
    const { saved } = await withSavedReport();
    const { io, err } = fakeIo();
    expect(await reportCommand(join(saved, "report.json"), { format: "pdf", out: tempDir() }, io)).toBe(1);
    expect(err.join("").trim().split("\n")).toHaveLength(1);
    expect(await reportCommand(join(saved, "report.json"), { format: "md" }, io)).toBe(1);
    expect(err.join("")).toContain("--out");
  });
});

describe("re-render: a crafted report.json cannot inject script (#13 review)", () => {
  const BAD = "<script>alert(1)</script>";
  const BAD_ATTR = '"><script>alert(2)</script>';

  /** A schema-valid report whose numeric and string fields all carry "<script>" payloads. */
  function craftedReportJson(): string {
    return JSON.stringify({
      schema_version: 1,
      generated_at: BAD,
      config: {
        base_url: BAD,
        model: BAD,
        requests: BAD,
        concurrency: BAD_ATTR,
        warmup: BAD,
        max_tokens: BAD,
        timeout_seconds: BAD,
        prompt_source: BAD,
      },
      environment: { tool_version: BAD, node: BAD, os: BAD, arch: BAD },
      samples: [
        {
          ok: true,
          ttft_ms: BAD,
          ttfc_ms: BAD,
          latency_ms: BAD,
          completion_tokens: BAD,
          prompt_tokens: BAD,
          decode_tokens_per_sec: BAD,
          token_counts: BAD,
        },
        { ok: false, error_kind: BAD, error_message: BAD },
      ],
      summary: {
        requests: BAD,
        ok: BAD,
        failed: 1,
        token_counts: BAD,
        ttft_ms: { p50: BAD, p90: BAD, p95: BAD, p99: BAD },
        ttfc_ms: null,
        latency_ms: { p50: 1.5, p90: BAD, p95: BAD, p99: BAD },
        decode_tokens_per_sec: BAD,
        throughput_tokens_per_sec: BAD,
        errors: { [BAD]: BAD },
      },
      cost: {
        basis: "estimate from the prices you entered",
        prices: { input_per_1m_usd: BAD, output_per_1m_usd: 2, per_hour_usd: BAD },
        total_output_tokens: BAD,
        cost_per_request_usd: BAD,
        cost_per_1m_output_tokens_usd: BAD,
      },
    });
  }

  it("parses the crafted document (it is valid JSON with schema_version 1)", () => {
    expect(parseReport(craftedReportJson()).ok).toBe(true);
  });

  it("renders HTML with no <script> anywhere: strings escaped, non-finite numbers n/a", () => {
    const parsed = parseReport(craftedReportJson());
    if (!parsed.ok) throw new Error("crafted report should parse");
    const html = renderHtml(parsed.report);
    expect(html.toLowerCase()).not.toContain("<script");
    // The string payloads survive as escaped display text, not as markup.
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Numeric fields that are not finite numbers render "n/a"; finite ones still render.
    expect(html).toContain("n/a");
    expect(html).toContain(">1.5<"); // the one finite percentile (latency p50) survives
    expect(html).toContain("$2"); // the one finite price (output_per_1m_usd) survives
    // The report is still a usable document: footer and tables intact.
    expect(html).toContain("kitdev.ai");
    expect(html).toContain("<table>");
  });

  it("renders Markdown with no raw <script> and n/a for non-finite numbers", () => {
    const parsed = parseReport(craftedReportJson());
    if (!parsed.ok) throw new Error("crafted report should parse");
    const md = renderMarkdown(parsed.report);
    expect(md).not.toContain("<script");
    expect(md).toContain("n/a");
    expect(md).toContain("kitdev.ai");
  });

  it("the report command re-renders the crafted document to disk without script", async () => {
    const dir = tempDir();
    const crafted = join(dir, "crafted.json");
    writeFileSync(crafted, craftedReportJson());
    const outDir = join(dir, "out");
    const { io } = fakeIo();
    expect(await reportCommand(crafted, { out: outDir }, io)).toBe(0);
    const html = read(join(outDir, "report.html"));
    expect(html.toLowerCase()).not.toContain("<script");
    const md = read(join(outDir, "report.md"));
    expect(md).not.toContain("<script");
  });
});

describe("report schema helpers", () => {
  it("parseFormats defaults to all three and rejects unknown or empty lists", () => {
    expect(parseFormats(undefined)).toEqual({ formats: ["json", "md", "html"] });
    expect(parseFormats("md,html")).toEqual({ formats: ["md", "html"] });
    expect(parseFormats("md,md")).toEqual({ formats: ["md"] }); // duplicates collapse
    expect(parseFormats("md,txt")).toMatchObject({ error: expect.stringContaining("txt") });
    expect(parseFormats("")).toMatchObject({ error: expect.any(String) });
  });

  it("parseReport accepts a valid report and explains what is wrong otherwise", () => {
    expect(parseReport(JSON.stringify(fixtureReport())).ok).toBe(true);
    expect(parseReport("nope")).toMatchObject({ ok: false });
    expect(parseReport(JSON.stringify({ schema_version: 3 }))).toMatchObject({ ok: false });
    expect(
      parseReport(JSON.stringify({ schema_version: 1, config: {}, environment: {}, samples: [], summary: {} })).ok,
    ).toBe(true);
  });

  it("buildReport fills environment and generated_at and omits cost when null", () => {
    const report = buildReport({
      config: fixtureReport().config,
      samples: fixtureReport().samples,
      summary: fixtureReport().summary,
      cost: null,
    });
    expect(report.schema_version).toBe(1);
    expect(Number.isNaN(Date.parse(report.generated_at))).toBe(false);
    expect(report.environment).toEqual({
      tool_version: VERSION,
      node: process.version,
      os: process.platform,
      arch: process.arch,
    });
    expect("cost" in report).toBe(false);
  });

  it("measureRequest records prompt_tokens from usage, null when the server sends none", () => {
    const base = {
      text: "",
      reasoningText: "",
      timings: {
        startMs: 0,
        firstTokenMs: 10,
        firstContentMs: 10,
        tokens: [{ kind: "content" as const, text: "x", ms: 10 }],
        endMs: 20,
      },
    };
    expect(
      measureRequest({ ...base, usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } }).prompt_tokens,
    ).toBe(7);
    expect(measureRequest({ ...base, usage: null }).prompt_tokens).toBeNull();
  });
});

describe("renderMarkdown (PRD S4.3)", () => {
  it("renders config, summary and percentile tables that GitHub can show", () => {
    const md = renderMarkdown(fixtureReport());
    expect(md).toContain("| setting |");
    expect(md).toContain("| base_url |");
    expect(md).toContain("| model | `fake-model` |");
    expect(md).toContain("## Summary");
    expect(md).toContain("## Percentiles");
    expect(md).toContain("| TTFT (ms) |");
    expect(md).toContain("109.4"); // p50 of TTFT, rounded to one decimal
    expect(md).toContain("## Samples");
    expect(md).toContain("http_5xx"); // the failed sample's error kind is listed
  });

  it("has no cost section without cost data", () => {
    expect(renderMarkdown(fixtureReport())).not.toContain("## Cost");
    expect(renderMarkdown(fixtureReport())).not.toMatch(/estimate from the prices/);
  });

  it("labels every cost figure when a cost section is present", () => {
    const report = fixtureReport();
    report.cost = {
      basis: "estimate from the prices you entered",
      prices: { input_per_1m_usd: 3, output_per_1m_usd: 15 },
      total_output_tokens: 82,
      cost_per_request_usd: 0.00105,
      cost_per_1m_output_tokens_usd: 21,
    };
    const md = renderMarkdown(report);
    expect(md).toContain("## Cost");
    expect(md).toContain("$0.00105");
    expect(md).toContain("$21");
    const labels = md.match(/estimate from the prices you entered/g) ?? [];
    expect(labels.length).toBeGreaterThanOrEqual(2); // both figures carry the label
  });

  it("keeps table rows on one line even when an error message contains newlines", () => {
    const report = fixtureReport();
    report.samples[2] = { ok: false, error_kind: "malformed_stream", error_message: "line1\nline2\ttabbed" };
    const md = renderMarkdown(report);
    const errorRow = md.split("\n").find((line) => line.includes("malformed_stream"));
    expect(errorRow).toBeDefined();
    expect(errorRow).not.toContain("\n");
    expect(errorRow).toContain("line1 line2 tabbed");
  });
});

describe("renderHtml (PRD S4.4)", () => {
  /** Every http(s) URL in a src/href attribute; the branded footer link is the only allowed one. */
  function externalAttrUrls(html: string): string[] {
    const urls: string[] = [];
    for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)) {
      const value = match[1] ?? "";
      if (/^https?:\/\//i.test(value)) urls.push(value);
    }
    return urls;
  }

  it("is a single file: inline CSS, no script/link/img tags, no external font files", () => {
    const html = renderHtml(fixtureReport());
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/@font-face/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
  });

  it("makes no network requests: the only external src/href URL is the branded footer link", () => {
    const html = renderHtml(fixtureReport());
    const urls = externalAttrUrls(html);
    for (const url of urls) {
      expect(url).toBe("https://kitdev.ai/?utm_source=llm-bench&utm_medium=report");
    }
  });

  it("draws the latency histogram and the TTFT-per-request chart as inline SVG", () => {
    const html = renderHtml(fixtureReport());
    expect(html).toMatch(/latency/i);
    expect(html).toMatch(/<svg/i);
    expect(html).toContain("<rect"); // histogram bars
    // One circle per successful sample with a TTFT: two successful samples here.
    expect(html.match(/<circle/g)?.length).toBe(2);
  });

  it("says so when there is nothing to chart (all requests failed)", () => {
    const report = fixtureReport();
    report.samples = [report.samples[2] ?? { ok: false, error_kind: "timeout", error_message: "slow" }];
    report.summary = {
      ...report.summary,
      ok: 0,
      failed: 1,
      ttft_ms: null,
      latency_ms: null,
      decode_tokens_per_sec: null,
      throughput_tokens_per_sec: null,
    };
    const html = renderHtml(report);
    expect(html).toMatch(/no successful requests/i);
  });

  it("escapes user-controlled strings so a hostile model name cannot inject markup", () => {
    const report = fixtureReport();
    report.config.model = "<script>alert(1)</script>";
    report.config.base_url = '"><img src=x onerror=alert(1)>';
    report.samples[2] = { ok: false, error_kind: "http_5xx", error_message: "<b>boom</b>" };
    const html = renderHtml(report);
    expect(html).not.toMatch(/<script>alert\(1\)<\/script>/);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<b>boom</b>");
    expect(html).toContain("&lt;b&gt;boom&lt;/b&gt;");
  });

  it("has no cost section without cost data and labels figures with it", () => {
    const plain = renderHtml(fixtureReport());
    expect(plain).not.toMatch(/estimate from the prices/);
    const report = fixtureReport();
    report.cost = {
      basis: "estimate from the prices you entered",
      prices: { per_hour_usd: 2 },
      total_output_tokens: 82,
      cost_per_request_usd: null,
      cost_per_1m_output_tokens_usd: 5.555555555555555,
    };
    const html = renderHtml(report);
    expect(html).toContain("Cost");
    expect(html).toContain("5.555556"); // rounded for display
    const labels = html.match(/estimate from the prices you entered/g) ?? [];
    expect(labels.length).toBeGreaterThanOrEqual(1);
  });
});

describe("run --out: writes are visible to the user", () => {
  it("prints the written file list after the human summary", async () => {
    const s = await server();
    const dir = tempDir();
    const { io, out } = fakeIo();
    expect(await runCommand({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dir }, io)).toBe(0);
    const stdout = out.join("");
    expect(stdout).toContain("Wrote");
    expect(stdout).toContain(join(dir, "report.json"));
    expect(existsSync(join(dir, "report.html"))).toBe(true);
  });
});

describe("run price flags: the cost section (issue #7, PRD S5)", () => {
  // The fake server reports prompt_tokens 5 and completion_tokens 4 per request;
  // 2 measured requests give 10 input + 8 output tokens. At $3/$15 per 1M:
  // total = (10*3 + 8*15)/1e6 = 0.00015; per request 0.000075; per 1M output 18.75.
  it("adds cost to report.json with --price-input and --price-output", async () => {
    const s = await server();
    const dir = tempDir();
    const { io } = fakeIo();
    expect(
      await runCommand(
        {
          baseUrl: s.baseUrl,
          model: "fake-model",
          requests: 2,
          warmup: 0,
          out: dir,
          format: "json",
          priceInput: 3,
          priceOutput: 15,
        },
        io,
      ),
    ).toBe(0);
    const report = JSON.parse(read(join(dir, "report.json"))) as { cost?: Record<string, unknown> };
    expect(report.cost).toMatchObject({
      basis: "estimate from the prices you entered",
      prices: { input_per_1m_usd: 3, output_per_1m_usd: 15 },
      total_output_tokens: 8,
    });
    expect(report.cost?.cost_per_request_usd).toBeCloseTo(0.000075, 12);
    expect(report.cost?.cost_per_1m_output_tokens_usd).toBeCloseTo(18.75, 10);
  });

  it("has no cost key in report.json and no Cost section in md/html without price flags", async () => {
    const s = await server();
    const dir = tempDir();
    const { io } = fakeIo();
    expect(await runCommand({ baseUrl: s.baseUrl, model: "fake-model", requests: 1, warmup: 0, out: dir }, io)).toBe(0);
    const report = JSON.parse(read(join(dir, "report.json"))) as Record<string, unknown>;
    expect("cost" in report).toBe(false);
    expect(read(join(dir, "report.md"))).not.toContain("## Cost");
    expect(read(join(dir, "report.html"))).not.toContain("Cost");
  });

  it("prints a labelled cost line in human mode", async () => {
    const s = await server();
    const { io, out } = fakeIo();
    expect(
      await runCommand(
        { baseUrl: s.baseUrl, model: "fake-model", requests: 2, warmup: 0, priceInput: 3, priceOutput: 15 },
        io,
      ),
    ).toBe(0);
    const stdout = out.join("");
    expect(stdout).toContain("Cost");
    expect(stdout).toContain("$0.000075");
    expect(stdout).toContain("estimate from the prices you entered");
  });

  it("exits 1 with a one-line hint for a negative or non-numeric price", async () => {
    const s = await server();
    const { io, err } = fakeIo();
    expect(await runCommand({ baseUrl: s.baseUrl, model: "fake-model", priceInput: -1 }, io)).toBe(1);
    expect(err.join("").trim().split("\n")).toHaveLength(1);
    expect(await runCommand({ baseUrl: s.baseUrl, model: "fake-model", priceOutput: Number.NaN }, io)).toBe(1);
    expect(err.join("").trim().split("\n")).toHaveLength(2);
    expect(s.stats().chatCompletions).toBe(0); // validated before any request
  });
});
