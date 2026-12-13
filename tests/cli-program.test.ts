import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";

describe("CLI program", () => {
  it("registers the models command", () => {
    const program = buildProgram();
    expect(program.commands.map((c) => c.name())).toContain("models");
  });

  it("has no --api-key flag on any command (the key only comes from the environment)", () => {
    const program = buildProgram();
    for (const cmd of [program, ...program.commands]) {
      for (const option of cmd.options) {
        expect(option.long).not.toBe("--api-key");
      }
    }
  });

  it("rejects --api-key on the models command", () => {
    const program = buildProgram();
    for (const cmd of [program, ...program.commands]) cmd.exitOverride();
    expect(() => program.parse(["models", "--base-url", "http://x/v1", "--api-key", "leak"], { from: "user" })).toThrow(
      /api-key/,
    );
  });
});
