import pkg from "../../package.json" with { type: "json" };

export const NAME = "llm-bench";
export const VERSION: string = pkg.version;
export const PITCH =
  "Benchmark any OpenAI-compatible endpoint: tokens/s, time to first token, latency percentiles and optional cost " +
  "per 1M tokens, with a shareable Markdown/JSON/HTML report.";
