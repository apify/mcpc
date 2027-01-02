#!/bin/bash
# Test: elicitation (connect --elicit) without a terminal, on both protocol eras
#
# A server asks for input in the middle of a call. Without a terminal mcpc declines a form
# and accepts a browser step, and says so on stderr, whatever the output mode. That breaks
# run_xmcpc's "--json success means empty stderr" on purpose, so calls that elicit use
# run_mcpc. The prompts are covered by elicitation-terminal.test.sh.
#
# Every tools-call passes arguments: without any, mcpc reads them from stdin.

source "$(dirname "$0")/../../lib/framework.sh"
# Isolated: a bare mcpc of another suite would revive the bridges this one stops and kills
test_init "sessions/elicitation" --isolated

start_test_server WITH_ELICITATION=true

PLAIN=$(session_name "plain")
ELICIT=$(session_name "elicit")
PROXIED=$(session_name "proxied")
DOWNSTREAM=$(session_name "down")
BULK=$(session_name "bulk")
_SESSIONS_CREATED+=("$PLAIN" "$ELICIT" "$PROXIED" "$DOWNSTREAM" "$BULK")

# ── Off by default ───────────────────────────────────────────

test_case "without --elicit the capability is not declared"
run_mcpc connect "$TEST_SERVER_URL" "$PLAIN" --header "X-Test: true"
assert_success
assert_not_contains "$STDOUT" "Elicitation:"
run_xmcpc --json "$PLAIN"
assert_success
assert_json "$STDOUT" '._mcpc.clientCapabilities | type == "object" and (has("elicitation") | not)'
test_pass

test_case "without --elicit a form request fails on the server"
run_mcpc "$PLAIN" tools-call elicit-demo message:=hi
assert_exit_code 2
test_pass

test_case "without --elicit a tool that needs a browser step fails with a hint"
run_mcpc "$PLAIN" tools-call elicit-url completeAfterMs:=100
assert_exit_code 2
if [[ "$E2E_SERVER_PROTOCOL" == "legacy" ]]; then
  assert_contains "$STDERR" "-32042"
fi
assert_contains "$STDERR" "mcpc $PLAIN close"
assert_contains "$STDERR" "mcpc connect $TEST_SERVER_URL $PLAIN --elicit"
# Nothing may follow the command on its line, or it cannot be copied
assert_not_contains "$STDERR" "--elicit."
run_mcpc --json "$PLAIN" tools-call elicit-url completeAfterMs:=100
assert_exit_code 2
assert_json_valid "$STDERR"
assert_json "$STDERR" '.error | contains("--elicit")'
test_pass

test_case "--elicit is refused on a running session that does not have it"
run_mcpc connect "$TEST_SERVER_URL" "$PLAIN" --header "X-Test: true" --elicit
assert_exit_code 1
assert_contains "$STDERR" "(--elicit: off → on)"
assert_contains "$STDERR" "mcpc $PLAIN close"
run_mcpc --json "$PLAIN"
assert_json "$STDOUT" '._mcpc.clientCapabilities | has("elicitation") | not'
test_pass

# ── Turned on ────────────────────────────────────────────────

test_case "connect --elicit declares form and URL elicitation"
run_mcpc --json connect "$TEST_SERVER_URL" "$ELICIT" --header "X-Test: true" --elicit
assert_success
assert_json "$STDOUT" '.[0]._mcpc.clientCapabilities.elicitation == { form: {}, url: {} }'
run_xmcpc --json "$ELICIT"
assert_success
assert_json "$STDOUT" '._mcpc.clientCapabilities.elicitation == { form: {}, url: {} }'
assert_json "$STDOUT" 'has("clientCapabilities") | not'
run_mcpc "$ELICIT"
assert_success
assert_contains "$STDOUT" "Elicitation: on"
test_pass

test_case "connecting all entries of a config file passes --elicit on"
cat > "$TEST_TMP/mcp.json" <<EOF
{ "mcpServers": { "${BULK#@}": { "url": "$TEST_SERVER_URL", "headers": { "X-Test": "bulk" } } } }
EOF
run_mcpc --json connect "$TEST_TMP/mcp.json" --elicit
assert_success
assert_json_eq "$STDOUT" '.[0]._mcpc.sessionName' "$BULK"
assert_json "$STDOUT" '.[0]._mcpc.clientCapabilities.elicitation == { form: {}, url: {} }'
test_pass

test_case "the capability reaches the server"
run_mcpc "$ELICIT" tools-call echo message:=hi
assert_success
assert_json "$(server_get_client_capabilities)" '.capabilities.elicitation == { form: {}, url: {} }'
run_mcpc "$PLAIN" tools-call echo message:=hi
assert_success
assert_json "$(server_get_client_capabilities)" '.capabilities | has("elicitation") | not'
test_pass

