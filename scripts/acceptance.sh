#!/usr/bin/env bash
#
# scripts/acceptance.sh — black-box acceptance checks for llm-bench.
#
# Covers the acceptance checks of:
#   - issue #4  (M2: run command / load generator)   -> checks A1..A12, PRD S1 + S6.2
#   - issue #5  (M3: metrics)                        -> checks B1..B9, PRD S3 + section 4
#   - X1: timing plausibility with a generic per-token delay (verifier addition)
#   - issue #6  (M4: reports, PRD S4)                -> checks R1..R6 (extension)
#   - issue #7  (M5: cost, PRD S5)                   -> checks C1..C3 (extension)
#   - issue #11 (M1 follow-ups on the CLI surface)   -> checks F1..F8 (extension)
#   - E3/E4: real-endpoint --out run + report key scan (extension of B9)
#
# The A/B/X1 sections and the helper layer are the M2/M3 verifier's script
# (PR #12 verification report comment 7673783402) with one adjustment: the
# timing-sensitive checks (A5, B2, B3, X1) pass --warmup 1 so the per-process
# undici cold start stays out of the measured sample (see the check comments).
# The R/C/F/E sections are the M4/M5/follow-up extensions from PR #13.
#
# Conventions (from both issues):
#   - Every CLI check runs the PACKAGED binary: `pnpm pack`, then
#     `npm install -g --prefix <tmp-prefix> <tarball>`, then point BIN at the
#     installed `llm-bench`.
#   - The fake server runs from this repo: `node tests/serve-fake.ts '<options-json>'`
#     prints its base URL as its first stdout line. $BASE is that URL,
#     $STATS is $BASE/__stats (in-flight counter + recorded request log).
#   - No check may print the API key or a stack trace.
#
# Usage:
#   REPO=/path/to/llm-bench BIN=/path/to/installed/llm-bench ./scripts/acceptance.sh
#   SKIP_REAL=1 ./scripts/acceptance.sh   # skip the real-endpoint check B9 (e.g. in CI)
#
# B1 additionally needs the repo's dev dependencies (`pnpm install`), because it
# runs the unit test file with vitest.
#
# Exit code: 0 when every check passes, 1 otherwise. The script runs ALL checks
# (does not abort on the first failure) and prints each check's expected and
# actual result so one run gives the full report.

set -u

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
BIN="${BIN:-llm-bench}"
SKIP_REAL="${SKIP_REAL:-0}"

command -v jq   >/dev/null 2>&1 || { echo "acceptance.sh: jq is required"   >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "acceptance.sh: node is required" >&2; exit 1; }
if [ ! -x "$BIN" ]; then
  BIN="$(command -v "$BIN" 2>/dev/null || true)"
fi
if [ -z "$BIN" ] || [ ! -x "$BIN" ]; then
  echo "acceptance.sh: llm-bench binary not found (set BIN to the installed binary)" >&2
  exit 1
fi

BASE_TMP="/tmp/opencode"
[ -d "$BASE_TMP" ] || BASE_TMP="/tmp"
WORK="$(mktemp -d "$BASE_TMP/llm-bench-acceptance.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

PASS=0
FAIL=0
SKIP=0
N=0

note()  { printf '%s\n' "$*"; }
ok()    { PASS=$((PASS+1)); N=$((N+1)); printf 'PASS  %s\n' "$1"; }
bad()   { FAIL=$((FAIL+1)); N=$((N+1)); printf 'FAIL  %s\n        expected: %s\n        actual:   %s\n' "$1" "$2" "$3"; }
skip()  { SKIP=$((SKIP+1)); N=$((N+1)); printf 'SKIP  %s (%s)\n' "$1" "$2"; }

# assert_eq <name> <expected> <actual>
assert_eq() {
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "$2" "$3"; fi
}

# in_range <value> <lo> <hi>  -> exit 0 when lo <= value <= hi
in_range() {
  awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(v >= lo && v <= hi) }'
}

FAKE_PID=""
FAKE_N=0

# start_fake [options-json]  -> sets BASE, STATS, FAKE_PID
start_fake() {
  local opts="${1:-\{\}}"
  FAKE_N=$((FAKE_N+1))
  local out="$WORK/fake-$FAKE_N.out" err="$WORK/fake-$FAKE_N.err"
  stop_fake
  # Node >= 22.18 / 23.6 strips types natively; older Node (>= 22.12) needs the flag.
  ( cd "$REPO" && exec node tests/serve-fake.ts "$opts" ) >"$out" 2>"$err" &
  FAKE_PID=$!
  local i
  for i in $(seq 1 100); do
    [ -s "$out" ] && break
    kill -0 "$FAKE_PID" 2>/dev/null || break
    sleep 0.1
  done
  if [ ! -s "$out" ]; then
    # retry with explicit type stripping (Node 22.12 - 22.17)
    ( cd "$REPO" && exec node --experimental-strip-types tests/serve-fake.ts "$opts" ) >"$out" 2>"$err" &
    FAKE_PID=$!
    for i in $(seq 1 100); do
      [ -s "$out" ] && break
      kill -0 "$FAKE_PID" 2>/dev/null || break
      sleep 0.1
    done
  fi
  if [ ! -s "$out" ]; then
    note "fake server failed to start:"
    sed 's/^/        /' "$err"
    exit 1
  fi
  BASE="$(head -1 "$out")"
  STATS="$BASE/__stats"
}

stop_fake() {
  if [ -n "$FAKE_PID" ] && kill -0 "$FAKE_PID" 2>/dev/null; then
    kill "$FAKE_PID" 2>/dev/null
    wait "$FAKE_PID" 2>/dev/null
  fi
  FAKE_PID=""
}

# get_stats <name>  -> curls $STATS into $WORK/<name>.stats.json, prints the path
get_stats() {
  local path="$WORK/$1.stats.json"
  curl -sf --max-time 5 "$STATS" > "$path"
  printf '%s\n' "$path"
}

# run_cli <name> <args...>  -> runs the CLI, captures into $OUT, $ERR, sets $RC
run_cli() {
  local name="$1"; shift
  OUT="$WORK/$name.out"
  ERR="$WORK/$name.err"
  "$BIN" "$@" >"$OUT" 2>"$ERR"
  RC=$?
}

# no_stack <file> -> exit 0 when the file has no stack-trace shape
no_stack() {
  ! grep -Eq '^[[:space:]]+at [A-Za-z_$]|[A-Za-z_$].*\(.*:[0-9]+:[0-9]+\)$|node:internal' "$1"
}

# jq_all <name> <expected-description> <jq-expr> <file>
# Runs `jq -e '<expr>' <file>`; PASS when jq exits 0 (expression truthy).
jq_pass() {
  local name="$1" desc="$2" expr="$3" file="$4"
  local actual
  actual="$(jq -e "$expr" "$file" 2>&1)"
  local rc=$?
  if [ $rc -eq 0 ]; then
    ok "$name ($desc)"
  else
    bad "$name ($desc)" "jq -e exit 0 (truthy)" "jq exit $rc: $actual"
  fi
}

note "== llm-bench acceptance checks =="
note "binary: $BIN ($("$BIN" --version 2>/dev/null | head -1))"
note "repo:   $REPO"
note ""

# ---------------------------------------------------------------------------
# Issue #4 — M2: run command (load generator). PRD S1, S6.2, S2.
# ---------------------------------------------------------------------------
note "-- issue #4: run command --"

