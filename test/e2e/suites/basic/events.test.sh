#!/bin/bash
# Test: Events extension (io.modelcontextprotocol/events)
# Covers all events-* commands. The test server has one event type for each way of
# delivering events (see test/e2e/server/events.ts), and polling and streaming must work the
# same on all of them. It also plays the webhook that events-subscribe registers.
#
# The extension is specified against MCP 2026-07-28 and later, so this suite runs against
# the modern test server only; events-legacy.test.sh covers the refusal on a 2025-era
# connection.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "basic/events"
require_server_protocol modern

start_test_server WITH_EVENTS=true

SESSION=$(session_name "events")

# Usage: emit_event <type> <data JSON> [age in ms]
emit_event() {
  curl -sf -X POST -G "$TEST_SERVER_URL/control/emit-event" --data-urlencode "type=$1" \
    --data-urlencode "data=$2" --data-urlencode "ageMillis=${3:-0}" >/dev/null
}

# Start events-stream in the background, writing to $TEST_TMP/stream.{out,err}, and wait
# until it is listening. Sets STREAM_PID.
start_stream() {
  : >"$TEST_TMP/stream.err"
  $MCPC "$SESSION" events-stream "$@" >"$TEST_TMP/stream.out" 2>"$TEST_TMP/stream.err" &
  STREAM_PID=$!
  local waited=0
  until grep -q "Listening for" "$TEST_TMP/stream.err"; do
    sleep 0.1
    ((waited++)) || true
    if [[ $waited -ge 150 ]]; then
      cat "$TEST_TMP/stream.err" >&2
      return 1
    fi
  done
}

# Wait until the stream has printed <count> lines
wait_for_lines() {
  local waited=0
  while [[ $(wc -l <"$TEST_TMP/stream.out") -lt $1 && $waited -lt 100 ]]; do
    sleep 0.1
    ((waited++)) || true
  done
}

test_case "setup: connect to server with the Events extension"
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" --header "X-Test: true"
assert_success
_SESSIONS_CREATED+=("$SESSION")
test_pass

test_case "session overview lists events and their commands"
run_mcpc "$SESSION"
assert_success
assert_contains "$STDOUT" "* Events (extension)"
assert_contains "$STDOUT" "mcpc $SESSION events-poll"
assert_contains "$STDOUT" "mcpc $SESSION events-stream"
test_pass

# =============================================================================
# events-list and events-get
# =============================================================================

test_case "events-list shows the event types and their arguments"
run_xmcpc "$SESSION" events-list
assert_success
assert_contains "$STDOUT" "Events (5):"
assert_contains "$STDOUT" "build.finished (branch?:str)"
assert_contains "$STDOUT" "[webhook only]"
assert_contains "$STDOUT" "events-get <name>"
test_pass

test_case "events-list --json returns the event types as the server sent them"
run_mcpc --json "$SESSION" events-list
assert_success
assert_json_eq "$STDOUT" '[.[].name] | sort | join(",")' \
  "build.finished,live.only,poll.only,push.only,webhook.only"
assert_json_eq "$STDOUT" '.[0].payloadSchema.type' "object"
test_pass

test_case "events-list --full shows the payloads"
run_mcpc "$SESSION" events-list --full
assert_success
assert_contains "$STDOUT" "Payload:"
assert_contains "$STDOUT" "buildId"
test_pass

test_case "events-get shows one event type"
run_xmcpc "$SESSION" events-get build.finished
assert_success
assert_contains "$STDOUT" "Only builds of this branch"
assert_contains "$STDOUT" "mcpc $SESSION events-stream build.finished"
test_pass

test_case "events-get of an unknown event type points to events-list"
run_xmcpc "$SESSION" events-get nope
assert_exit_code 1
assert_contains "$STDERR" "events-list"
test_pass

# =============================================================================
# events-poll
# =============================================================================

for type in build.finished poll.only push.only; do
  test_case "events-poll gets every $type event once, from cursor to cursor"
  run_mcpc --json "$SESSION" events-poll "$type"
  assert_success
  assert_json_eq "$STDOUT" '.events | length' "0"
  CURSOR=$(echo "$STDOUT" | jq -r .cursor)

  for i in 1 2 3; do emit_event "$type" "{\"buildId\":\"b_$i\",\"branch\":\"main\"}"; done
  run_mcpc --json "$SESSION" events-poll "$type" --cursor "$CURSOR"
  assert_success
  assert_json_eq "$STDOUT" '[.events[].data.buildId] | join(",")' "b_1,b_2,b_3"
  CURSOR=$(echo "$STDOUT" | jq -r .cursor)

  emit_event "$type" '{"buildId":"b_4","branch":"dev"}'
  run_mcpc --json "$SESSION" events-poll "$type" --cursor "$CURSOR"
  assert_success
  assert_json_eq "$STDOUT" '[.events[].data.buildId] | join(",")' "b_4"
  test_pass

  test_case "events-poll of $type filters by arguments"
  run_mcpc --json "$SESSION" events-poll "$type" branch:=dev --cursor c_0
  assert_success
  assert_json_eq "$STDOUT" '[.events[].data.buildId] | join(",")' "b_4"
  test_pass
