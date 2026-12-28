#!/bin/bash
# Test: `request` sends any JSON-RPC request and prints the server's raw result, and
# refuses the methods that need a dedicated command. Runs on both protocol eras.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "basic/request"

start_test_server

SESSION=$(session_name "request")

test_case "create session"
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" --header "X-Test: true"
assert_success
_SESSIONS_CREATED+=("$SESSION")
test_pass

test_case "prints the raw result and points at the dedicated command"
run_mcpc "$SESSION" request tools/list
assert_success
assert_contains "$STDOUT" '"inputSchema"'
assert_contains "$STDOUT" "mcpc $SESSION tools-list"
test_pass

test_case "--json prints the result only"
run_mcpc --json "$SESSION" request tools/list
assert_success
assert_json_valid "$STDOUT"
assert_json "$STDOUT" '.tools[0].name'
if [[ "$E2E_SERVER_PROTOCOL" == "modern" ]]; then
  # Stripped by the SDK for every other command, so this proves the result is verbatim
  assert_json_eq "$STDOUT" '.resultType' 'complete'
fi
test_pass

test_case "params as key:=value pairs"
run_mcpc --json "$SESSION" request resources/read "uri:=test://static/hello"
assert_success
assert_json_eq "$STDOUT" '.contents[0].uri' 'test://static/hello'
test_pass

test_case "params as inline JSON"
run_mcpc --json "$SESSION" request resources/read '{"uri":"test://static/hello"}'
assert_success
assert_json_eq "$STDOUT" '.contents[0].uri' 'test://static/hello'
test_pass

test_case "params from stdin"
STDOUT=$(echo '{"uri":"test://static/hello"}' | $MCPC --json "$SESSION" request resources/read)
assert_json_eq "$STDOUT" '.contents[0].uri' 'test://static/hello'
test_pass

test_case "a JSON-RPC error keeps the server's code and exits with 2"
run_mcpc --json "$SESSION" request acme/unknown
assert_exit_code 2
assert_json_eq "$STDERR" '.code' '2'
assert_json_eq "$STDERR" '.rpcError.code' '-32601'
assert_json "$STDERR" '.rpcError.message'
test_pass

test_case "tools/call is refused in favor of tools-call"
run_mcpc "$SESSION" request tools/call name:=echo
assert_exit_code 1
assert_contains "$STDERR" "mcpc $SESSION tools-call"
test_pass

test_case "notifications are refused"
run_mcpc "$SESSION" request notifications/cancelled requestId:=1
assert_exit_code 1
test_pass

test_case "the session still works afterwards"
run_mcpc "$SESSION" tools-list
assert_success
test_pass

test_case "close session"
run_mcpc "$SESSION" close
assert_success
_SESSIONS_CREATED=("${_SESSIONS_CREATED[@]/$SESSION}")
test_pass

test_done
