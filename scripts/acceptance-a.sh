#!/usr/bin/env bash
# Stream A acceptance (BUILD_PLAN 5, Stream A):
#  1. `autopilot do "open example.com and return the page title"` prints JSON with data.title
#  2. an approval-gated task blocks until approved over the API
#  3. runs/<ts>.jsonl exists
#  4. no secret appears in it
# Run from the repo root, outside the sandbox (the operator needs the keychain sign-in).
set -euo pipefail
cd "$(dirname "$0")/.."
export AUTOPILOT_HOME="${AUTOPILOT_HOME:-$PWD/workspace}"
export AUTOPILOT_NO_OPEN=1
AP="node bin/autopilot.mjs"
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; exit 1; }
need() { command -v "$1" >/dev/null || fail "missing $1"; }
need node
jqget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);const v=process.argv[1].split(".").reduce((a,k)=>a?.[k],o);console.log(v===undefined?"":typeof v==="object"?JSON.stringify(v):v)})' "$1"; }

echo "== 1. autopilot do (title of example.com)"
out=$($AP do "open example.com and return the page title in data.title" --site example.com --wait 120)
echo "$out"
id=$(echo "$out" | jqget task_id)
state=$(echo "$out" | jqget state)
while [ "$state" = "running" ] || [ "$state" = "queued" ]; do
  out=$($AP wait "$id" --wait 45); state=$(echo "$out" | jqget state)
done
if [ "$state" = "needs_user" ]; then
  echo "   (needs_user: $(echo "$out" | jqget question.text)) -> approving"
  $AP answer "$id" approve >/dev/null
  out=$($AP wait "$id" --wait 120); state=$(echo "$out" | jqget state)
fi
title=$(echo "$out" | jqget data.title)
[ "$state" = "done" ] && echo "$title" | grep -qi "example domain" && pass "data.title = $title" || fail "state=$state out=$out"

echo "== 2. approval-gated task blocks until approved over the API"
SJ="$AUTOPILOT_HOME/server.json"
URL=$(jqget url < "$SJ"); TOKEN=$(jqget token < "$SJ")
id=$(curl -s -X POST "$URL/api/tasks" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"goal":"Call request_approval with action \"Send test message\", risk \"low\", details \"acceptance test\", draft \"hello\". If approved, finish_task with data {\"approved\":true}; if denied, finish_task with data {\"approved\":false}. Do not use the browser.","source":"user"}' | jqget id)
v=$(curl -s "$URL/api/tasks/$id?wait=90" -H "Authorization: Bearer $TOKEN")
for _ in 1 2 3; do [ "$(echo "$v" | jqget state)" = "needs_user" ] && break; v=$(curl -s "$URL/api/tasks/$id?wait=60" -H "Authorization: Bearer $TOKEN"); done
[ "$(echo "$v" | jqget state)" = "needs_user" ] && pass "blocked: $(echo "$v" | jqget question.text | cut -c1-80)" || fail "not blocked: $v"
sleep 3
[ "$(curl -s "$URL/api/tasks/$id?wait=1" -H "Authorization: Bearer $TOKEN" | jqget state)" = "needs_user" ] && pass "still blocked after 3 s" || fail "unblocked by itself"
curl -s -X POST "$URL/api/tasks/$id/answer" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"text":"approve"}' >/dev/null
v=$($AP wait "$id" --wait 120)
[ "$(echo "$v" | jqget state)" = "done" ] && [ "$(echo "$v" | jqget data.approved)" = "true" ] && pass "approved over API -> done" || fail "$v"

echo "== 3. runs/*.jsonl exists"
ls "$AUTOPILOT_HOME"/runs/*.jsonl >/dev/null 2>&1 && pass "$(ls "$AUTOPILOT_HOME"/runs/*.jsonl | wc -l | tr -d ' ') run file(s)" || fail "no run files"

echo "== 4. no secret in recordings"
if grep -E -l "sk_(test|live)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{10,}|re_[A-Za-z0-9]{20,}" "$AUTOPILOT_HOME"/runs/*.jsonl "$AUTOPILOT_HOME"/*.log 2>/dev/null; then fail "secret-shaped string found"; else pass "no secret-shaped strings"; fi
echo "ALL PASS"