done

for type in poll.only push.only live.only; do
  test_case "events-poll --wait returns the first $type event"
  (sleep 2 && emit_event "$type" '{"buildId":"awaited"}') &
  EMIT_PID=$!
  run_mcpc --json "$SESSION" events-poll "$type" --wait --timeout 30s
  wait "$EMIT_PID"
  assert_success
  assert_json_eq "$STDOUT" '[.events[].data.buildId] | join(",")' "awaited"
  test_pass
done

test_case "events-poll --wait without events ends normally after --timeout"
run_xmcpc "$SESSION" events-poll poll.only --wait --timeout 1
assert_success
assert_contains "$STDOUT" "No new events."
assert_contains "$STDOUT" "events-poll poll.only --cursor"
test_pass

test_case "events-poll says when polling loses events"
run_mcpc "$SESSION" events-poll live.only
assert_success
assert_contains "$STDOUT" "events between two polls are lost"
assert_contains "$STDOUT" "events-stream live.only"
test_pass

test_case "events-poll --max-age skips old events"
run_mcpc --json "$SESSION" events-poll build.finished
CURSOR=$(echo "$STDOUT" | jq -r .cursor)
emit_event build.finished '{"buildId":"old"}' 7200000
emit_event build.finished '{"buildId":"new"}'
run_mcpc --json "$SESSION" events-poll build.finished --cursor "$CURSOR" --max-age 1h
assert_success
assert_json_eq "$STDOUT" '[.events[].data.buildId] | join(",")' "new"
run_mcpc "$SESSION" events-poll build.finished --max-age 1h
assert_exit_code 1
assert_contains "$STDERR" "--max-age needs --cursor"
test_pass

test_case "wrong names and arguments are explained"
run_xmcpc "$SESSION" events-poll nope
assert_exit_code 2
assert_contains "$STDERR" "events-list"
run_mcpc "$SESSION" events-stream build.finished foo:=1
assert_exit_code 2
assert_contains "$STDERR" "events-get build.finished"
run_mcpc "$SESSION" events-stream webhook.only
assert_exit_code 2
assert_contains "$STDERR" "Use events-subscribe"
test_pass

# =============================================================================
# events-stream
# =============================================================================

for type in poll.only push.only live.only; do
  test_case "events-stream prints $type events until --timeout"
  start_stream "$type" branch:=main --timeout 5s
  emit_event "$type" '{"buildId":"s_1","branch":"main"}'
  emit_event "$type" '{"buildId":"s_2","branch":"dev"}'
  emit_event "$type" '{"buildId":"s_3","branch":"main"}'
  EXIT_CODE=0
  wait "$STREAM_PID" || EXIT_CODE=$?
  assert_success
  STDOUT=$(cat "$TEST_TMP/stream.out")
  assert_eq "$(wc -l <"$TEST_TMP/stream.out" | tr -d ' ')" "2" "only events belong on stdout"
  assert_contains "$STDOUT" '{"buildId":"s_1","branch":"main"}'
  assert_contains "$STDOUT" '{"buildId":"s_3","branch":"main"}'
  test_pass
done

test_case "events-stream --json prints one event per line, each with a cursor"
emit_event poll.only '{"buildId":"j_1"}'
emit_event poll.only '{"buildId":"j_2"}'
run_mcpc --json "$SESSION" events-stream poll.only --cursor c_0 --timeout 2
assert_success
assert_stderr_empty
assert_eq "$(echo "$STDOUT" | jq -r 'select(.cursor | startswith("c_")) | .data.buildId' | tail -2 | tr '\n' ' ')" "j_1 j_2 "
test_pass

if ! is_windows; then
  test_case "Ctrl+C ends events-stream normally, with the command to continue"
  start_stream poll.only
  emit_event poll.only '{"buildId":"last"}'
  wait_for_lines 1
  kill -INT "$STREAM_PID"
  EXIT_CODE=0
  wait "$STREAM_PID" || EXIT_CODE=$?
  assert_success
  assert_contains "$(cat "$TEST_TMP/stream.err")" "events-stream poll.only --cursor c_"
  test_pass
fi

# =============================================================================
# events-subscribe and events-unsubscribe
# =============================================================================

