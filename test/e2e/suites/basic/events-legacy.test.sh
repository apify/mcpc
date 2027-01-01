#!/bin/bash
# Test: events commands on a 2025-era connection, where the extension does not exist.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "basic/events-legacy"
require_server_protocol legacy

start_test_server

SESSION=$(create_session "$TEST_SERVER_URL" "events-legacy")

test_case "session overview does not offer the events commands"
run_mcpc "$SESSION"
assert_success
assert_not_contains "$STDOUT" "events-list"
test_pass

test_case "the events commands explain that they need 2026-07-28"
run_xmcpc "$SESSION" events-list
assert_failure
assert_contains "$STDERR" "2026-07-28"
run_mcpc "$SESSION" events-poll build.finished --wait
assert_failure
assert_contains "$STDERR" "2026-07-28"
run_mcpc "$SESSION" events-stream build.finished
assert_failure
assert_contains "$STDERR" "2026-07-28"
test_pass

test_done
