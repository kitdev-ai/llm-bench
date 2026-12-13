#!/usr/bin/env bash
# Acceptance checks for llm-bench (issues #6, #7, #11; PRD S1-S7).
# Black-box: runs the installed `llm-bench` binary against the repo's fake
# OpenAI-compatible server (tests/fake-openai-server.ts, started standalone via
# a tiny driver) and, when OPENAI_API_KEY is set, against a real local endpoint.
# Adapted from the M1 verifier's script (PR #10 verification report).
#
# Usage:
#   LLM_BENCH=/path/to/installed/llm-bench REPO_ROOT=/path/to/repo ./scripts/acceptance.sh
#   OPENAI_API_KEY=<real key>  additionally exercises the real endpoint at LOCAL_BASE_URL
#                              (default http://127.0.0.1:8000/v1)
# Requires: node >= 22.18 (type stripping), jq, curl, timeout, a built repo.
# Exit: 0 if no check failed, 1 otherwise.
set -u

LLM_BENCH="${LLM_BENCH:-llm-bench}"
REPO_ROOT="${REPO_ROOT:-$(pwd)}"
LOCAL_BASE_URL="${LOCAL_BASE_URL:-http://127.0.0.1:8000/v1}"
FAKE_KEY="verifier-test-key" # sentinel key for the fake server; also the leak-scan target
FOOTER_URL="https://kitdev.ai/?utm_source=llm-bench&utm_medium=report"
WORK="$(mktemp -d)"
NODE="${NODE:-node}"
SRV_PID=""

cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

echo "llm-bench: $("$LLM_BENCH" --version 2>/dev/null || echo '?')  node: $("$NODE" --version)  repo: $REPO_ROOT"

# --- standalone fake-server driver ---------------------------------------------------------
cat > "$WORK/fake-driver.mts" <<EOF
import { startFakeOpenAiServer } from "$REPO_ROOT/tests/fake-openai-server.ts";
const mode = process.argv[2] ?? "ok";
const modes: Record<string, Parameters<typeof startFakeOpenAiServer>[0]> = {
  ok: {},
  auth: { apiKey: "$FAKE_KEY" },
  auth401: { apiKey: "$FAKE_KEY", alwaysUnauthorized: true },
  "auth401-echo": { apiKey: "$FAKE_KEY", alwaysUnauthorized: true, echoAuthorization: true },
  "auth-echo": { apiKey: "$FAKE_KEY", echoAuthorization: true },
  "404": { noModels: true },
  "500": { failStatus: 500 },
  blackhole: { blackHole: true },
};
const server = await startFakeOpenAiServer(modes[mode]);
console.log(server.baseUrl);
process.stdin.resume();
EOF

SERVER_URL=""
start_server() { # start_server <mode> -> sets SERVER_URL
  local mode="$1" url="" try
  if [ -n "$SRV_PID" ]; then kill "$SRV_PID" 2>/dev/null; wait "$SRV_PID" 2>/dev/null; fi
  for try in "" "--experimental-strip-types"; do
    "$NODE" $try "$WORK/fake-driver.mts" "$mode" >"$WORK/srv.out" 2>"$WORK/srv.err" &
    SRV_PID=$!
    for _ in $(seq 1 50); do
      url="$(head -n1 "$WORK/srv.out" 2>/dev/null)"
      case "$url" in http://127.0.0.1:*) break ;; esac
      sleep 0.1
    done
    case "$url" in http://127.0.0.1:*) break ;; esac
  done
  case "$url" in
    http://127.0.0.1:*) SERVER_URL="$url" ;;
    *) echo "FATAL: fake server mode '$mode' did not start:"; cat "$WORK/srv.err"; exit 2 ;;
  esac
}

# --- capture + assertion helpers -----------------------------------------------------------
PASS=0; FAIL=0; SKIP=0
declare -a RESULTS=()

