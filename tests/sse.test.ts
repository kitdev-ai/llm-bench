import { describe, expect, it } from "vitest";
import { SseParser, type SseEvent } from "../src/lib/sse.js";

/** Feed chunks (strings or bytes) to a fresh parser and collect every event, flushing at the end. */
function feedAll(chunks: Array<string | Uint8Array>): SseEvent[] {
  const parser = new SseParser();
  const events: SseEvent[] = [];
  for (const chunk of chunks) {
    events.push(...(typeof chunk === "string" ? parser.feedText(chunk) : parser.feed(chunk)));
  }
  events.push(...parser.flush());
  return events;
}

describe("SseParser", () => {
  it("parses a simple event", () => {
    expect(feedAll(["data: hello\n\n"])).toEqual([{ data: "hello" }]);
  });

  it("accepts `data:` without a space after the colon", () => {
    expect(feedAll(["data:[DONE]\n\n"])).toEqual([{ data: "[DONE]" }]);
  });

  it("recognizes the OpenAI terminator `data: [DONE]`", () => {
    expect(feedAll(["data: [DONE]\n\n"])).toEqual([{ data: "[DONE]" }]);
  });

  it("joins multiple data lines with a newline", () => {
    expect(feedAll(["data: a\ndata: b\n\n"])).toEqual([{ data: "a\nb" }]);
  });

  it("dispatches one event per blank line", () => {
    expect(feedAll(["data: a\n\ndata: b\n\n"])).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("ignores comment lines starting with a colon", () => {
    expect(feedAll([": keep-alive comment\ndata: x\n\n"])).toEqual([{ data: "x" }]);
  });

  it("does not dispatch an event for a comment-only block", () => {
    expect(feedAll([": ping\n\n"])).toEqual([]);
  });

  it("does not dispatch an event for consecutive blank lines without data", () => {
    expect(feedAll(["\n\n\n"])).toEqual([]);
  });

  it("ignores non-data fields", () => {
    expect(feedAll(["event: message\nid: 7\nretry: 100\ndata: x\n\n"])).toEqual([{ data: "x" }]);
  });

  it("keeps colons inside the value (JSON payloads)", () => {
    const payload = JSON.stringify({ object: "chat.completion.chunk", choices: [{ delta: { content: "a:b" } }] });
    expect(feedAll([`data: ${payload}\n\n`])).toEqual([{ data: payload }]);
  });

  it("does not dispatch for a bare `data` field (empty data buffer, per spec)", () => {
    expect(feedAll(["data\n\n"])).toEqual([]);
  });

  it("does not dispatch an event for an empty data line between events", () => {
    expect(feedAll(["data: a\n\ndata:\n\ndata: b\n\n"])).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("tolerates a trailing CR at end of stream", () => {
    expect(feedAll(["data: [DONE]\r"])).toEqual([{ data: "[DONE]" }]);
  });

  it("handles chunks split mid-line", () => {
    expect(feedAll(["data: hel", "lo\n", "\ndata: t", "w", "o\n\n"])).toEqual([{ data: "hello" }, { data: "two" }]);
  });

  it("handles chunks split mid-UTF-8 character", () => {
    const bytes = new TextEncoder().encode("data: naïve\n\n");
    const cut = bytes.indexOf(0xaf); // second byte of "ï" (0xc3 0xaf)
    expect(cut).toBeGreaterThan(0);
    expect(feedAll([bytes.slice(0, cut), bytes.slice(cut)])).toEqual([{ data: "naïve" }]);
  });

  it("handles CRLF line endings", () => {
    expect(feedAll(["data: a\r\n\r\n"])).toEqual([{ data: "a" }]);
  });

  it("handles bare CR line endings", () => {
    expect(feedAll(["data: a\r\r"])).toEqual([{ data: "a" }]);
  });

  it("does not split a CRLF pair across chunks", () => {
    // "data: a\r" + "\n" is one line ending, not line + blank line.
    expect(feedAll(["data: a\r", "\n", "\n"])).toEqual([{ data: "a" }]);
  });

  it("processes a final unterminated line on flush", () => {
    const parser = new SseParser();
    expect(parser.feedText("data: tail")).toEqual([]);
    expect(parser.flush()).toEqual([{ data: "tail" }]);
  });

  it("yields the same events when fed one byte at a time", () => {
    const payload =
      `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: { content: "héllo" } }] })}\n\n` +
      "data: [DONE]\n\n";
    const bytes = new TextEncoder().encode(payload);
    const whole = feedAll([bytes]);
    const parser = new SseParser();
    const byteWise: SseEvent[] = [];
    for (const byte of bytes) byteWise.push(...parser.feed(new Uint8Array([byte])));
    byteWise.push(...parser.flush());
    expect(byteWise).toEqual(whole);
    expect(byteWise).toHaveLength(3);
    expect(byteWise[1]?.data).toContain("héllo");
  });
});
