#!/bin/bash
# Test: a server that answers the very first request with 403 insufficient_scope.
#
# `connect` must fail with the same step-up hint as a later command. The server's
# error_description mentions the access token, which must not turn the challenge into
# a rejected token.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "basic/insufficient-scope-connect" --isolated

start_test_server SCOPE_GATE_TOOL='*' SCOPE_GATE_SCOPE=files:write

SESSION=$(session_name "gated")

test_case "connect fails with exit code 4 and the step-up hint"
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" -H "Authorization: Bearer static-token"
assert_failure
assert_exit_code 4
assert_contains "$STDERR" "Insufficient scope"
assert_contains "$STDERR" "--scope files:write"
assert_not_contains "$STDERR" "Authentication required"
test_pass

test_case "the session is not marked unauthorized"
run_mcpc --json
assert_success
STATUS=$(echo "$STDOUT" | jq -r ".sessions[] | select(.name == \"$SESSION\") | .status")
assert_not_empty "$STATUS" "session must be listed"
if [[ "$STATUS" == "unauthorized" ]]; then
  test_fail "session must not be marked unauthorized"
fi
test_pass

test_case "connect --json prints a JSON error with code 4"
run_mcpc "$SESSION" close || true
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" -H "Authorization: Bearer static-token" --json
assert_failure
assert_exit_code 4
assert_json "$STDERR" ".code == 4"
test_pass

run_mcpc "$SESSION" close || true

test_done