# A1. Default run.
start_fake '{}'
run_cli a1 run --base-url "$BASE" --model fake-model
if [ $RC -eq 0 ] \
  && head -1 "$OUT" | grep -Eq "^llm-bench [0-9]+\.[0-9]+\.[0-9]+[a-z0-9.-]* +model=fake-model +requests=10 \(\\+1 warmup\) +concurrency=1 +max_tokens=256 *\$" \
  && grep -q "TTFT" "$OUT" && grep -q "p50" "$OUT" && grep -q "p95" "$OUT" \
  && grep -qi "latency" "$OUT" && grep -qi "decode" "$OUT" && grep -qi "throughput" "$OUT" \
  && jq -e '.chatCompletions == 11' "$(get_stats a1)" >/dev/null 2>&1 \
  && no_stack "$OUT" && no_stack "$ERR"; then
  ok "A1 default run: exit 0, exact header, summary table (TTFT/latency/decode/throughput p50+p95), 11 chat completions (10+1 warmup), no stack trace"
else
  bad "A1 default run" \
    "exit 0; header 'llm-bench <version>  model=fake-model  requests=10 (+1 warmup)  concurrency=1  max_tokens=256'; table with TTFT/latency/decode/throughput p50/p95; stats chatCompletions==11; no stack trace" \
    "rc=$RC; header1=$(head -1 "$OUT"); stats=$(jq -c '{chatCompletions}' "$(get_stats a1f)" 2>/dev/null)"
fi
# A1b: the issue lists "requests ok/failed" among the summary contents. The
# implementation (PRD section 4 rendering) conveys it via the TTY progress line
# and the all-failures line; the non-TTY all-success table omits an explicit
# ok/failed row. Check the TTY progress line, then NOTE the non-TTY gap.
TTY_OUT="$WORK/a1tty.out"
if command -v script >/dev/null 2>&1; then
  start_fake '{}'
  script -qec "$BIN run --base-url $BASE --model fake-model --requests 3 --warmup 0" /dev/null > "$TTY_OUT" 2>&1
  if grep -Eq 'ok=[0-9]+ failed=[0-9]+' "$TTY_OUT"; then
    ok "A1b TTY progress conveys requests ok/failed (ok=N failed=M on stderr per PRD section 4)"
  else
    bad "A1b TTY progress" "progress line with ok=/failed= on a TTY" "no ok=/failed= found in pty capture"
  fi
  note "      NOTE: on non-TTY stdout the all-success summary table omits an explicit"
  note "      ok/failed row (issue #4 check 1 wording vs PRD section 4 example, which the"
  note "      implementation follows; flagged for the owner, not treated as a failure)."
  stop_fake
fi
stop_fake

# A2. Load flags honoured.
start_fake '{}'
run_cli a2 run --base-url "$BASE" --model fake-model --requests 3 --concurrency 2 --warmup 2 --max-tokens 64
A2_STATS="$(get_stats a2)"
if [ $RC -eq 0 ] \
  && jq -e '.chatCompletions == 5' "$A2_STATS" >/dev/null 2>&1 \
  && jq -e 'all(.requests[] | select(.url == "/v1/chat/completions"); (.body | fromjson | .max_tokens) == 64)' "$A2_STATS" >/dev/null 2>&1 \
  && no_stack "$OUT" && no_stack "$ERR"; then
  ok "A2 load flags: exit 0, exactly 5 chat completions (3+2 warmup), every body has max_tokens:64"
else
  bad "A2 load flags" \
    "exit 0; stats chatCompletions==5; all recorded bodies max_tokens==64" \
    "rc=$RC; stats=$(jq -c '{chatCompletions, maxtok: ([.requests[] | select(.url == \"/v1/chat/completions\") | .body | fromjson | .max_tokens] | unique)}' "$A2_STATS" 2>/dev/null)"
fi
stop_fake

# A3. Concurrency cap.
start_fake '{"ttftMs":100,"interTokenMs":50}'
run_cli a3 run --base-url "$BASE" --model fake-model --requests 8 --concurrency 3 --warmup 0
PEAK="$(jq -r '.inFlightPeak' "$(get_stats a3)" 2>/dev/null)"
if [ $RC -eq 0 ] && [ -n "$PEAK" ] && [ "$PEAK" -le 3 ]; then
  ok "A3 concurrency cap: exit 0, inFlightPeak=$PEAK (<= 3)"
  if [ "$PEAK" -lt 3 ]; then
    note "      note: peak below the 3-request cap; concurrency under-used on this run"
  fi
else
  bad "A3 concurrency cap" "exit 0; inFlightPeak <= 3" "rc=$RC; inFlightPeak=$PEAK"
fi
stop_fake

# A4. Warmup excluded from samples.
start_fake '{}'
run_cli a4 run --base-url "$BASE" --model fake-model --requests 2 --warmup 3 --json
if [ $RC -eq 0 ] \
  && jq -e '(.samples | length) == 2' "$OUT" >/dev/null 2>&1 \
  && jq -e '.summary.requests == 2' "$OUT" >/dev/null 2>&1 \
  && jq -e '.chatCompletions == 5' "$(get_stats a4)" >/dev/null 2>&1; then
  ok "A4 warmup excluded: samples==2, summary.requests==2, 5 completions recorded (warmup ran, not sampled)"
else
  bad "A4 warmup excluded" \
    "samples length 2; summary.requests 2; stats chatCompletions 5" \
    "rc=$RC; samples=$(jq '.samples | length' "$OUT" 2>/dev/null); stats=$(jq -c '{chatCompletions}' "$(get_stats a4f)" 2>/dev/null)"
fi
stop_fake

# A5. Slow-stream timing (D=50ms inter-token, ttft=200ms, 4 content tokens).
# --warmup 1 so the measured samples do not pay the per-process undici cold
# start (~15-45ms depending on host), which would push sample 1 outside the
# ±20% window (see the #12 verification report's cold-start observation).
start_fake '{"ttftMs":200,"interTokenMs":50}'
run_cli a5 run --base-url "$BASE" --model fake-model --requests 3 --warmup 1 --json
A5_BAD=""
for i in 1 2 3; do
  TTFT="$(jq -r ".samples[$i-1].ttft_ms // empty" "$OUT" 2>/dev/null)"
  DEC="$(jq -r ".samples[$i-1].decode_tokens_per_sec // empty" "$OUT" 2>/dev/null)"
  LAT="$(jq -r ".samples[$i-1].latency_ms // empty" "$OUT" 2>/dev/null)"
  in_range "${TTFT:-nan}" 160 240 || A5_BAD="$A5_BAD sample$i ttft=$TTFT (want 160-240);"
  in_range "${DEC:-nan}" 16 24   || A5_BAD="$A5_BAD sample$i decode=$DEC (want 16-24);"
  in_range "${LAT:-nan}" 280 420 || A5_BAD="$A5_BAD sample$i latency=$LAT (want 280-420);"
done
if [ $RC -eq 0 ] && [ -z "$A5_BAD" ]; then
  ok "A5 slow-stream timing: all 3 samples ttft 160-240ms, decode 16-24 tok/s, latency 280-420ms"
else
  bad "A5 slow-stream timing" "rc=0; every ttft 160-240, decode 16-24, latency 280-420" "rc=$RC;$A5_BAD"
fi
stop_fake

# A6. All requests fail -> exit 1 (http_5xx), one JSON object on stdout with --json,
#     one-line stderr hint without --json.
start_fake '{"failStatus":500}'
run_cli a6 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --json
A6_OK=1
[ $RC -eq 1 ] || A6_OK=0
jq -e '(.summary.ok == 0) and (.summary.failed == 2)' "$OUT" >/dev/null 2>&1 || A6_OK=0
jq -e '(.samples | length == 2) and all(.samples[]; .ok == false and .error_kind == "http_5xx")' "$OUT" >/dev/null 2>&1 || A6_OK=0
jq -es '(length == 1) and (.[0] | type == "object")' "$OUT" >/dev/null 2>&1 || A6_OK=0
no_stack "$OUT" && no_stack "$ERR" || A6_OK=0
if [ $A6_OK -eq 1 ]; then
  ok "A6 all-fail --json: exit 1, exactly one JSON object, ok==0 failed==2, error_kind http_5xx, no stack trace"