record() { # record <id> <verdict> <actual-oneline>
  RESULTS+=("$1|$2|$3")
  printf '%-22s %-5s %s\n' "$1" "$2" "$3"
  case "$2" in PASS) PASS=$((PASS+1));; FAIL) FAIL=$((FAIL+1));; SKIP) SKIP=$((SKIP+1));; esac
}

keyscan() { # keyscan <id> — grep captured stdout+stderr (and report files, if any) for the sentinel key
  local id="$1" hit="not found"
  grep -qF "$FAKE_KEY" "$WORK/$id.out" "$WORK/$id.err" 2>/dev/null && hit="found"
  # A real key is only worth scanning for when it is long enough that its bytes
  # cannot collide with ordinary words in the output (the factory endpoint uses
  # a very short dummy key; whole-output scans would false-positive on it).
  if [ -n "${OPENAI_API_KEY:-}" ] && [ "${#OPENAI_API_KEY}" -ge 8 ] && grep -qF "$OPENAI_API_KEY" "$WORK/$id.out" "$WORK/$id.err" 2>/dev/null; then
    hit="found(real-key)"
  fi
  RESULTS+=("keyscan|$id|$hit")
  echo "    keyscan($id): $hit"
  [ "$hit" = "not found" ] || record "KEYLEAK-$id" FAIL "sentinel/real key present in output"
}

filescan() { # filescan <id> <glob-under-WORK> — the sentinel must not appear in written report files
  local id="$1" pattern="$2" hit="not found"
  if grep -qF "$FAKE_KEY" $pattern 2>/dev/null; then hit="found"; fi
  echo "    filescan($id): $hit"
  [ "$hit" = "not found" ] || record "KEYLEAK-FILES-$id" FAIL "sentinel key present in report files"
}

capture() { # capture <id> <full command...> — run it, store rc/out/err
  local id="$1"; shift
  timeout 120 "$@" >"$WORK/$id.out" 2>"$WORK/$id.err"
  RC=$?
}

lines_total() { cat "$WORK/$1.out" "$WORK/$1.err" 2>/dev/null | grep -c '[^[:space:]]'; }

expect_ok() { # expect_ok <id> <stdout-regex> <full command...> — exit 0, stdout matches, stderr empty
  local id="$1" re="$2"; shift 2
  capture "$id" "$@"
  if [ "$RC" -eq 0 ] && grep -Eq "$re" "$WORK/$id.out" && [ ! -s "$WORK/$id.err" ]; then
    record "$id" PASS "exit=0 out=$(head -c 100 "$WORK/$id.out" | tr '\n' ' ')"
  else
    record "$id" FAIL "exit=$RC out=$(head -c 100 "$WORK/$id.out" | tr '\n' ' ') err=$(head -c 100 "$WORK/$id.err" | tr '\n' ' ')"
  fi
  keyscan "$id" || true
}

expect_err1() { # expect_err1 <id> <hint-regex> <full command...> — exit 1, exactly one non-empty output line, hint matches
  local id="$1" re="$2"; shift 2
  capture "$id" "$@"
  local n combined
  n="$(lines_total "$id")"
  combined="$(cat "$WORK/$id.out" "$WORK/$id.err" 2>/dev/null | tr '\n' ' ' | head -c 160)"
  if [ "$RC" -eq 1 ] && [ "$n" -eq 1 ] && grep -Eq "$re" "$WORK/$id.out" "$WORK/$id.err"; then
    record "$id" PASS "exit=1 one-line: $combined"
  else
    record "$id" FAIL "exit=$RC lines=$n: $combined"
  fi
  keyscan "$id" || true
}

jq_check() { # jq_check <id> <jq-expr> <file> — jq -e must succeed
  local id="$1" expr="$2" file="$3"
  if jq -e "$expr" "$file" >/dev/null 2>&1; then
    record "$id" PASS "jq: $expr"
  else
    record "$id" FAIL "jq failed: $expr ($(head -c 80 "$file" 2>/dev/null | tr '\n' ' '))"
  fi
}

