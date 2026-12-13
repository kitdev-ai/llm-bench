/**
 * Incremental Server-Sent Events parser for `fetch` response streams.
 *
 * Tolerates chunks split anywhere: mid-line, mid-UTF-8 sequence, or between
 * the `\r` and `\n` of a CRLF pair. Comment lines starting with `:` are
 * ignored, blank lines dispatch the event, and multiple `data:` lines are
 * joined with `\n` per the SSE spec. Non-`data` fields (`event:`, `id:`,
 * `retry:`) are ignored; llm-bench only consumes `data`.
 */

export interface SseEvent {
  /** The event payload: all `data:` lines of the event joined with `\n`. */
  data: string;
}

export class SseParser {
  #decoder = new TextDecoder("utf-8");
  #buffer = "";
  #data: string[] = [];

  /** Feed raw bytes from a fetch stream. Safe to split anywhere, including mid-UTF-8 character. */
  feed(chunk: Uint8Array): SseEvent[] {
    return this.feedText(this.#decoder.decode(chunk, { stream: true }));
  }

  /** Feed decoded text. Call {@link flush} once the stream ends. */
  feedText(text: string): SseEvent[] {
    this.#buffer += text;
    const events: SseEvent[] = [];
    // A trailing "\r" may be the first half of a "\r\n" split across chunks, so hold it back.
    let end = this.#buffer.length;
    if (end > 0 && this.#buffer.charCodeAt(end - 1) === 0x0d) end -= 1;
    const lineBreak = /\r\n|\r|\n/g;
    lineBreak.lastIndex = 0;
    let match: RegExpExecArray | null;
    let consumed = 0;
    while ((match = lineBreak.exec(this.#buffer)) !== null) {
      if (match.index + match[0].length > end) break; // the held trailing "\r" (or anything past it)
      events.push(...this.#consumeLine(this.#buffer.slice(consumed, match.index)));
      consumed = match.index + match[0].length;
    }
    this.#buffer = this.#buffer.slice(consumed);
    return events;
  }

  /**
   * Signal end of stream. Processes a final unterminated line, if any, and
   * dispatches any pending event. (The SSE spec drops both; we keep them so
   * servers that omit the final blank line still work.) A bare trailing CR is
   * treated as the line ending it looks like.
   */
  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.#buffer !== "") {
      let line = this.#buffer;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      events.push(...this.#consumeLine(line));
      this.#buffer = "";
    }
    events.push(...this.#dispatch());
    return events;
  }

  #consumeLine(line: string): SseEvent[] {
    if (line === "") return this.#dispatch();
    if (line.startsWith(":")) return []; // comment
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") return [];
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1); // strip one leading space, per spec
    this.#data.push(value);
    return [];
  }

  #dispatch(): SseEvent[] {
    const data = this.#data.join("\n");
    this.#data = [];
    if (data === "") return []; // per the WHATWG algorithm, an empty data buffer does not dispatch
    return [{ data }];
  }
}