else
  bad "A6 all-fail --json" "exit 1; single JSON object; summary.ok==0, failed==2; samples error_kind http_5xx; no stack trace" "rc=$RC; out=$(head -c 200 "$OUT")"
fi
run_cli a6h run --base-url "$BASE" --model fake-model --requests 2 --warmup 0
ERRLINES="$(wc -l < "$ERR" | tr -d ' ')"
if [ $RC -eq 1 ] && [ -s "$ERR" ] && [ "$ERRLINES" -le 2 ] && no_stack "$ERR" \
  && grep -Eq '^Requests +0 ok / 2 failed' "$OUT" && grep -Eq '^Errors +http_5xx: 2' "$OUT"; then
  ok "A6b all-fail human: exit 1 with one-line stderr hint, stdout 'Requests 0 ok / 2 failed' + Errors line"
else
  bad "A6b all-fail human" "exit 1; one-line stderr hint; stdout 'Requests 0 ok / 2 failed'; no stack trace" "rc=$RC; stderr lines=$ERRLINES: $(head -2 "$ERR")"
fi
stop_fake

# A7. Partial failure -> exit 0 (failEveryNth:2 -> every 2nd request fails).
start_fake '{"failEveryNth":2}'
run_cli a7 run --base-url "$BASE" --model fake-model --requests 4 --warmup 0 --json
if [ $RC -eq 0 ] \
  && jq -e '[.samples[] | select(.ok == true)] | length == 2' "$OUT" >/dev/null 2>&1 \
  && jq -e '[.samples[] | select(.error_kind == "http_5xx")] | length == 2' "$OUT" >/dev/null 2>&1 \
  && jq -e '.summary.ok == 2 and .summary.failed == 2' "$OUT" >/dev/null 2>&1 \
  && jq -e '.chatFailed == 2' "$(get_stats a7)" >/dev/null 2>&1; then
  ok "A7 partial failure: exit 0, 2 ok + 2 http_5xx samples, summary.ok==2 failed==2, server forced 2 failures"
else
  bad "A7 partial failure" "exit 0; 2 ok, 2 http_5xx; summary ok==2 failed==2; stats chatFailed==2" "rc=$RC; summary=$(jq -c '.summary | {ok, failed}' "$OUT" 2>/dev/null); stats=$(jq -c '{chatFailed}' "$(get_stats a7f)" 2>/dev/null)"
fi
# A7 human mode: the summary carries an Errors line for the failed class.
run_cli a7h run --base-url "$BASE" --model fake-model --requests 4 --warmup 0
if [ $RC -eq 0 ] && grep -Eq '^Errors +http_5xx: 2' "$OUT"; then
  ok "A7b partial failure human: Errors http_5xx: 2 line in the summary"
else
  bad "A7b partial failure human" "summary carries 'Errors http_5xx: 2'" "rc=$RC; table=$(tail -4 "$OUT" | tr '\n' '|')"
fi
stop_fake

# A8. Timeout (black-hole server).
start_fake '{"blackHole":true}'
run_cli a8 run --base-url "$BASE" --model fake-model --requests 1 --warmup 0 --timeout 1 --json
if [ $RC -eq 1 ] \
  && jq -e '.samples[0].error_kind == "timeout"' "$OUT" >/dev/null 2>&1 \
  && no_stack "$OUT" && no_stack "$ERR"; then
  ok "A8 timeout: exit 1, error_kind timeout, no stack trace"
else
  bad "A8 timeout" "exit 1; samples[0].error_kind == timeout; no stack trace" "rc=$RC; sample=$(jq -c '.samples[0]' "$OUT" 2>/dev/null | head -c 200)"
fi
stop_fake

# A9. --json parses with jq, exact schema, config carries no key field.
start_fake '{}'
run_cli a9 run --base-url "$BASE" --model fake-model --requests 2 --warmup 1 --json
if [ $RC -eq 0 ] \
  && jq -e '.schema_version == 1 and (.config | has("base_url") and has("model") and has("requests") and has("concurrency") and has("warmup") and has("max_tokens")) and (.samples | length == 2) and (.summary.requests == 2)' "$OUT" >/dev/null 2>&1 \
  && jq -es '(length == 1) and (.[0] | type == "object")' "$OUT" >/dev/null 2>&1 \
  && ! jq -e '(.config | keys | map(ascii_downcase) | map(select(test("api[_-]?key|secret|password|credential|authoriz|bearer|access[_-]?token")))) | length > 0' "$OUT" >/dev/null 2>&1; then
  ok "A9 --json: single JSON object, schema_version 1, config has all required fields, no key-like config field, samples==2, summary.requests==2"
else
  bad "A9 --json" "schema check prints true; single JSON object; no key-like field in config" "rc=$RC; config keys=$(jq -c '.config | keys' "$OUT" 2>/dev/null)"
fi
stop_fake

# A10. Prompts: --prompt and --prompt-file round-robin.
start_fake '{}'
run_cli a10 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --prompt "hello world"
A10_STATS="$(get_stats a10)"
if [ $RC -eq 0 ] \
  && jq -e '[.requests[] | select(.url == "/v1/chat/completions") | .body | fromjson | .messages[0].content] == ["hello world", "hello world"]' "$A10_STATS" >/dev/null 2>&1; then
  ok "A10a --prompt: recorded bodies carry messages[0].content == 'hello world'"
else
  bad "A10a --prompt" "recorded contents all 'hello world'" "rc=$RC; contents=$(jq -c '[.requests[] | select(.url == \"/v1/chat/completions\") | .body | fromjson | .messages[0].content]' "$A10_STATS" 2>/dev/null)"
fi
printf 'line1\nline2\n' > "$WORK/prompts.txt"
start_fake '{}'
run_cli a10b run --base-url "$BASE" --model fake-model --requests 4 --warmup 0 --prompt-file "$WORK/prompts.txt"
A10B_STATS="$(get_stats a10b)"
if [ $RC -eq 0 ] \
  && jq -e '[.requests[] | select(.url == "/v1/chat/completions") | .body | fromjson | .messages[0].content] == ["line1", "line2", "line1", "line2"]' "$A10B_STATS" >/dev/null 2>&1; then
  ok "A10b --prompt-file: round-robin line1, line2, line1, line2"
else
  bad "A10b --prompt-file" "contents round-robin [line1, line2, line1, line2]" "rc=$RC; contents=$(jq -c '[.requests[] | select(.url == \"/v1/chat/completions\") | .body | fromjson | .messages[0].content]' "$A10B_STATS" 2>/dev/null)"
fi
stop_fake

# A11. Model auto-detection (S6.2).
start_fake '{"models":["only-model"]}'
run_cli a11 run --base-url "$BASE"
A11_STATS="$(get_stats a11)"
if [ $RC -eq 0 ] \
  && jq -e '.chatCompletions == 11' "$A11_STATS" >/dev/null 2>&1 \
  && jq -e 'all(.requests[] | select(.url == "/v1/chat/completions"); (.body | fromjson | .model) == "only-model")' "$A11_STATS" >/dev/null 2>&1; then
  ok "A11a auto-detect: single listed model used without --model (11 requests recorded, all model=only-model)"
else
  bad "A11a auto-detect" "exit 0, all recorded bodies model==only-model" "rc=$RC; models=$(jq -c '[.requests[] | select(.url == \"/v1/chat/completions\") | .body | fromjson | .model] | unique' "$A11_STATS" 2>/dev/null)"
fi
start_fake '{"models":["model-a","model-b"]}'
run_cli a11b run --base-url "$BASE"
if [ $RC -eq 1 ] && grep -q -- "--model" "$ERR" && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ]; then
  ok "A11b ambiguous models: exit 1 with one-line hint mentioning --model"
else
  bad "A11b ambiguous models" "exit 1; one-line stderr hint mentioning --model" "rc=$RC; stderr=$(head -2 "$ERR")"
