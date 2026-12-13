import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/program.js";
import type { ModelsOptions } from "../src/commands/models.js";
import type { RunOptions } from "../src/commands/run.js";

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
});