test_case "sessions.json keeps the flag"
run_mcpc --json
assert_success
assert_json "$STDOUT" ".sessions[] | select(.name == \"$ELICIT\") | .elicitation == true"
assert_json "$STDOUT" ".sessions[] | select(.name == \"$PLAIN\") | has(\"elicitation\") | not"
test_pass

test_case "commands that do not elicit are unaffected"
run_xmcpc --json "$ELICIT" tools-call echo message:=hi
assert_success
assert_contains "$STDOUT" "hi"
test_pass

# ── Forms are declined ───────────────────────────────────────

check_form_declined() {
  assert_success
  assert_contains "$STDERR" "asked for input"
  assert_contains "$STDERR" "declined: no terminal"
  assert_contains "$STDERR" "│ Who are you?"
  assert_contains "$STDERR" "email (string, email format, required)"
  assert_contains "$STDERR" "priority (one of: low, high"
}

test_case "a form is declined, and its fields are listed on stderr"
run_mcpc "$ELICIT" tools-call elicit-demo message:="Who are you?"
check_form_declined
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

test_case "a form is declined the same way with --json"
run_mcpc --json "$ELICIT" tools-call elicit-demo message:="Who are you?"
check_form_declined
assert_json_eq "$STDOUT" '.content[0].text' '{"action":"decline"}'
test_pass

if [[ "$E2E_SERVER_PROTOCOL" == "legacy" ]]; then
  test_case "a request on the standalone stream reaches the only call in flight"
  run_mcpc "$ELICIT" tools-call elicit-demo message:="Who are you?" standalone:=true
  check_form_declined
  assert_contains "$STDOUT" '{"action":"decline"}'
  test_pass
fi

test_case "text from the server cannot control the terminal"
run_mcpc "$ELICIT" tools-call elicit-demo message:='"\u001b[2J\u001b]0;pwned\u0007a\u202eb\rc"'
assert_success
assert_contains "$STDERR" "│ ab"
if [[ "$STDERR" == *$'\x1b'* || "$STDERR" == *$'\x07'* || "$STDERR" == *$'\r'* ]]; then
  test_fail "control characters must not reach the terminal"
  exit 1
fi
test_pass

test_case "a form with a field type MCP does not have is declined, not an error"
run_mcpc "$ELICIT" tools-call elicit-demo unsupported:=true
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
run_mcpc "$ELICIT" logs -n 200
assert_contains "$STDOUT" "address"
test_pass

test_case "parallel calls each get their own request"
$MCPC "$ELICIT" tools-call elicit-demo message:="I am first" >"$TEST_TMP/first" 2>&1 </dev/null &
$MCPC "$ELICIT" tools-call elicit-demo message:="I am second" >"$TEST_TMP/second" 2>&1 </dev/null &
wait $! || true
wait_for "grep -q action '$TEST_TMP/first'"
assert_contains "$(cat "$TEST_TMP/first")" "│ I am first"
assert_not_contains "$(cat "$TEST_TMP/first")" "I am second"
assert_contains "$(cat "$TEST_TMP/second")" "│ I am second"
assert_not_contains "$(cat "$TEST_TMP/second")" "I am first"
test_pass

# ── Browser steps are accepted ───────────────────────────────

test_case "the URL of a browser step is printed once, and the call waits for it"
# Longer than the pause after which mcpc repeats a 2026-07-28 request
run_mcpc "$ELICIT" tools-call elicit-url completeAfterMs:=3500
assert_success
assert_contains "$STDOUT" '{"action":"accept","completed":true}'
assert_contains "$STDERR" "needs a browser step"
assert_contains "$STDERR" "URL: $TEST_SERVER_URL/challenge/"
assert_eq "$(grep -c 'URL: ' <<<"$STDERR")" "1" "the URL should be shown once"
test_pass

test_case "a browser step with --json keeps stdout clean"
run_mcpc --json "$ELICIT" tools-call elicit-url completeAfterMs:=100
assert_success
assert_json_eq "$STDOUT" '.content[0].text' '{"action":"accept","completed":true}'
assert_contains "$STDERR" "URL: $TEST_SERVER_URL/challenge/"
test_pass

test_case "a browser step nobody finishes ends with --timeout"
run_mcpc --timeout 2 "$ELICIT" tools-call elicit-url completeAfterMs:=60000
assert_failure
assert_contains "$STDERR" "Times out in ~2s"
assert_contains "$STDERR" "--timeout"
test_pass

# ── Tasks ────────────────────────────────────────────────────

test_case "a task asks the command that follows it"
run_mcpc "$ELICIT" tools-call --task elicit-task delayMs:=300
assert_success
assert_contains "$STDERR" "asked for input for task"
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

test_case "a detached task asks tasks-result"
run_mcpc --json "$ELICIT" tools-call --detach elicit-task delayMs:=1500
assert_success
assert_empty "$STDERR"
TASK_ID=$(json_get '.taskId')
run_mcpc "$ELICIT" tasks-result "$TASK_ID"
assert_success
assert_contains "$STDERR" "asked for input for task $TASK_ID"
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