# === A. fake server: models command, auth, HTTP errors (M1, issue #3) ========================
start_server ok
expect_ok A1-humans '^fake-model$' env "$LLM_BENCH" models --base-url "$SERVER_URL"
expect_ok A2-json '^\["fake-model"\]$' env "$LLM_BENCH" models --base-url "$SERVER_URL" --json

start_server auth
expect_ok A3-key-env '^fake-model$' env OPENAI_API_KEY="$FAKE_KEY" "$LLM_BENCH" models --base-url "$SERVER_URL"
expect_ok A4-api-key-env '^fake-model$' env MY_KEY="$FAKE_KEY" "$LLM_BENCH" models --base-url "$SERVER_URL" --api-key-env MY_KEY
expect_err1 A5-401-wrong-key '(key|auth|401|unauthorized)' env OPENAI_API_KEY=wrong-key "$LLM_BENCH" models --base-url "$SERVER_URL"

start_server ok
capture A6-no-key env -u OPENAI_API_KEY "$LLM_BENCH" models --base-url "$SERVER_URL"
if [ "$RC" -eq 0 ] && [ "$(head -n1 "$WORK/A6-no-key.out")" = "fake-model" ]; then
  record A6-no-key PASS "exit=0 without any key"; keyscan A6-no-key || true
else
  record A6-no-key FAIL "exit=$RC out=$(head -c 100 "$WORK/A6-no-key.out")"; keyscan A6-no-key || true
fi

start_server auth401
expect_err1 A7-401-any-key '(key|auth|401|unauthorized)' env OPENAI_API_KEY="$FAKE_KEY" "$LLM_BENCH" models --base-url "$SERVER_URL"

start_server auth401-echo
expect_err1 A8-401-echo-auth '(key|auth|401|unauthorized)' env OPENAI_API_KEY="$FAKE_KEY" "$LLM_BENCH" models --base-url "$SERVER_URL"

start_server 404
expect_err1 A9-404-no-models '(404|models|/v1)' "$LLM_BENCH" models --base-url "$SERVER_URL"

start_server 500
expect_err1 A10-500 '(500|server|internal|failure)' "$LLM_BENCH" models --base-url "$SERVER_URL"

expect_err1 A11-unreachable '(reach|connect|refused|unreachable|base-url)' "$LLM_BENCH" models --base-url http://127.0.0.1:9/v1
expect_err1 A12-dns '(reach|connect|resolve|dns|unreachable|base-url)' "$LLM_BENCH" models --base-url http://nonexistent.invalid/v1

start_server ok
PORT="${SERVER_URL#http://127.0.0.1:}"; PORT="${PORT%%/*}"
expect_err1 A13-no-v1 '(/v1|404)' "$LLM_BENCH" models --base-url "http://127.0.0.1:$PORT"

start_server blackhole
t0=$SECONDS
expect_err1 A14-timeout '(timeout|timed out|abort|deadline)' "$LLM_BENCH" models --base-url "$SERVER_URL"
echo "    (A14 wall time: $((SECONDS - t0))s — default models timeout is 10 s)"

start_server ok
expect_err1 A15-missing-env '(not set|missing|env|variable)' env -u OPENAI_API_KEY "$LLM_BENCH" models --base-url "$SERVER_URL" --api-key-env NO_SUCH_VAR_XYZ
expect_err1 A16-no-apikey-flag '(api-key|unknown option|error)' env "$LLM_BENCH" models --api-key secret --base-url "$SERVER_URL"
expect_err1 A17-bad-flag '(unknown option|error)' env "$LLM_BENCH" models --base-url "$SERVER_URL" --bogus
expect_err1 A18-missing-base-url '(base-url|required|error)' env "$LLM_BENCH" models
expect_err1 A19-bad-url '(base-url|url|invalid|error|reach|connect)' env "$LLM_BENCH" models --base-url not-a-url

