import { describe, expect, it } from "vitest";
import { resolveApiKey } from "../src/lib/auth.js";

describe("resolveApiKey", () => {
  it("reads OPENAI_API_KEY", () => {
    expect(resolveApiKey({ OPENAI_API_KEY: "k1" })).toEqual({ ok: true, apiKey: "k1" });
  });

  it("works with no key at all (local servers)", () => {
    expect(resolveApiKey({})).toEqual({ ok: true });
  });

  it("treats an empty OPENAI_API_KEY as no key", () => {
    expect(resolveApiKey({ OPENAI_API_KEY: "" })).toEqual({ ok: true });
  });

  it("prefers --api-key-env over OPENAI_API_KEY", () => {
    const env = { OPENAI_API_KEY: "default", MY_KEY: "explicit" };
    expect(resolveApiKey(env, "MY_KEY")).toEqual({ ok: true, apiKey: "explicit" });
  });

  it("fails when --api-key-env names an unset variable", () => {
    const result = resolveApiKey({ OPENAI_API_KEY: "default" }, "MISSING");
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain("MISSING");
  });

  it("fails when --api-key-env names an empty variable", () => {
    const result = resolveApiKey({ MY_KEY: "" }, "MY_KEY");
    expect(result.ok).toBe(false);
  });

  it("never echoes the --api-key-env value when it is not a variable name", () => {
    // An easy slip: passing the key itself instead of a variable name.
    const result = resolveApiKey({}, "SENTINEL-KEY-7b2c");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).not.toContain("SENTINEL");
      expect(result.message).toContain("environment variable name");
    }
  });
});