run_mcpc --json "$ELICIT" tools-call --detach elicit-task delayMs:=100
TASK_ID=$(json_get '.taskId')
if [[ "$E2E_SERVER_PROTOCOL" == "legacy" ]]; then
  test_case "a detached task nobody follows is declined, with a note in the log"
  wait_for "$MCPC --json $ELICIT tasks-get $TASK_ID | grep -q completed"
  run_mcpc "$ELICIT" tasks-result "$TASK_ID"
  assert_success
  assert_empty "$STDERR"
  assert_contains "$STDOUT" '{"action":"decline"}'
  run_mcpc "$ELICIT" logs -n 300
  assert_contains "$STDOUT" "Declined a form elicitation (no command to ask)"
  assert_contains "$STDOUT" "Fields: email, priority, subscribe"
  test_pass
else
  test_case "a detached task nobody follows waits for tasks-result"
  wait_for "$MCPC --json $ELICIT tasks-get $TASK_ID | grep -q input_required"
  run_mcpc "$ELICIT" tasks-get "$TASK_ID"
  assert_success
  assert_contains "$STDOUT" "Waiting for: elicitation/create"
  assert_contains "$STDOUT" "tasks-result $TASK_ID"
  run_mcpc "$ELICIT" tasks-result "$TASK_ID"
  assert_success
  assert_contains "$STDERR" "asked for input for task $TASK_ID"
  assert_contains "$STDOUT" '{"action":"decline"}'
  test_pass
fi

# ── Restarts ─────────────────────────────────────────────────

test_case "restart keeps elicitation on"
run_mcpc "$ELICIT" restart
assert_success
assert_contains "$STDOUT" "Elicitation: on"
run_mcpc "$ELICIT" tools-call elicit-demo message:="Who are you?"
check_form_declined
test_pass

test_case "a crashed bridge comes back with elicitation on"
run_mcpc --json
BRIDGE_PID=$(json_get ".sessions[] | select(.name == \"$ELICIT\") | .pid")
# SIGKILL: on SIGTERM the bridge would end the session on the server
if is_windows; then _kill_tree "$BRIDGE_PID"; else kill -9 "$BRIDGE_PID"; fi
wait_for_process_exit "$BRIDGE_PID"
run_mcpc "$ELICIT" ping
assert_success
run_mcpc "$ELICIT" tools-call elicit-demo message:="Who are you?"
check_form_declined
test_pass

test_case "connect needs --elicit again when it reconnects a session"
jq ".sessions[\"$ELICIT\"].status = \"expired\"" "$MCPC_HOME_DIR/sessions.json" >"$TEST_TMP/sessions.json"
mv "$TEST_TMP/sessions.json" "$MCPC_HOME_DIR/sessions.json"
run_mcpc connect "$TEST_SERVER_URL" "$ELICIT" --header "X-Test: true"
assert_success
assert_contains "$STDOUT" "reconnecting"
assert_not_contains "$STDOUT" "Elicitation: on"
run_mcpc "$ELICIT"
assert_success
assert_not_contains "$STDOUT" "Elicitation: on"
test_pass

# ── Calls of a downstream client (connect --proxy) ───────────

test_case "a call through the proxy is declined, not asked of somebody else"
PROXY_PORT=$($(_find_python) -c 'import socket; s=socket.socket(); s.bind(("",0)); print(s.getsockname()[1]); s.close()')
run_mcpc connect "$TEST_SERVER_URL" "$PROXIED" --header "X-Test: true" --elicit --proxy "$PROXY_PORT"
assert_success
wait_for "curl -s http://127.0.0.1:$PROXY_PORT/health | grep -q ok"
run_mcpc connect "127.0.0.1:$PROXY_PORT" "$DOWNSTREAM"
assert_success
# A command of the session itself is in flight at the same time, and must not be asked
$MCPC "$PROXIED" tools-call slow ms:=3000 >"$TEST_TMP/bystander" 2>&1 </dev/null &
BYSTANDER=$!
sleep 1
run_mcpc "$DOWNSTREAM" tools-call elicit-demo message:="Who are you?"
assert_success
assert_empty "$STDERR"
assert_contains "$STDOUT" '{"action":"decline"}'
run_mcpc "$DOWNSTREAM" tools-call elicit-url completeAfterMs:=100
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
wait "$BYSTANDER"
assert_not_contains "$(cat "$TEST_TMP/bystander")" "asked for input"
run_mcpc "$PROXIED" logs -n 300
assert_contains "$STDOUT" "Declined a form elicitation (no command to ask)"
assert_contains "$STDOUT" "URL: $TEST_SERVER_URL/challenge/"
test_pass

test_done
