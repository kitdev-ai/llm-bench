import { describe, expect, it } from "vitest";
import { HttpError, hintForStatus, LlmBenchError, type ErrorKind } from "../src/lib/errors.js";

const ALL_KINDS: ErrorKind[] = ["http_4xx", "http_5xx", "timeout", "network", "malformed_stream"];

describe("errors", () => {
  it.each(ALL_KINDS)("kind %s has a one-line user hint", (kind) => {
    const err = new LlmBenchError(kind, `${kind} happened`);
    expect(err.hint).not.toBe("");
    expect(err.hint).not.toContain("\n");
  });

  it("LlmBenchError is a real Error carrying kind, message and hint", () => {
    const err = new LlmBenchError("network", "boom", "custom hint");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(LlmBenchError);
    expect(err.name).toBe("LlmBenchError");
    expect(err.kind).toBe("network");
    expect(err.message).toBe("boom");
    expect(err.hint).toBe("custom hint");
  });

  it("keeps the default hint when none is given", () => {
    const err = new LlmBenchError("timeout", "slow");
    expect(err.hint).toBe("increase --timeout or pick a faster model/server");
  });

  it("maps 4xx statuses to http_4xx", () => {
    for (const status of [400, 401, 403, 404, 429]) {
      const err = new HttpError(status, `status ${status}`);
      expect(err.kind).toBe("http_4xx");
      expect(err.status).toBe(status);
    }
  });

  it("maps 5xx statuses to http_5xx", () => {
    for (const status of [500, 502, 503]) {
      const err = new HttpError(status, `status ${status}`);
      expect(err.kind).toBe("http_5xx");
      expect(err.status).toBe(status);
    }
  });

  it("hints at the API key for 401/403", () => {
    expect(new HttpError(401, "x").hint).toContain("API key");
    expect(new HttpError(403, "x").hint).toContain("API key");
  });

  it("hints at --base-url for 404", () => {
    const hint = new HttpError(404, "x").hint;
    expect(hint).toContain("--base-url");
    // issue #11: the 404 hint suggests checking that the base URL ends in /v1.
    expect(hint).toContain("ends in /v1");
  });

  it("gives 5xx its own hint, not the 4xx one", () => {
    for (const status of [500, 502, 503]) {
      const hint = new HttpError(status, "x").hint;
      expect(hint).not.toContain("API key");
      expect(hint).not.toContain("--base-url");
      expect(hint).toContain("server");
      expect(hintForStatus(status)).toBe(hint);
    }
  });

  it("HttpError is a LlmBenchError", () => {
    expect(new HttpError(500, "x")).toBeInstanceOf(LlmBenchError);
  });

  it("HttpError accepts a custom hint", () => {
    expect(new HttpError(401, "x", "custom").hint).toBe("custom");
  });
});