capture A20-version env "$LLM_BENCH" --version
if [ "$RC" -eq 0 ] && [ -s "$WORK/A20-version.out" ]; then record A20-version PASS "exit=0: $(head -n1 "$WORK/A20-version.out")"; else record A20-version FAIL "exit=$RC"; fi
capture A21-help env "$LLM_BENCH" --help
if [ "$RC" -eq 0 ] && [ -s "$WORK/A21-help.out" ]; then record A21-help PASS "exit=0, $(wc -l <"$WORK/A21-help.out") lines"; else record A21-help FAIL "exit=$RC"; fi

# === F. M1 follow-ups (issue #11) ============================================================
start_server ok
expect_ok F1-root-json '^\["fake-model"\]$' env "$LLM_BENCH" --json models --base-url "$SERVER_URL"
expect_err1 F4-unknown-command '(unknown command).*(run|report|models)' env "$LLM_BENCH" bogus-command
expect_err1 F5-unknown-option '(unknown option|error)' env "$LLM_BENCH" --bogus

start_server 404
expect_err1 F3-404-hint 'ends in /v1' "$LLM_BENCH" models --base-url "$SERVER_URL"

start_server blackhole
t0=$SECONDS
expect_err1 F2-models-timeout-flag '(--timeout|timeout)' env "$LLM_BENCH" models --base-url "$SERVER_URL" --timeout 1
echo "    (F2 wall time: $((SECONDS - t0))s)"

# === R. reports (issue #6, PRD S4) ===========================================================
start_server ok
capture R1-run-out env "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 3 --warmup 0 --out "$WORK/bench" --format json,md,html
if [ "$RC" -eq 0 ] && [ -s "$WORK/bench/report.json" ] && [ -s "$WORK/bench/report.md" ] && [ -s "$WORK/bench/report.html" ]; then
  record R1-run-out PASS "exit=0, three report files"
  jq_check R1-schema '.schema_version == 1' "$WORK/bench/report.json"
  jq_check R1-config '.config | (.base_url? and .model? and .requests? and .concurrency? and .warmup? and .max_tokens? and .timeout_seconds? and .prompt_source?) and (has("api_key")|not)' "$WORK/bench/report.json"
  jq_check R1-config-model '.config.model == "fake-model"' "$WORK/bench/report.json"
  jq_check R1-environment '(.environment.tool_version? and .environment.node? and .environment.os?) and (.environment.node | startswith("v"))' "$WORK/bench/report.json"
  jq_check R1-samples '(.samples | length) == 3' "$WORK/bench/report.json"
  jq_check R1-summary '.summary | (.requests == 3 and .ok == 3 and .failed == 0)' "$WORK/bench/report.json"
  grep -q '^# llm-bench report' "$WORK/bench/report.md" && grep -q '## Summary' "$WORK/bench/report.md" && record R1-md PASS "report.md has title and Summary table" || record R1-md FAIL "report.md missing title/Summary"
  keyscan R1-run-out || true
else
  record R1-run-out FAIL "exit=$RC err=$(head -c 120 "$WORK/R1-run-out.err")"
fi

capture R2-format-md env "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 1 --warmup 0 --out "$WORK/bench-md" --format md
if [ "$RC" -eq 0 ] && [ "$(ls "$WORK/bench-md" | tr '\n' ' ')" = "report.md " ]; then
  record R2-format-md PASS "exit=0, only report.md written"
else
  record R2-format-md FAIL "exit=$RC files=$(ls "$WORK/bench-md" 2>/dev/null | tr '\n' ' ')"
fi

capture R3-rerender env "$LLM_BENCH" report "$WORK/bench/report.json" --format md,html --out "$WORK/re"
if [ "$RC" -eq 0 ] && [ -s "$WORK/re/report.md" ] && [ -s "$WORK/re/report.html" ] && [ ! -e "$WORK/re/report.json" ]; then
  record R3-rerender PASS "exit=0, md+html re-rendered"
else
  record R3-rerender FAIL "exit=$RC files=$(ls "$WORK/re" 2>/dev/null | tr '\n' ' ')"
fi

