import { describe, expect, it } from "vitest";
import type { Command } from "commander";
import { buildProgram, rootAction, withRootJson } from "../src/program.js";
import type { ModelsOptions } from "../src/commands/models.js";
import type { RunOptions } from "../src/commands/run.js";
import type { Io } from "../src/lib/io.js";

function captureIo(env: Record<string, string | undefined> = {}) {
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

describe("CLI program", () => {
  it("registers the models command", () => {
    const program = buildProgram();
    expect(program.commands.map((c) => c.name())).toContain("models");
  });

  it("registers the run command", () => {
    const program = buildProgram();
    expect(program.commands.map((c) => c.name())).toContain("run");
  });

  it("has no --api-key flag on any command (the key only comes from the environment)", () => {
    const program = buildProgram();
    for (const cmd of [program, ...program.commands]) {
      for (const option of cmd.options) {
        expect(option.long).not.toBe("--api-key");
      }
    }
  });

  it("routes --json to the models subcommand, not the root option", () => {
    const program = buildProgram();
    const models = program.commands.find((c) => c.name() === "models");
    let seen: ModelsOptions | undefined;
    models?.action((opts: ModelsOptions) => {
      seen = opts; // replace the real action: no network in tests
    });
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    program.parse(["models", "--base-url", "http://x/v1", "--json"], { from: "user" });
    expect(seen).toMatchObject({ baseUrl: "http://x/v1", json: true });
  });

  it("routes --json and numeric options to the run subcommand", () => {
    const program = buildProgram();
    const runCmd = program.commands.find((c) => c.name() === "run");
    let seen: RunOptions | undefined;
    runCmd?.action((opts: RunOptions) => {
      seen = opts; // replace the real action: no network in tests
    });
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    program.parse(["run", "--base-url", "http://x/v1", "--requests", "3", "--concurrency", "2", "--json"], {
      from: "user",
    });
    expect(seen).toMatchObject({ baseUrl: "http://x/v1", requests: 3, concurrency: 2, json: true });
  });

  it("rejects --api-key on the models command", () => {
    const program = buildProgram();
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    expect(() => program.parse(["models", "--base-url", "http://x/v1", "--api-key", "leak"], { from: "user" })).toThrow(
      /api-key/,
    );
  });

  it("honours a root-level --json for the models subcommand (issue #11)", () => {
    const program = buildProgram();
    const models = program.commands.find((c) => c.name() === "models");
    let seen: { json?: boolean } | undefined;
    models?.action((opts: ModelsOptions, cmd: Command) => {
      seen = withRootJson(opts, cmd); // replace the real action: no network in tests
    });
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    program.parse(["--json", "models", "--base-url", "http://x/v1"], { from: "user" });
    expect(seen).toMatchObject({ json: true });
  });

  it("honours a root-level --json for the run subcommand (issue #11)", () => {
    const program = buildProgram();
    const runCmd = program.commands.find((c) => c.name() === "run");
    let seen: { json?: boolean } | undefined;
    runCmd?.action((opts: RunOptions, cmd: Command) => {
      seen = withRootJson(opts, cmd); // replace the real action: no network in tests
    });
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    program.parse(["--json", "run", "--base-url", "http://x/v1"], { from: "user" });
    expect(seen).toMatchObject({ json: true });
  });

  it("leaves --json off when neither the root nor the subcommand set it", () => {
    const program = buildProgram();
    const models = program.commands.find((c) => c.name() === "models");
    let seen: { json?: boolean } | undefined;
    models?.action((opts: ModelsOptions, cmd: Command) => {
      seen = withRootJson(opts, cmd);
    });
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    program.parse(["models", "--base-url", "http://x/v1"], { from: "user" });
    expect(seen?.json).toBeUndefined();
  });
});

describe("root action (issue #11)", () => {
  const NAMES = ["run", "report", "models"];

  it("prints the about text when there are no operands", () => {
    const { io, out, err } = captureIo();
    expect(rootAction([], { json: false }, io, NAMES)).toBe(0);
    expect(out.join("")).toContain("llm-bench");
    expect(err.join("")).toBe("");
  });

  it("lists the commands for an unknown command", () => {
    const { io, err } = captureIo();
    expect(rootAction(["bogus-command"], { json: false }, io, NAMES)).toBe(1);
    const stderr = err.join("");
    expect(stderr).toContain("unknown command 'bogus-command'");
    for (const name of NAMES) expect(stderr).toContain(name);
    expect(stderr.trim().split("\n")).toHaveLength(1);
  });

  it("reports a root-level unknown option in one line", () => {
    const { io, err } = captureIo();
    expect(rootAction(["--bogus"], { json: false }, io, NAMES)).toBe(1);
    expect(err.join("")).toContain("unknown option '--bogus'");
    expect(err.join("").trim().split("\n")).toHaveLength(1);
  });

  it("prints the about JSON with a root-level --json and no operands", () => {
    const { io, out } = captureIo();
    expect(rootAction([], { json: true }, io, NAMES)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ name: "llm-bench" });
  });
});
