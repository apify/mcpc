#!/bin/bash
# Test: A stdio session recovers after its server process exits
# The command that was running when the server died fails and is not repeated. The next
# command starts a new bridge and, with it, a new server process.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "stdio/server-crash"

CONFIG=$(create_stdio_config "crashy" "node" "$PROJECT_ROOT/test/e2e/server/stdio-server.mjs")
SESSION=$(session_name "crash")

bridge_pid() {
  run_mcpc --json
  json_get ".sessions[] | select(.name == \"$SESSION\") | .pid"
}

# Crash the server and wait until its bridge has exited, so that the next command cannot
# still reach the old one.
crash_server() {
  local pid
  pid=$(bridge_pid)
  assert_not_empty "$pid" "session should have a bridge PID"
  run_mcpc "$SESSION" tools-call crash
  assert_failure
  assert_contains "$STDERR" "Connection closed"
  if ! wait_for_process_exit "$pid"; then
    test_fail "bridge process should exit after its server"
    exit 1
  fi
}

test_case "connect to a stdio server"
run_mcpc connect "$CONFIG:crashy" "$SESSION"
assert_success
_SESSIONS_CREATED+=("$SESSION")
run_mcpc "$SESSION" tools-call env name:=PATH
assert_success
test_pass

test_case "tools-call works again after the server exited"
crash_server
run_mcpc "$SESSION" tools-call env name:=PATH
assert_success
test_pass

test_case "tools-list works again after the server exited a second time"
crash_server
run_mcpc "$SESSION" tools-list
assert_success
assert_contains "$STDOUT" "crash"
test_pass

test_case "close session"
run_mcpc "$SESSION" close
assert_success
_SESSIONS_CREATED=("${_SESSIONS_CREATED[@]/$SESSION}")
test_pass

test_done