WEBHOOK="$TEST_SERVER_URL/webhook"
SECRET="whsec_$(node -p 'require("crypto").randomBytes(32).toString("base64")')"

# Wait until the webhook has received <count> events, and print them
webhook_events() {
  local waited=0 received='[]'
  while [[ $waited -lt 100 ]]; do
    received=$(curl -sf -X POST "$TEST_SERVER_URL/control/webhook-events")
    [[ $(echo "$received" | jq length) -ge $1 ]] && break
    sleep 0.1
    ((waited++)) || true
  done
  echo "$received"
}

test_case "events-subscribe explains that the webhook has to know the secret"
run_mcpc "$SESSION" events-subscribe build.finished "$WEBHOOK/unprepared" --secret "$SECRET"
assert_exit_code 2
assert_contains "$STDERR" "has to know the secret before you subscribe"
test_pass

test_case "events-subscribe has the server send events to a webhook"
curl -sf -X POST -G "$TEST_SERVER_URL/control/add-webhook-secret" \
  --data-urlencode "secret=$SECRET" >/dev/null
run_mcpc --json "$SESSION" events-subscribe build.finished "$WEBHOOK/ci" branch:=main \
  --secret "$SECRET" --ttl 1m
assert_success
assert_json "$STDOUT" '.id'
assert_json "$STDOUT" '.refreshBefore'
SUBSCRIPTION_ID=$(echo "$STDOUT" | jq -r .id)
emit_event build.finished '{"buildId":"w_1","branch":"main"}'
emit_event build.finished '{"buildId":"w_2","branch":"dev"}'
emit_event build.finished '{"buildId":"w_3","branch":"main"}'
RECEIVED=$(webhook_events 2)
assert_json_eq "$RECEIVED" '[.[] | .path + " " + .data.buildId] | join(",")' \
  "/webhook/ci w_1,/webhook/ci w_3"
test_pass

test_case "the same events-subscribe again renews the subscription"
run_mcpc "$SESSION" events-subscribe build.finished "$WEBHOOK/ci" branch:=main --secret "$SECRET"
assert_success
assert_contains "$STDOUT" "$SUBSCRIPTION_ID"
assert_contains "$STDOUT" "events-unsubscribe build.finished $WEBHOOK/ci branch:=main"
test_pass

test_case "the session remembers its subscriptions across a restart, without the secret"
run_mcpc "$SESSION" restart
assert_success
run_mcpc --json "$SESSION"
assert_success
assert_json_eq "$STDOUT" '._mcpc.eventSubscriptions | length' "1"
assert_json_eq "$STDOUT" '._mcpc.eventSubscriptions[0].id' "$SUBSCRIPTION_ID"
run_mcpc "$SESSION"
assert_contains "$STDOUT" "build.finished branch:=main"
if grep -rqF "$SECRET" "$MCPC_HOME_DIR"; then
  test_fail "the webhook secret was written to the mcpc home directory"
  exit 1
fi
test_pass

test_case "events-unsubscribe stops the events"
run_mcpc "$SESSION" events-unsubscribe build.finished "$WEBHOOK/ci" branch:=main
assert_success
emit_event build.finished '{"buildId":"w_4","branch":"main"}'
sleep 1
assert_json_eq "$(webhook_events 2)" 'length' "2"
run_mcpc --json "$SESSION"
assert_json_eq "$STDOUT" '._mcpc.eventSubscriptions // [] | length' "0"
run_mcpc "$SESSION" events-unsubscribe build.finished "$WEBHOOK/ci" branch:=main
assert_exit_code 2
assert_contains "$STDERR" "may have expired"
test_pass

test_case "events-subscribe refuses what cannot work"
run_mcpc "$SESSION" events-subscribe live.only "$WEBHOOK/ci" --secret "$SECRET"
assert_exit_code 2
assert_contains "$STDERR" "Use events-stream or events-poll"
run_mcpc "$SESSION" events-subscribe build.finished "$WEBHOOK/ci"
assert_exit_code 1
assert_contains "$STDERR" "Missing --secret"
run_mcpc "$SESSION" request events/subscribe
assert_exit_code 1
assert_contains "$STDERR" "events-subscribe"
test_pass

test_case "events lost by the server are reported"
curl -sf -X POST "$TEST_SERVER_URL/control/forget-events" >/dev/null
run_mcpc --json "$SESSION" events-poll build.finished --cursor c_0
assert_success
assert_json_eq "$STDOUT" '.truncated' "true"
test_pass

test_case "an unreachable server is a network error, not an absence of events"
stop_test_server
run_xmcpc "$SESSION" events-poll build.finished --cursor c_0 --timeout 5
assert_exit_code 3
run_mcpc "$SESSION" events-stream build.finished --timeout 5
assert_exit_code 3
test_pass

test_done
