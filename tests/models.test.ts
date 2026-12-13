import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MODELS_TIMEOUT_MS, run } from "../src/commands/models.js";
import type { Io } from "../src/lib/io.js";
import { startFakeOpenAiServer, type FakeServer } from "./fake-openai-server.js";

const SENTINEL = "SENTINEL-KEY-7b2c";

function fakeIo(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, cwd: "/" };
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

describe("models command", () => {
  it("lists model ids, one per line", async () => {
    const s = await server({ model: "alpha" });
    const { io, out, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(0);
    expect(out.join("")).toBe("alpha\n");
    expect(err.join("")).toBe("");
  });

  it("prints JSON with --json", async () => {
    const s = await server();
    const { io, out } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl, json: true }, io)).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual(["fake-model"]);
  });

  it("authenticates with OPENAI_API_KEY", async () => {
    const s = await server({ apiKey: SENTINEL });
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(0);
    expect(out.join("")).toContain("fake-model");
    expect(err.join("")).not.toContain(SENTINEL);
    expect(s.requests[0]?.headers.authorization).toBe(`Bearer ${SENTINEL}`);
  });

  it("authenticates with the env var named by --api-key-env", async () => {
    const s = await server({ apiKey: "other-key" });
    const { io, out } = fakeIo({ MY_KEY: "other-key" });
    expect(await run({ baseUrl: s.baseUrl, apiKeyEnv: "MY_KEY" }, io)).toBe(0);
    expect(out.join("")).toContain("fake-model");
    expect(s.requests[0]?.headers.authorization).toBe("Bearer other-key");
  });

  it("fails with exit 1 when --api-key-env names an unset variable", async () => {
    const s = await server();
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: "x" });
    expect(await run({ baseUrl: s.baseUrl, apiKeyEnv: "NOT_SET" }, io)).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("NOT_SET");
  });

  it("fails with exit 1 and a hint when --base-url is missing", async () => {
    const { io, out, err } = fakeIo();
    expect(await run({}, io)).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("--base-url");
  });

  it("exits 1 with a one-line hint for 401", async () => {
    const s = await server({ apiKey: "server-key" });
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: "wrong" });
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(out.join("")).toBe("");
    const stderr = err.join("");
    expect(stderr).toContain("API key");
    expect(stderr.trim().split("\n")).toHaveLength(1);
  });

  it("exits 1 with a --base-url hint for 404", async () => {
    const s = await server({ noModels: true });
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(err.join("")).toContain("--base-url");
  });

  it("exits 1 with a server-error hint for 500, not the 4xx one", async () => {
    const s = await server({ failStatus: 500 });
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    const stderr = err.join("");
    expect(stderr).toContain("server");
    expect(stderr).not.toContain("API key");
  });

  it("exits 1 with a hint when the server is unreachable", async () => {
    const s = await server();
    await s.close();
    openServers = openServers.filter((x) => x !== s);
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(err.join("")).toContain("server");
  });

  it("never prints the value passed to --api-key-env when it is not a variable name", async () => {
    // Auth is resolved before any request, so the unreachable URL is never touched.
    const { io, out, err } = fakeIo();
    expect(await run({ baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: SENTINEL }, io)).toBe(1);
    expect(out.join("")).toBe("");
    expect(err.join("")).not.toContain(SENTINEL);
    expect(err.join("")).toContain("environment variable name");
  });

  it("never prints the API key on success", async () => {
    const s = await server({ apiKey: SENTINEL });
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(0);
    expect(out.join("")).not.toContain(SENTINEL);
    expect(err.join("")).not.toContain(SENTINEL);
  });

  it("never prints the API key on error, even when the server echoes the Authorization header", async () => {
    const s = await server({ apiKey: "server-key", echoAuthorization: true });
    const { io, out, err } = fakeIo({ OPENAI_API_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl }, io)).toBe(1);
    expect(out.join("")).not.toContain(SENTINEL);
    expect(err.join("")).not.toContain(SENTINEL);
  });

  it("never prints the API key with --api-key-env and --json", async () => {
    const s = await server({ apiKey: SENTINEL, failStatus: 500 });
    const { io, out, err } = fakeIo({ MY_KEY: SENTINEL });
    expect(await run({ baseUrl: s.baseUrl, apiKeyEnv: "MY_KEY", json: true }, io)).toBe(1);
    expect(out.join("")).not.toContain(SENTINEL);
    expect(err.join("")).not.toContain(SENTINEL);
  });
});

describe("models timeout (issue #11)", () => {
  it("exposes a --timeout flag and honours it against a black-hole endpoint", async () => {
    const s = await server({ blackHole: true });
    const { io, err } = fakeIo();
    const started = Date.now();
    expect(await run({ baseUrl: s.baseUrl, timeout: 1 }, io)).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000); // the flag works; no 10 s wait
    const stderr = err.join("");
    expect(stderr).toContain("--timeout"); // the hint names a flag that now exists
    expect(stderr.trim().split("\n")).toHaveLength(1);
  });

  it("defaults to a 10 s timeout, not the old 60 s", () => {
    expect(DEFAULT_MODELS_TIMEOUT_MS).toBe(10_000);
  });

  it("exits 1 with a one-line hint for a non-positive --timeout", async () => {
    const { io, err } = fakeIo();
    expect(await run({ baseUrl: "http://127.0.0.1:1/v1", timeout: 0 }, io)).toBe(1);
    expect(err.join("")).toContain("--timeout");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });
});