fi
stop_fake

# A12. Key safety (S2).
start_fake '{"apiKey":"SENTINEL-KEY"}'
OPENAI_API_KEY=SENTINEL-KEY "$BIN" run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 >"$WORK/a12a.out" 2>"$WORK/a12a.err"
RC=$?; OUT="$WORK/a12a.out"; ERR="$WORK/a12a.err"
if [ $RC -eq 0 ] && ! grep -qF "SENTINEL-KEY" "$OUT" "$ERR" && no_stack "$OUT" && no_stack "$ERR"; then
  ok "A12a key safety (human): exit 0, SENTINEL-KEY absent from stdout+stderr, no stack trace"
else
  bad "A12a key safety (human)" "exit 0; no SENTINEL-KEY in output" "rc=$RC; leak=$(grep -lF 'SENTINEL-KEY' "$OUT" "$ERR" 2>/dev/null || echo none)"
fi
OPENAI_API_KEY=SENTINEL-KEY "$BIN" run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --json >"$WORK/a12b.out" 2>"$WORK/a12b.err"
RC=$?
if [ $RC -eq 0 ] && ! grep -qF "SENTINEL-KEY" "$WORK/a12b.out" "$WORK/a12b.err" && no_stack "$WORK/a12b.out"; then
  ok "A12b key safety (--json): exit 0, SENTINEL-KEY absent, no stack trace"
else
  bad "A12b key safety (--json)" "exit 0; no SENTINEL-KEY in output" "rc=$RC; leak=$(grep -lF 'SENTINEL-KEY' "$WORK/a12b.out" "$WORK/a12b.err" 2>/dev/null || echo none)"
fi
stop_fake
start_fake '{}'
env -u OPENAI_API_KEY "$BIN" run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 >"$WORK/a12c.out" 2>"$WORK/a12c.err"
RC=$?
if [ $RC -eq 0 ]; then
  ok "A12c keyless run against keyless server: exit 0"
else
  bad "A12c keyless run" "exit 0 without any API key" "rc=$RC; stderr=$(head -1 "$WORK/a12c.err")"
fi
stop_fake

# ---------------------------------------------------------------------------
# Issue #5 — M3: metrics. PRD S3, section 4.
# ---------------------------------------------------------------------------
note ""
note "-- issue #5: metrics --"

# B1. Percentiles pinned (unit).
if command -v pnpm >/dev/null 2>&1 && [ -d "$REPO/node_modules" ]; then
  ( cd "$REPO" && pnpm vitest run tests/metrics.test.ts ) >"$WORK/b1.out" 2>&1
  RC=$?
  if [ $RC -eq 0 ] && grep -Eq "2\.5" "$REPO/tests/metrics.test.ts" && grep -Eq "3\.7|3\.85|3\.97" "$REPO/tests/metrics.test.ts"; then
    ok "B1 percentile unit tests: vitest exit 0; test file pins p50=2.5, p90~3.7, p95~3.85, p99~3.97 for [1,2,3,4]"
  elif [ $RC -eq 0 ]; then
    ok "B1 percentile unit tests: vitest exit 0"
  else
    bad "B1 percentile unit tests" "vitest exit 0" "rc=$RC; tail: $(tail -3 "$WORK/b1.out" | tr '\n' ' ')"
  fi
else
  skip "B1 percentile unit tests" "pnpm/node_modules not available"
fi

# B2. TTFT includes reasoning (S3.1). --warmup 1 keeps the per-process undici
# cold start (~44ms on GitHub runners) out of the measured sample (see A5).
start_fake '{"reasoningTokens":["th","ink"],"ttftMs":100,"interTokenMs":50}'
run_cli b2 run --base-url "$BASE" --model fake-model --requests 1 --warmup 1 --json
B2_TTFT="$(jq -r '.samples[0].ttft_ms // empty' "$OUT" 2>/dev/null)"
B2_TTFC="$(jq -r '.samples[0].ttfc_ms // empty' "$OUT" 2>/dev/null)"
B2_CTOK="$(jq -r '.samples[0].completion_tokens // empty' "$OUT" 2>/dev/null)"
B2_OK=1
[ $RC -eq 0 ] || B2_OK=0
in_range "${B2_TTFT:-nan}" 80 120 || B2_OK=0
{ [ -n "$B2_TTFC" ] && awk -v a="$B2_TTFC" -v b="$B2_TTFT" 'BEGIN { exit !(a > b) }'; } || B2_OK=0
[ "$B2_CTOK" = "6" ] || B2_OK=0
if [ $B2_OK -eq 1 ]; then
  ok "B2 TTFT includes reasoning: ttft=${B2_TTFT}ms (80-120), ttfc=${B2_TTFC}ms > ttft, completion_tokens==6"
else
  bad "B2 TTFT includes reasoning" "ttft 80-120ms; ttfc > ttft; completion_tokens==6" "rc=$RC; ttft=$B2_TTFT ttfc=$B2_TTFC tokens=$B2_CTOK"
  note "      note: sample[0] of a fresh process pays Node's undici cold start (~15-25ms);"
  note "      B2b below checks the warm path of the same run to separate that from a metrics bug."
fi
# B2b: warm-path TTFT (samples after the first in the same process reuse the
# connection pool): must sit inside 80-120ms; the first sample may sit above it
# purely from client cold start.
run_cli b2b run --base-url "$BASE" --model fake-model --requests 3 --warmup 0 --json
B2B_BAD=""
for i in 2 3; do
  TTFT_I="$(jq -r ".samples[$i-1].ttft_ms // empty" "$OUT" 2>/dev/null)"
  in_range "${TTFT_I:-nan}" 80 120 || B2B_BAD="$B2B_BAD sample$i ttft=$TTFT_I;"
done
if [ $RC -eq 0 ] && [ -z "$B2B_BAD" ]; then
  ok "B2b warm-path TTFT: samples 2-3 within 80-120ms (cold-start excluded by connection reuse)"
else
  bad "B2b warm-path TTFT" "samples 2-3 ttft within 80-120ms" "rc=$RC;$B2B_BAD"
fi
stop_fake

# B3. Decode rate formula (S3.2). --warmup 1 as in A5 (cold-start floor).
start_fake '{"ttftMs":200,"interTokenMs":50}'
run_cli b3 run --base-url "$BASE" --model fake-model --requests 2 --warmup 1 --json
B3_BAD=""
for i in 1 2; do
  DEC="$(jq -r ".samples[$i-1].decode_tokens_per_sec // empty" "$OUT" 2>/dev/null)"
  LAT="$(jq -r ".samples[$i-1].latency_ms // empty" "$OUT" 2>/dev/null)"
  CTOK="$(jq -r ".samples[$i-1].completion_tokens // empty" "$OUT" 2>/dev/null)"
  [ "$CTOK" = "4" ] || B3_BAD="$B3_BAD sample$i tokens=$CTOK;"
  in_range "${DEC:-nan}" 16 24   || B3_BAD="$B3_BAD sample$i decode=$DEC (want 16-24);"
  in_range "${LAT:-nan}" 280 420 || B3_BAD="$B3_BAD sample$i latency=$LAT (want 280-420);"
done
if [ $RC -eq 0 ] && [ -z "$B3_BAD" ]; then
  ok "B3 decode formula: per-sample decode ~20 tok/s (16-24), latency ~350ms (280-420), 4 tokens"
else
  bad "B3 decode formula" "decode 16-24, latency 280-420, 4 tokens per sample" "rc=$RC;$B3_BAD"
fi
B3_JSON="$OUT"
stop_fake

