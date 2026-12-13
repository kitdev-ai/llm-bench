import { describe, expect, it } from "vitest";
import { run } from "../src/commands/about.js";
import type { Io } from "../src/lib/io.js";
import { NAME, VERSION } from "../src/lib/meta.js";

function fakeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, cwd: "/" };
  return { io, out, err };
}

describe("about (placeholder command)", () => {
  it("prints name, version and pitch", () => {
    const { io, out } = fakeIo();
    expect(run({}, io)).toBe(0);
    expect(out.join("")).toContain(`${NAME} ${VERSION}`);
    expect(out.join("")).toContain("OpenAI-compatible");
  });

  it("prints JSON with --json", () => {
    const { io, out } = fakeIo();
    expect(run({ json: true }, io)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ name: NAME, version: VERSION });
  });
});