html="$WORK/bench/report.html"
bad_urls="$(grep -oE '(src|href)="https?://[^"]*"' "$html" 2>/dev/null | sed -E 's/^(src|href)="//; s/"$//' | grep -vxF "$FOOTER_URL" || true)"
if head -1 "$html" 2>/dev/null | grep -qi '<!doctype html>' && grep -q '<style>' "$html" && grep -q '<svg' "$html" \
  && ! grep -qiE '<(script|link|img)\b' "$html" && ! grep -q '@font-face' "$html" && [ -z "$bad_urls" ]; then
  record R4-html-selfcontained PASS "single file: doctype+style+svg, no script/link/img, no @font-face, only the footer URL"
else
  record R4-html-selfcontained FAIL "bad_urls='$bad_urls'"
fi
grep -q "$FOOTER_URL" "$html" && record R4-footer PASS "footer link present" || record R4-footer FAIL "footer link missing"

start_server auth
capture R5-save-responses env OPENAI_API_KEY="$FAKE_KEY" "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 2 --warmup 0 --out "$WORK/bench-resp" --format json --save-responses
if [ "$RC" -eq 0 ] && jq -e '(.samples[0].response_text | length > 0) and (.samples[0].prompt | type == "string")' "$WORK/bench-resp/report.json" >/dev/null 2>&1; then
  record R5-save-responses PASS "response text stored with --save-responses"
else
  record R5-save-responses FAIL "exit=$RC"
fi
filescan R5-save-responses "$WORK/bench-resp/report.json" || true

capture R6-no-responses env OPENAI_API_KEY="$FAKE_KEY" "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 2 --warmup 0 --out "$WORK/bench-noresp" --format json
if [ "$RC" -eq 0 ] && ! jq -e '.samples[0] | has("response_text") or has("prompt")' "$WORK/bench-noresp/report.json" >/dev/null 2>&1; then
  record R6-no-responses PASS "no response text without --save-responses"
else
  record R6-no-responses FAIL "exit=$RC"
fi
filescan R6-no-responses "$WORK/bench-noresp/report.json" || true
grep -qF "$FAKE_KEY" "$WORK/bench/report.md" "$WORK/bench/report.html" 2>/dev/null && record KEYLEAK-MDHTML FAIL "sentinel in md/html" || true

# === C. cost (issue #7, PRD S5) ===============================================================
start_server ok
# The fake server reports prompt_tokens 5 and completion_tokens 4 per request;
# 2 measured requests give 10 input + 8 output tokens. At $3/$15 per 1M:
# total = 0.00015 USD; per request 0.000075; per 1M output tokens 18.75.
capture C1-cost env "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 2 --warmup 0 --price-input 3 --price-output 15 --out "$WORK/cost" --format json,md,html
if [ "$RC" -eq 0 ]; then
  jq_check C1-per-request '(.cost.cost_per_request_usd - 0.000075) | fabs < 1e-12' "$WORK/cost/report.json"
  jq_check C1-per-1m '(.cost.cost_per_1m_output_tokens_usd - 18.75) | fabs < 1e-9' "$WORK/cost/report.json"
  jq_check C1-basis '.cost.basis == "estimate from the prices you entered"' "$WORK/cost/report.json"
  grep -q 'estimate from the prices you entered' "$WORK/cost/report.md" && record C1-label-md PASS "md carries the estimate label" || record C1-label-md FAIL "md missing label"
  grep -q 'estimate from the prices you entered' "$WORK/cost/report.html" && record C1-label-html PASS "html carries the estimate label" || record C1-label-html FAIL "html missing label"
else
  record C1-cost FAIL "exit=$RC err=$(head -c 120 "$WORK/C1-cost.err")"
fi

capture C2-no-cost env "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 1 --warmup 0 --out "$WORK/nocost" --format json,md
if [ "$RC" -eq 0 ] && jq -e 'has("cost") | not' "$WORK/nocost/report.json" >/dev/null 2>&1 && ! grep -q '## Cost' "$WORK/nocost/report.md"; then
  record C2-no-cost PASS "no cost section without price flags"
else
  record C2-no-cost FAIL "exit=$RC"
fi