# B4. Aggregate throughput (S3.3): interTokenMs=100, 4 tokens, concurrency 1, 4 requests.
start_fake '{"interTokenMs":100}'
run_cli b4 run --base-url "$BASE" --model fake-model --requests 4 --concurrency 1 --warmup 0 --json
THR="$(jq -r '.summary.throughput_tokens_per_sec // empty' "$OUT" 2>/dev/null)"
if [ $RC -eq 0 ] && in_range "${THR:-nan}" 10.7 16.0; then
  ok "B4 aggregate throughput: ${THR} tok/s (want 10.7-16.0 ~ 16 tokens / 1.2s)"
else
  bad "B4 aggregate throughput" "throughput 10.7-16.0 tok/s" "rc=$RC; throughput=$THR"
fi
stop_fake

# B5. Percentile ordering + all four percentile blocks in --json.
jq_pass "B5a percentile ordering" "p50<=p90<=p95<=p99 (ttft) and p50<=p95 (latency)" \
  '.summary.ttft_ms.p50 <= .summary.ttft_ms.p90 and .summary.ttft_ms.p90 <= .summary.ttft_ms.p95 and .summary.ttft_ms.p95 <= .summary.ttft_ms.p99 and (.summary.latency_ms.p50 <= .summary.latency_ms.p95)' \
  "$B3_JSON"
jq_pass "B5b percentile blocks present" "p50/p90/p95/p99 for ttft_ms, ttfc_ms, latency_ms, decode_tokens_per_sec" \
  '(.summary.ttft_ms | has("p50") and has("p90") and has("p95") and has("p99")) and (.summary.ttfc_ms | has("p50") and has("p90") and has("p95") and has("p99")) and (.summary.latency_ms | has("p50") and has("p90") and has("p95") and has("p99")) and (.summary.decode_tokens_per_sec | has("p50") and has("p90") and has("p95") and has("p99"))' \
  "$B3_JSON"

# B6. token_counts estimated vs server (S3.4).
start_fake '{"noUsage":true}'
run_cli b6 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --json
if [ $RC -eq 0 ] \
  && jq -e '.summary.token_counts == "estimated"' "$OUT" >/dev/null 2>&1 \
  && jq -e 'all(.samples[]; .token_counts == "estimated" and .completion_tokens == 4)' "$OUT" >/dev/null 2>&1; then
  ok "B6a noUsage: token_counts 'estimated' everywhere, completion_tokens==4 from deltas"
else
  bad "B6a noUsage" "token_counts estimated; 4 tokens per sample" "rc=$RC; summary=$(jq -c '.summary.token_counts' "$OUT" 2>/dev/null)"
fi
stop_fake
start_fake '{}'
run_cli b6b run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --json
if [ $RC -eq 0 ] && jq -e '.summary.token_counts == "server"' "$OUT" >/dev/null 2>&1; then
  ok "B6b with usage: token_counts 'server'"
else
  bad "B6b with usage" "token_counts server" "rc=$RC; summary=$(jq -c '.summary.token_counts' "$OUT" 2>/dev/null)"
fi
stop_fake

# B7. Error counts by kind, excluded from stats (S3.6).
start_fake '{"failStatus":429}'
run_cli b7 run --base-url "$BASE" --model fake-model --requests 3 --warmup 0 --json
B7_OK=1
[ $RC -eq 1 ] || B7_OK=0
jq -e '.summary.errors.http_4xx == 3 and .summary.failed == 3' "$OUT" >/dev/null 2>&1 || B7_OK=0
jq -e 'all(.samples[]; .ok == false and (.error_kind != null) and (.error_message != null) and (has("latency_ms") | not))' "$OUT" >/dev/null 2>&1 || B7_OK=0
jq -e '.summary.ttft_ms == null and .summary.latency_ms == null and .summary.decode_tokens_per_sec == null and .summary.throughput_tokens_per_sec == null' "$OUT" >/dev/null 2>&1 || B7_OK=0
if [ $B7_OK -eq 1 ]; then
  ok "B7a all 429: errors.http_4xx==3, failed==3, samples carry error_kind/message and no latency_ms, timing stats null"
else
  bad "B7a all 429" "http_4xx==3; failed==3; no latency_ms on failed samples; ttft/latency/decode/throughput null" "rc=$RC; errors=$(jq -c '.summary.errors' "$OUT" 2>/dev/null); stats=$(jq -c '.summary | {ttft_ms, latency_ms}' "$OUT" 2>/dev/null)"
fi
stop_fake
start_fake '{"blackHole":true}'
run_cli b7b run --base-url "$BASE" --model fake-model --requests 1 --warmup 0 --timeout 1 --json
if [ $RC -eq 1 ] && jq -e '.summary.errors.timeout == 1' "$OUT" >/dev/null 2>&1; then
  ok "B7b black-hole: errors.timeout==1"
else
  bad "B7b black-hole" "errors.timeout==1" "rc=$RC; errors=$(jq -c '.summary.errors' "$OUT" 2>/dev/null)"
fi
stop_fake

# B8. TTFC recorded separately (S3.1) — re-run reasoning server, assert every sample.
start_fake '{"reasoningTokens":["th","ink"],"ttftMs":100,"interTokenMs":50}'
run_cli b8 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --json
if [ $RC -eq 0 ] \
  && jq -e '(.samples | length == 2) and all(.samples[]; (.ttft_ms != null) and (.ttfc_ms != null) and (.ttfc_ms >= .ttft_ms))' "$OUT" >/dev/null 2>&1; then
  ok "B8 TTFC separate: every sample has ttft_ms and ttfc_ms with ttfc >= ttft"
else
  bad "B8 TTFC separate" "every sample has ttft_ms, ttfc_ms, ttfc >= ttft" "rc=$RC; samples=$(jq -c '[.samples[] | {ttft_ms, ttfc_ms}]' "$OUT" 2>/dev/null)"
fi
stop_fake

# B9. Real endpoint (skipped in CI unless the endpoint is up).
REAL_BASE="http://127.0.0.1:8000/v1"
REAL_UP=0
# Any HTTP answer (even 401) means the endpoint is up; only connection failures count as down.
if command -v curl >/dev/null 2>&1 && curl -s -o /dev/null --max-time 3 "$REAL_BASE/models"; then
  REAL_UP=1
fi
if [ "$SKIP_REAL" = "1" ]; then
  skip "B9 real endpoint" "SKIP_REAL=1"
elif [ $REAL_UP -eq 0 ]; then
  skip "B9 real endpoint" "no endpoint at $REAL_BASE"
