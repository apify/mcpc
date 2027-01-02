#!/bin/bash
# Test: elicitation with a stdio server
#
# All messages of a stdio server share one pipe, and a request for input does not say which
# call it belongs to. mcpc asks the command in flight when there is only one, and declines
# when it would have to guess.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "stdio/elicitation"

CONFIG=$(create_stdio_config "asks" "node" "$PROJECT_ROOT/test/e2e/server/stdio-server.mjs")
SESSION=$(session_name "ask")
_SESSIONS_CREATED+=("$SESSION")

test_case "the only call in flight is asked"
run_mcpc connect "$CONFIG:asks" "$SESSION" --elicit
assert_success
run_mcpc "$SESSION" tools-call ask message:="What is your name?"
assert_success
assert_contains "$STDERR" "│ What is your name?"
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

test_case "with several calls in flight, none is asked for another"
$MCPC "$SESSION" tools-call ask delayMs:=1500 >"$TEST_TMP/one" 2>&1 </dev/null &
ONE=$!
$MCPC "$SESSION" tools-call ask delayMs:=1500 >"$TEST_TMP/two" 2>&1 </dev/null &
TWO=$!
wait "$ONE" "$TWO"
# The first question comes while both are in flight. Once that call is answered, the other
# one may be the only one left, and can be asked.
ASKED=$(cat "$TEST_TMP/one" "$TEST_TMP/two" | grep -c "asked for input" || true)
if [[ "$ASKED" -gt 1 ]]; then
  test_fail "a request that could belong to either call was passed on"
  exit 1
fi
assert_contains "$(cat "$TEST_TMP/one")" '{"action":"decline"}'
assert_contains "$(cat "$TEST_TMP/two")" '{"action":"decline"}'
run_mcpc "$SESSION" logs -n 100
assert_contains "$STDOUT" "Declined a form elicitation"
test_pass

test_case "a restarted stdio server can still ask"
run_mcpc --json
BRIDGE_PID=$(json_get ".sessions[] | select(.name == \"$SESSION\") | .pid")
run_mcpc "$SESSION" tools-call crash '{}'
assert_failure
# The bridge exits shortly after its server. Until then it can still be reached.
if ! wait_for_process_exit "$BRIDGE_PID"; then
  test_fail "bridge process should exit after its server"
  exit 1
fi
run_mcpc "$SESSION" tools-call ask message:="Still here?"
assert_success
assert_contains "$STDERR" "│ Still here?"
test_pass

test_done
