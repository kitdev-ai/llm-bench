/**
 * Start the fake OpenAI-compatible server as a standalone process, for running
 * acceptance checks of the packaged CLI against the repo fixture.
 *
 * Usage: node tests/serve-fake.ts '<FakeServerOptions JSON>'
 * (the JSON argument is optional; `{}` starts a default server).
 *
 * The base URL is printed as the first stdout line; the process then stays
 * alive until SIGINT/SIGTERM. The `.ts` import extension is deliberate: Node's
 * type stripping does not rewrite `.js` specifiers to `.ts` the way tsup and
 * vitest do.
 */
import { startFakeOpenAiServer } from "./fake-openai-server.ts";

const arg = process.argv[2];
const opts = arg !== undefined ? (JSON.parse(arg) as Parameters<typeof startFakeOpenAiServer>[0]) : {};
const server = await startFakeOpenAiServer(opts);
process.stdout.write(`${server.baseUrl}\n`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void server.close().then(() => process.exit(0));
  });
}