capture C3-hourly env "$LLM_BENCH" run --base-url "$SERVER_URL" --model fake-model --requests 2 --warmup 0 --price-per-hour 2 --out "$WORK/hourly" --format json
if [ "$RC" -eq 0 ] && jq -e '(.cost.cost_per_1m_output_tokens_usd? // 0) > 0' "$WORK/hourly/report.json" >/dev/null 2>&1; then
  record C3-hourly PASS "hourly price yields a positive per-1M figure"
else
  record C3-hourly FAIL "exit=$RC"
fi

# === R. real local endpoint (only when OPENAI_API_KEY is provided) ============================
if [ -n "${OPENAI_API_KEY:-}" ]; then
  if curl -s -o /dev/null --max-time 5 "$LOCAL_BASE_URL/models"; then
    expect_ok E1-real-humans '.+' env OPENAI_API_KEY="$OPENAI_API_KEY" "$LLM_BENCH" models --base-url "$LOCAL_BASE_URL"
    capture E2-real-json env OPENAI_API_KEY="$OPENAI_API_KEY" "$LLM_BENCH" models --base-url "$LOCAL_BASE_URL" --json
    if [ "$RC" -eq 0 ] && jq -e 'type=="array" and length>=1 and all(.[]; type=="string")' <"$WORK/E2-real-json.out" >/dev/null 2>&1; then
      record E2-real-json PASS "exit=0, valid JSON array: $(head -c 80 "$WORK/E2-real-json.out")"
    else
      record E2-real-json FAIL "exit=$RC: $(head -c 120 "$WORK/E2-real-json.out")"
    fi
    keyscan E2-real-json || true
    capture E3-real-run env OPENAI_API_KEY="$OPENAI_API_KEY" "$LLM_BENCH" run --base-url "$LOCAL_BASE_URL" --requests 2 --warmup 0 --price-input 3 --price-output 15 --out "$WORK/real-bench" --format json,md,html
    if [ "$RC" -eq 0 ] && [ -s "$WORK/real-bench/report.json" ] && [ -s "$WORK/real-bench/report.md" ] && [ -s "$WORK/real-bench/report.html" ] \
      && jq -e 'has("cost") and (.samples | length) == 2' "$WORK/real-bench/report.json" >/dev/null 2>&1; then
      record E3-real-run PASS "exit=0, reports written with a cost section"
    else
      record E3-real-run FAIL "exit=$RC err=$(head -c 120 "$WORK/E3-real-run.err")"
    fi
    keyscan E3-real-run || true
    # Same short-key guard as keyscan: the HTML report carries inline CSS whose
    # keywords can collide with a very short key, so it only
    # joins the scan for keys of 8+ characters; R4 covers the HTML structurally.
    real_files=("$WORK/real-bench/report.json" "$WORK/real-bench/report.md")
    [ "${#OPENAI_API_KEY}" -ge 8 ] && real_files+=("$WORK/real-bench/report.html")
    if grep -qF "$OPENAI_API_KEY" "${real_files[@]}" 2>/dev/null; then
      record E4-real-nokey FAIL "key found in report files"
    else
      record E4-real-nokey PASS "key absent from report files scanned"
    fi
  else
    record E1-real-humans SKIP "endpoint $LOCAL_BASE_URL not reachable"
    record E2-real-json SKIP "endpoint not reachable"
    record E3-real-run SKIP "endpoint not reachable"
    record E4-real-nokey SKIP "endpoint not reachable"
  fi
else
  record E1-real-humans SKIP "OPENAI_API_KEY not set"
  record E2-real-json SKIP "OPENAI_API_KEY not set"
  record E3-real-run SKIP "OPENAI_API_KEY not set"
  record E4-real-nokey SKIP "OPENAI_API_KEY not set"
fi

# === summary ==================================================================================
echo
echo "== results =="
printf '%s\n' "${RESULTS[@]}"
echo
echo "PASS=$PASS FAIL=$FAIL SKIP=$SKIP"
[ "$FAIL" -eq 0 ]