else
  KEY_FILE="$HOME/.config/opencode/opencode.json"
  if [ -f "$KEY_FILE" ] && command -v jq >/dev/null 2>&1; then
    REAL_KEY="$(jq -r '.provider["local-qwen4"].options.apiKey // empty' "$KEY_FILE" 2>/dev/null)"
  else
    REAL_KEY=""
  fi
  if [ -z "$REAL_KEY" ]; then
    skip "B9 real endpoint" "no key at $KEY_FILE provider.local-qwen4.options"
  else
    OPENAI_API_KEY="$REAL_KEY" "$BIN" run --base-url "$REAL_BASE" --model qwen4-35b \
      --requests 5 --concurrency 2 --warmup 1 --json >"$WORK/b9.out" 2>"$WORK/b9.err"
    RC=$?
    B9_OK=1
    [ $RC -eq 0 ] || B9_OK=0
    jq -e '.' "$WORK/b9.out" >/dev/null 2>&1 || B9_OK=0
    jq -e '.summary.ok >= 1' "$WORK/b9.out" >/dev/null 2>&1 || B9_OK=0
    jq -e '.summary.ttft_ms.p50 > 0' "$WORK/b9.out" >/dev/null 2>&1 || B9_OK=0
    jq -e '.summary.decode_tokens_per_sec.p50 > 0' "$WORK/b9.out" >/dev/null 2>&1 || B9_OK=0
    jq -e '.summary.throughput_tokens_per_sec > 0' "$WORK/b9.out" >/dev/null 2>&1 || B9_OK=0
    grep -qF "$REAL_KEY" "$WORK/b9.out" "$WORK/b9.err" 2>/dev/null && B9_OK=0
    if [ $B9_OK -eq 1 ]; then
      ok "B9 real endpoint: exit 0, jq parses, ok>=1, ttft/decode/throughput > 0, key absent from output"
    else
      bad "B9 real endpoint" "exit 0; summary.ok>=1; ttft p50>0; decode p50>0; throughput>0; no key leak" "rc=$RC; summary=$(jq -c '.summary | {ok, failed}' "$WORK/b9.out" 2>/dev/null)"
    fi
    # E3/E4 (extension, issues #6/#7): a real run with --out and prices writes
    # the three report formats with a cost section, and the key never lands in them.
    "$BIN" run --base-url "$REAL_BASE" --model qwen4-35b \
      --requests 2 --concurrency 1 --warmup 0 --price-per-hour 1.5 \
      --out "$WORK/real-bench" --format json,md,html >"$WORK/e3.out" 2>"$WORK/e3.err"
    RC=$?
    E3_OK=1
    [ $RC -eq 0 ] || E3_OK=0
    { [ -s "$WORK/real-bench/report.json" ] && [ -s "$WORK/real-bench/report.md" ] && [ -s "$WORK/real-bench/report.html" ]; } || E3_OK=0
    jq -e 'has("cost") and (.samples | length == 2)' "$WORK/real-bench/report.json" >/dev/null 2>&1 || E3_OK=0
    no_stack "$WORK/e3.out" && no_stack "$WORK/e3.err" || E3_OK=0
    if [ $E3_OK -eq 1 ]; then
      ok "E3 real --out run: exit 0, three report formats written, cost section present, no stack trace"
    else
      bad "E3 real --out run" "exit 0; report.json/md/html written; cost section; samples==2" "rc=$RC; err=$(head -1 "$WORK/e3.err" 2>/dev/null)"
    fi
    # The endpoint key is a very short dummy whose value can collide with common
    # CSS keywords, so whole-file scans of the HTML report (inline CSS) are only
    # meaningful for keys of 8+ characters; report.json/md are always scanned.
    E3_FILES="$WORK/real-bench/report.json $WORK/real-bench/report.md"
    [ "${#REAL_KEY}" -ge 8 ] && E3_FILES="$E3_FILES $WORK/real-bench/report.html"
    if grep -qF "$REAL_KEY" $E3_FILES 2>/dev/null; then
      bad "E4 real key scan" "key absent from the report files" "key found (see above)"
    else
      ok "E4 real key scan: key absent from report.json/report.md (html scanned too when the key is >= 8 chars)"
    fi
    # never let the key linger in a variable that could be echoed
    REAL_KEY=""
  fi
fi

# ---------------------------------------------------------------------------
# X1. Timing plausibility with a generic per-token delay (verifier addition):
#     D=100ms ttft and inter-token delay -> TTFT ~ 100ms, decode ~ 1000/10 = 10.
# ---------------------------------------------------------------------------
start_fake '{"ttftMs":100,"interTokenMs":100}'
run_cli x1 run --base-url "$BASE" --model fake-model --requests 2 --warmup 1 --json
X1_TTFT="$(jq -r '.samples[0].ttft_ms // empty' "$OUT" 2>/dev/null)"
X1_DEC="$(jq -r '.samples[0].decode_tokens_per_sec // empty' "$OUT" 2>/dev/null)"
if [ $RC -eq 0 ] && in_range "${X1_TTFT:-nan}" 80 120 && in_range "${X1_DEC:-nan}" 8 12; then
  ok "X1 plausibility D=100: ttft=${X1_TTFT}ms (80-120), decode=${X1_DEC} tok/s (8-12 = 1000/100)"
else
  bad "X1 plausibility D=100" "ttft 80-120ms; decode 8-12 tok/s" "rc=$RC; ttft=$X1_TTFT decode=$X1_DEC"
fi
stop_fake

# ---------------------------------------------------------------------------
# Issue #6 — M4: reports (PRD S4). Extension of the verifier base script.
# ---------------------------------------------------------------------------
note ""
note "-- issue #6: reports (extension) --"

# R1. run --out --format json,md,html writes the three report files.
start_fake '{}'
run_cli r1 run --base-url "$BASE" --model fake-model --requests 3 --warmup 0 --out "$WORK/bench" --format json,md,html
R1_OK=1
[ $RC -eq 0 ] || R1_OK=0
{ [ -s "$WORK/bench/report.json" ] && [ -s "$WORK/bench/report.md" ] && [ -s "$WORK/bench/report.html" ]; } || R1_OK=0
no_stack "$OUT" && no_stack "$ERR" || R1_OK=0
if [ $R1_OK -eq 1 ]; then
  ok "R1a run --out: exit 0, report.json + report.md + report.html written, no stack trace"
else
  bad "R1a run --out" "exit 0; three report files; no stack trace" "rc=$RC; files=$(ls "$WORK/bench" 2>/dev/null | tr '\n' ' '); err=$(head -1 "$ERR" 2>/dev/null)"
fi
stop_fake

jq_pass "R1b schema_version" "schema_version == 1" ".schema_version == 1" "$WORK/bench/report.json"
jq_pass "R1c config" "config complete (base_url/model/requests/concurrency/warmup/max_tokens/timeout_seconds/prompt_source), no key-like field" \
  '(.config | has("base_url") and has("model") and has("requests") and has("concurrency") and has("warmup") and has("max_tokens") and has("timeout_seconds") and has("prompt_source")) and ((.config | keys | map(ascii_downcase) | map(select(test("api[_-]?key|secret|password|credential|authoriz|bearer|access[_-]?token")))) | length == 0)' \
  "$WORK/bench/report.json"
jq_pass "R1d environment" "tool_version/node/os present, node starts with v" \
  '(.environment | has("tool_version") and has("node") and has("os")) and (.environment.node | startswith("v"))' \
  "$WORK/bench/report.json"
jq_pass "R1e samples and summary" "3 samples; summary.requests==3, ok==3, failed==0" \
  '(.samples | length) == 3 and .summary.requests == 3 and .summary.ok == 3 and .summary.failed == 0' \
  "$WORK/bench/report.json"
{ grep -q '^# llm-bench report' "$WORK/bench/report.md" && grep -q '## Summary' "$WORK/bench/report.md" && grep -q '## Percentiles' "$WORK/bench/report.md"; } \
  && ok "R1f report.md: title, Summary and Percentiles tables" \
  || bad "R1f report.md" "title, Summary and Percentiles sections" "head1=$(head -1 "$WORK/bench/report.md" 2>/dev/null)"

# R2. --format picks a subset; without --format all three are written.
start_fake '{}'
run_cli r2 run --base-url "$BASE" --model fake-model --requests 1 --warmup 0 --out "$WORK/bench-md" --format md
R2_OK=1
[ $RC -eq 0 ] || R2_OK=0
[ "$(ls "$WORK/bench-md" 2>/dev/null | tr '\n' ' ')" = "report.md " ] || R2_OK=0
if [ $R2_OK -eq 1 ]; then
  ok "R2a --format md: only report.md written"
else
  bad "R2a --format md" "only report.md in the out dir" "rc=$RC; files=$(ls "$WORK/bench-md" 2>/dev/null | tr '\n' ' ')"
fi
run_cli r2b run --base-url "$BASE" --model fake-model --requests 1 --warmup 0 --out "$WORK/bench-all"
R2B_OK=1
[ $RC -eq 0 ] || R2B_OK=0
[ "$(ls "$WORK/bench-all" 2>/dev/null | sort | tr '\n' ' ')" = "report.html report.json report.md " ] || R2B_OK=0
if [ $R2B_OK -eq 1 ]; then
  ok "R2b default --out format: all three files written"
