/**
 * Branding (issue #6): the footer line, the inlined logo mark, the brand
 * colours and font stacks — and plain wording, no promotional adjectives.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FOOTER_LINK_URL, LOGO_SVG, footerMarkdown } from "../src/lib/brand.js";
import { renderHtml } from "../src/lib/render-html.js";
import { renderMarkdown } from "../src/lib/render-markdown.js";
import { VERSION } from "../src/lib/meta.js";
import type { ReportJson } from "../src/lib/report.js";

function minimalReport(): ReportJson {
  return {
    schema_version: 1,
    generated_at: "2026-12-13T00:00:00.000Z",
    config: {
      base_url: "http://127.0.0.1:8000/v1",
      model: "fake-model",
      requests: 1,
      concurrency: 1,
      warmup: 1,
      max_tokens: 256,
      timeout_seconds: 120,
      prompt_source: "default",
    },
    environment: { tool_version: VERSION, node: "v24.0.0", os: "linux", arch: "x64" },
    samples: [
      {
        ok: true,
        ttft_ms: 120,
        ttfc_ms: 130,
        latency_ms: 450,
        completion_tokens: 40,
        prompt_tokens: 5,
        decode_tokens_per_sec: 90,
        token_counts: "server",
      },
    ],
    summary: {
      requests: 1,
      ok: 1,
      failed: 0,
      token_counts: "server",
      ttft_ms: { p50: 120, p90: 120, p95: 120, p99: 120 },
      ttfc_ms: { p50: 130, p90: 130, p95: 130, p99: 130 },
      latency_ms: { p50: 450, p90: 450, p95: 450, p99: 450 },
      decode_tokens_per_sec: { p50: 90, p90: 90, p95: 90, p99: 90 },
      throughput_tokens_per_sec: 40,
      errors: {},
    },
  };
}

describe("branding", () => {
  it("inlines the committed logo mark byte for byte (assets/logo-mark.svg)", () => {
    const committed = readFileSync(new URL("../assets/logo-mark.svg", import.meta.url), "utf8");
    expect(LOGO_SVG).toBe(committed.trimEnd());
  });

  it("renders the footer line with kitdev.ai linked to the utm URL", () => {
    expect(footerMarkdown()).toBe(
      "Made by [kitdev.ai](https://kitdev.ai/?utm_source=llm-bench&utm_medium=report) · https://kitdev.ai/tools/llm-bench/",
    );
  });

  it("puts the footer line at the end of report.md", () => {
    const md = renderMarkdown(minimalReport());
    expect(md).toContain(footerMarkdown());
    expect(md.trimEnd().endsWith(footerMarkdown())).toBe(true);
  });

  it("puts the footer and the inline logo in report.html", () => {
    const html = renderHtml(minimalReport());
    expect(html).toContain("<footer>");
    expect(html).toContain(`href="${FOOTER_LINK_URL}"`);
    expect(html).toContain("Made by");
    expect(html).toContain("https://kitdev.ai/tools/llm-bench/");
    // The logo is inline SVG inside the footer, never an <img> or a URL.
    const footer = html.slice(html.indexOf("<footer>"));
    expect(footer).toContain("<svg");
    expect(footer).toContain("kdMark"); // the logo's own gradient id, inlined
    expect(html).not.toContain("<img");
  });

  it("uses the brand colours, the dark scheme and the font stacks with system fallbacks", () => {
    const html = renderHtml(minimalReport());
    expect(html).toContain("#255DDA"); // primary, light
    expect(html).toContain("#66A5FF"); // primary, dark
    expect(html).toContain("#060D1A"); // ink
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toMatch(/font-family:\s*Inter/); // text font, system fallbacks after
    expect(html).toMatch(/"JetBrains Mono"/); // numbers font
    expect(html).not.toMatch(/@font-face/i); // no embedded font files
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
  });

  it("keeps the wording plain: no promotional adjectives", () => {
    const html = renderHtml(minimalReport()).toLowerCase();
    const md = renderMarkdown(minimalReport()).toLowerCase();
    for (const adjective of [
      "fastest",
      "ai-powered",
      "blazing",
      "lightning",
      "seamless",
      "revolutionary",
      "cutting-edge",
    ]) {
      expect(html).not.toContain(adjective);
      expect(md).not.toContain(adjective);
    }
  });
});
