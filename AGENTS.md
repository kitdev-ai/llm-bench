# AGENTS.md: llm-bench

TypeScript CLI (`llm-bench`) published to npm. Product spec: `docs/PRD.md`. Factory rules: `kitdev-ai/factory`
(`policies/`).

## Commands

- Install: `corepack enable && pnpm install` (Orca's `orca.yaml` does this for new worktrees).
- Run locally: `pnpm build && node dist/cli.js <args>`.
- Before pushing, run what CI runs: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

## Conventions

- `src/cli.ts` parses arguments only. Logic lives in `src/commands` and `src/lib` and takes an `io` object
  (stdout, stderr, env, cwd) so tests never spawn processes.
- Exit codes: 0 success, 1 user error (bad input, with a one-line hint), 2 internal error.
- Output for humans by default; `--json` for machines on every command that prints data.
- `--help` and `--version` always work offline and fast. No telemetry.
- Keep runtime dependencies minimal; justify each new one in the PR.
- Never publish from a workstation. Publishing happens only in `release.yml`.

## Verify

Show the exact commands you ran and their output in the PR, including one failing input.

## Workflow

Branch + PR per task; never push to `main`; never merge. CI (`ci`) and a second-agent review gate every merge:
OpenCode workers implement, a Claude worker reviews (factory `policies/agent-routing.md`).

## Testing against an endpoint

- Unit and integration tests use the fake OpenAI-compatible server in `tests/`; they never hit the network.
- For manual checks, an OpenAI-compatible model serves at `http://localhost:8000/v1` on the factory machine. It
  requires an API key: pass it through an env var (`OPENAI_API_KEY` or `--api-key-env`), never on the command line or
  in a file you commit. The key's location is documented under Local testing below. Never paste it into PRs, issues
  or logs.

## Local testing

- An OpenAI-compatible model serves at `http://127.0.0.1:8000/v1` on the factory machine.
- Its API key lives in `~/.config/opencode/opencode.json` under `provider.local-qwen4.options`. Read it at runtime
  into an environment variable (`OPENAI_API_KEY`, or the variable named by `--api-key-env`); never on the command
  line. Never print the key, commit it, or paste it into PRs, issues or logs.