else
  bad "R2b default --out format" "report.html report.json report.md" "rc=$RC; files=$(ls "$WORK/bench-all" 2>/dev/null | tr '\n' ' ')"
fi
stop_fake

# R3. report re-renders from a saved report.json, including its error cases.
run_cli r3 report "$WORK/bench/report.json" --format md,html --out "$WORK/rerender"
R3_OK=1
[ $RC -eq 0 ] || R3_OK=0
{ [ -s "$WORK/rerender/report.md" ] && [ -s "$WORK/rerender/report.html" ] && [ ! -e "$WORK/rerender/report.json" ]; } || R3_OK=0
grep -q 'fake-model' "$WORK/rerender/report.md" || R3_OK=0
if [ $R3_OK -eq 1 ]; then
  ok "R3a report re-render: md+html from report.json, model carried over"
else
  bad "R3a report re-render" "md+html written, no report.json, model present" "rc=$RC; files=$(ls "$WORK/rerender" 2>/dev/null | tr '\n' ' ')"
fi
run_cli r3b report "$WORK/bench/report.json" --out "$WORK/rerender-def"
if [ $RC -eq 0 ] && [ "$(ls "$WORK/rerender-def" 2>/dev/null | sort | tr '\n' ' ')" = "report.html report.json report.md " ]; then
  ok "R3b report re-render default: all three formats"
else
  bad "R3b report re-render default" "report.html report.json report.md" "rc=$RC; files=$(ls "$WORK/rerender-def" 2>/dev/null | tr '\n' ' ')"
fi
run_cli r3c report "$WORK/nonexistent.json" --out "$WORK/rerender-err"
if [ $RC -eq 1 ] && [ -s "$ERR" ] && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ] && no_stack "$ERR"; then
  ok "R3c report on a missing file: exit 1, one-line hint, no stack trace"
else
  bad "R3c report missing file" "exit 1 + one-line hint, no stack trace" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
printf '{ not json' > "$WORK/bad.json"
run_cli r3d report "$WORK/bad.json" --out "$WORK/rerender-err"
if [ $RC -eq 1 ] && grep -qi 'JSON' "$ERR"; then
  ok "R3d report on invalid JSON: exit 1, hint mentions JSON"
else
  bad "R3d report invalid JSON" "exit 1 + JSON hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
printf '{"schema_version":2}' > "$WORK/future.json"
run_cli r3e report "$WORK/future.json" --out "$WORK/rerender-err"
if [ $RC -eq 1 ] && grep -q 'schema_version' "$ERR"; then
  ok "R3e report on schema_version 2: exit 1, hint names schema_version"
else
  bad "R3e report schema_version" "exit 1 + schema_version hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
run_cli r3f report "$WORK/bench/report.json" --format pdf --out "$WORK/rerender-err"
if [ $RC -eq 1 ] && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ]; then
  ok "R3f report with unknown --format: exit 1, one-line hint"
else
  bad "R3f report unknown format" "exit 1 + one-line hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
run_cli r3g report "$WORK/bench/report.json" --format md
if [ $RC -eq 1 ] && grep -q -- '--out' "$ERR"; then
  ok "R3g report without --out: exit 1, hint names --out"
else
  bad "R3g report missing --out" "exit 1 + --out hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi

# R4. report.html is self-contained: the footer link is the only external URL.
HTML="$WORK/bench/report.html"
FOOTER_URL="https://kitdev.ai/?utm_source=llm-bench&utm_medium=report"
BAD_URLS="$(grep -oE '(src|href)="https?://[^"]*"' "$HTML" 2>/dev/null | sed -E 's/^(src|href)="//; s/"$//' | grep -vxF "$FOOTER_URL" || true)"
R4_OK=1
head -1 "$HTML" 2>/dev/null | grep -qi '<!doctype html>' || R4_OK=0
grep -q '<style>' "$HTML" || R4_OK=0
grep -q '<svg' "$HTML" || R4_OK=0
grep -qiE '<(script|link|img)' "$HTML" && R4_OK=0
grep -q '@font-face' "$HTML" && R4_OK=0
[ -n "$BAD_URLS" ] && R4_OK=0
grep -q "$FOOTER_URL" "$HTML" || R4_OK=0
if [ $R4_OK -eq 1 ]; then
  ok "R4a report.html: single file, inline CSS+SVG, no script/link/img/@font-face, footer link the only external URL"
else
  bad "R4a report.html self-contained" "doctype+style+svg; no script/link/img/@font-face; only the footer URL external" "bad_urls=$BAD_URLS"
fi
if grep -q 'Latency' "$HTML" && grep -qi 'first token' "$HTML" && grep -q '<rect' "$HTML" && grep -q '<circle' "$HTML"; then
  ok "R4b charts: latency histogram (rects) + TTFT-per-request chart (circles)"
else
  bad "R4b charts" "latency histogram + TTFT chart with svg shapes" "html=$(head -c 120 "$HTML" 2>/dev/null)"
fi

# R5/R6. response text only with --save-responses; the sentinel never lands in files.
start_fake '{"apiKey":"SENTINEL-KEY"}'
OPENAI_API_KEY=SENTINEL-KEY "$BIN" run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --out "$WORK/bench-resp" --format json --save-responses >"$WORK/r5.out" 2>"$WORK/r5.err"
RC=$?
R5_OK=1
[ $RC -eq 0 ] || R5_OK=0
jq -e '(.samples[0].response_text | length > 0) and (.samples[0].prompt | type == "string")' "$WORK/bench-resp/report.json" >/dev/null 2>&1 || R5_OK=0
if [ $R5_OK -eq 1 ]; then
  ok "R5 --save-responses: response_text and prompt stored in samples"
else
  bad "R5 --save-responses" "response_text non-empty + prompt string in samples" "rc=$RC; stderr=$(head -1 "$WORK/r5.err" 2>/dev/null)"
fi
stop_fake
start_fake '{}'
run_cli r6 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --out "$WORK/bench-noresp" --format json
R6_OK=1
[ $RC -eq 0 ] || R6_OK=0
jq -e '(.samples[0] | has("response_text") or has("prompt")) | not' "$WORK/bench-noresp/report.json" >/dev/null 2>&1 || R6_OK=0
if [ $R6_OK -eq 1 ]; then
  ok "R6 default: no response text or prompt in samples"
else
  bad "R6 default samples" "no response_text/prompt fields" "rc=$RC"
fi
stop_fake

# ---------------------------------------------------------------------------
# Issue #7 — M5: cost (PRD S5). Extension of the verifier base script.
# ---------------------------------------------------------------------------
note ""
note "-- issue #7: cost (extension) --"

# C1. Token prices. The fake server reports 5 prompt + 4 completion tokens per
# request; 2 requests at $3/$15 per 1M -> total 0.00015 USD, per request
# 0.000075, per 1M output 18.75 (tests/cost.test.ts pins the same arithmetic).
start_fake '{}'
run_cli c1 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --price-input 3 --price-output 15 --out "$WORK/cost" --format json,md,html
C1_OK=1
[ $RC -eq 0 ] || C1_OK=0
jq -e '(.cost.cost_per_request_usd - 0.000075) | fabs < 1e-12' "$WORK/cost/report.json" >/dev/null 2>&1 || C1_OK=0
jq -e '(.cost.cost_per_1m_output_tokens_usd - 18.75) | fabs < 1e-9' "$WORK/cost/report.json" >/dev/null 2>&1 || C1_OK=0
jq -e '.cost.basis == "estimate from the prices you entered"' "$WORK/cost/report.json" >/dev/null 2>&1 || C1_OK=0
if [ $C1_OK -eq 1 ]; then
  ok 'C1 token prices: per-request $0.000075, per-1M-output $18.75, basis labelled'
else
  bad "C1 token prices" "cost figures 0.000075 / 18.75 + basis" "rc=$RC; cost=$(jq -c '.cost' "$WORK/cost/report.json" 2>/dev/null | head -c 200)"
fi
if grep -q 'estimate from the prices you entered' "$WORK/cost/report.md" && grep -q 'estimate from the prices you entered' "$WORK/cost/report.html"; then
  ok "C1b cost label present in report.md and report.html"
else
  bad "C1b cost label" "label present in both reports" "md/html missing the label"
fi
stop_fake

# C2. No price flags -> no cost section anywhere.
start_fake '{}'
run_cli c2 run --base-url "$BASE" --model fake-model --requests 1 --warmup 0 --out "$WORK/nocost" --format json,md
C2_OK=1
[ $RC -eq 0 ] || C2_OK=0
jq -e 'has("cost") | not' "$WORK/nocost/report.json" >/dev/null 2>&1 || C2_OK=0
grep -q '## Cost' "$WORK/nocost/report.md" && C2_OK=0
if [ $C2_OK -eq 1 ]; then
  ok "C2 no price flags: no cost key in report.json, no Cost section in report.md"
else
  bad "C2 no cost without flags" "no cost key/section" "rc=$RC"
fi
stop_fake

# C3. Hourly price: positive per-1M and per-request figures (formula pinned by
# tests/cost.test.ts: H / (throughput * 3600) * 1e6).
start_fake '{}'
run_cli c3 run --base-url "$BASE" --model fake-model --requests 2 --warmup 0 --price-per-hour 2 --out "$WORK/hourly" --format json
C3_OK=1
[ $RC -eq 0 ] || C3_OK=0
jq -e '(.cost.cost_per_1m_output_tokens_usd? // 0) > 0 and (.cost.cost_per_request_usd? // 0) > 0' "$WORK/hourly/report.json" >/dev/null 2>&1 || C3_OK=0
if [ $C3_OK -eq 1 ]; then
  ok "C3 hourly price: positive per-1M and per-request figures"
else
  bad "C3 hourly price" "positive cost figures" "rc=$RC; cost=$(jq -c '.cost' "$WORK/hourly/report.json" 2>/dev/null | head -c 200)"
fi
stop_fake

# ---------------------------------------------------------------------------
# Issue #11 — M1 follow-ups on the CLI surface. Extension of the base script.
# ---------------------------------------------------------------------------
note ""
note "-- issue #11: follow-ups (extension) --"

# F1. Root-level --json is honoured (it used to be silently ignored).
start_fake '{}'
run_cli f1 --json models --base-url "$BASE"
if [ $RC -eq 0 ] && [ "$(head -1 "$OUT")" = '["fake-model"]' ]; then
  ok "F1 root --json models: JSON array on stdout (root flag honoured)"
else
  bad "F1 root --json models" 'stdout ["fake-model"]' "rc=$RC; out=$(head -1 "$OUT" 2>/dev/null)"
fi
# F6. The models surface still behaves (human + subcommand --json).
run_cli f6 models --base-url "$BASE"
if [ $RC -eq 0 ] && [ "$(head -1 "$OUT")" = "fake-model" ]; then
  ok "F6a models human: one id per line"
else
  bad "F6a models human" "fake-model on stdout" "rc=$RC; out=$(head -1 "$OUT" 2>/dev/null)"
fi
run_cli f6b models --base-url "$BASE" --json
if [ $RC -eq 0 ] && [ "$(head -1 "$OUT")" = '["fake-model"]' ]; then
  ok "F6b models --json: JSON array"
else
  bad "F6b models --json" "JSON array" "rc=$RC; out=$(head -1 "$OUT" 2>/dev/null)"
fi
# F7/F8. The key never becomes a flag; --base-url is required.
run_cli f7 models --api-key secret --base-url "$BASE"
if [ $RC -eq 1 ] && grep -qi 'api-key' "$ERR"; then
  ok "F7 --api-key rejected: exit 1 (the key only comes from the environment)"
else
  bad "F7 --api-key rejected" "exit 1 + unknown-option hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
run_cli f8 models
if [ $RC -eq 1 ] && grep -q -- '--base-url' "$ERR" && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ]; then
  ok "F8 models without --base-url: exit 1, one-line hint"
else
  bad "F8 models missing --base-url" "exit 1 + one-line hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
stop_fake

# F2. models --timeout exists and is honoured (the timeout hint names a real flag).
start_fake '{"blackHole":true}'
run_cli f2 models --base-url "$BASE" --timeout 1
if [ $RC -eq 1 ] && grep -q -- '--timeout' "$ERR" && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ]; then
  ok "F2 models --timeout 1 against a black hole: exit 1, one-line hint naming --timeout"
else
  bad "F2 models --timeout" "exit 1 + --timeout hint" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
stop_fake

# F3. The 404 hint suggests checking the /v1 suffix.
start_fake '{"noModels":true}'
run_cli f3 models --base-url "$BASE"
if [ $RC -eq 1 ] && grep -q 'ends in /v1' "$ERR"; then
  ok "F3 404 hint: suggests the base URL ends in /v1"
else
  bad "F3 404 hint" "hint mentions 'ends in /v1'" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
stop_fake
start_fake '{}'
PORT="${BASE#http://127.0.0.1:}"; PORT="${PORT%%/*}"
run_cli f3b models --base-url "http://127.0.0.1:$PORT"
if [ $RC -eq 1 ] && grep -q 'ends in /v1' "$ERR"; then
  ok "F3b base URL without /v1: same hint"
else
  bad "F3b no /v1" "hint mentions 'ends in /v1'" "rc=$RC; stderr=$(head -1 "$ERR" 2>/dev/null)"
fi
stop_fake

# F4/F5. Unknown command / root-level unknown option: one line listing commands.
run_cli f4 bogus-command
if [ $RC -eq 1 ] && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ] && grep -q 'unknown command' "$ERR" && grep -q 'run' "$ERR" && grep -q 'report' "$ERR" && grep -q 'models' "$ERR"; then
  ok "F4 unknown command: exit 1, one-line message listing the commands"
else
  bad "F4 unknown command" "exit 1 + command list" "rc=$RC; stderr=$(head -2 "$ERR" | tr '\n' '|')"
fi
run_cli f5 --bogus
if [ $RC -eq 1 ] && [ "$(wc -l < "$ERR" | tr -d ' ')" -le 2 ] && grep -q 'unknown option' "$ERR"; then
  ok "F5 root-level unknown option: exit 1, one-line message"
else
  bad "F5 root unknown option" "exit 1 + one-line message" "rc=$RC; stderr=$(head -2 "$ERR" | tr '\n' '|')"
fi
stop_fake

# ---------------------------------------------------------------------------
# Secret scan over everything captured so far (the script's own outputs).
# ---------------------------------------------------------------------------
note ""
note "-- secret scan over captured outputs --"
LEAKS=0
for f in "$WORK"/*.out "$WORK"/*.err; do
  [ -f "$f" ] || continue
  if grep -qF "SENTINEL-KEY" "$f"; then
    note "LEAK: SENTINEL-KEY found in $f"
    LEAKS=1
  fi
done
# The report files written by the R/C checks are part of the surface too.
for f in "$WORK"/*/report.json "$WORK"/*/report.md "$WORK"/*/report.html; do
  [ -f "$f" ] || continue
  if grep -qF "SENTINEL-KEY" "$f"; then
    note "LEAK: SENTINEL-KEY found in $f"
    LEAKS=1
  fi
done
if [ $LEAKS -eq 0 ]; then
  ok "no SENTINEL-KEY (or fake-server secret) in any captured output or report file"
else
  bad "secret scan" "no sentinel secret in captured output" "sentinel found (see above)"
fi

note ""
note "== summary: $PASS passed, $FAIL failed, $SKIP skipped ($N checks) =="
[ $FAIL -eq 0 ] || exit 1
exit 0
