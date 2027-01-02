#!/bin/bash
# Test: the prompts of elicitation (connect --elicit) in a real terminal, on both protocol eras
#
# run_mcpc_in_terminal gives mcpc a pty as stdin and stderr and types the answers; stdout is
# a file, which also proves that prompts never go there.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "sessions/elicitation-terminal"

if is_windows; then
  skip_suite "Windows has no pty"
fi

# Stand-in for the browser launcher: records the URL it is asked to open
export E2E_OPENED_URLS="$TEST_TMP/opened"
mkdir -p "$TEST_TMP/bin"
cat > "$TEST_TMP/bin/xdg-open" <<'BROWSER'
#!/bin/bash
echo "${!#}" >> "$E2E_OPENED_URLS"
BROWSER
chmod +x "$TEST_TMP/bin/xdg-open"
cp "$TEST_TMP/bin/xdg-open" "$TEST_TMP/bin/open"
export PATH="$TEST_TMP/bin:$PATH"

start_test_server WITH_ELICITATION=true

SESSION=$(session_name "elicit")
_SESSIONS_CREATED+=("$SESSION")
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" --header "X-Test: true" --elicit
assert_success

# ── Forms ────────────────────────────────────────────────────

test_case "a form is asked field by field, checked, reviewed and sent"
run_mcpc_in_terminal \
  "email:" "nobody" \
  "Invalid:" "me@example.com" \
  "priority [" "2" \
  "subscribe [" "y" \
  "Send this?" "y" \
  -- --json "$SESSION" tools-call elicit-demo message:="Who are you?"
assert_success
assert_json_eq "$STDOUT" '.content[0].text' \
  '{"action":"accept","content":{"email":"me@example.com","priority":"high","subscribe":true}}'
assert_contains "$TERMINAL" "$SESSION ($TEST_SERVER_URL) asks for input"
assert_contains "$TERMINAL" "│ Who are you?"
assert_contains "$TERMINAL" '2) high'
test_pass

test_case "Enter takes the defaults"
run_mcpc_in_terminal "email:" "" "required" "me@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "y" -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" \
  '{"action":"accept","content":{"email":"me@example.com","priority":"low","subscribe":false}}'
test_pass

test_case "the review can go back to edit"
run_mcpc_in_terminal "email:" "me@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "e" "email [" "you@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "y" -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" '"email":"you@example.com"'
test_pass

test_case "/decline, /cancel and the review can refuse"
run_mcpc_in_terminal "email:" "/decline" -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
run_mcpc_in_terminal "email:" "me@example.com" "priority [" "/cancel" \
  -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" '{"action":"cancel"}'
run_mcpc_in_terminal "email:" "me@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "d" -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

test_case "Ctrl+C tells the server and ends with exit code 130"
run_mcpc_in_terminal "email:" "<ctrl-c>" -- "$SESSION" tools-call elicit-demo message:=hi
assert_exit_code 130
run_mcpc "$SESSION" logs -n 50
assert_contains "$STDOUT" ": cancel"
test_pass

test_case "the end of the input declines"
run_mcpc_in_terminal "email:" "<ctrl-d>" -- "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
test_pass

test_case "what the user enters is not logged"
run_mcpc_in_terminal "email:" "secret@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "y" -- "$SESSION" --verbose tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDOUT" "secret@example.com"
if grep -rq "secret@example.com" "$MCPC_HOME_DIR/logs"; then
  test_fail "submitted values must not reach the bridge log"
  exit 1
fi
test_pass

test_case "a prompt left open ends with the request"
if [[ "$E2E_SERVER_PROTOCOL" == "legacy" ]]; then
  run_mcpc_in_terminal "Times out in ~2s" "" \
    -- --timeout 2 "$SESSION" tools-call elicit-demo message:=hi
  assert_failure
  assert_contains "$TERMINAL" "The request ended before the input was sent"
else
  # On 2026-07-28 the request is finished while mcpc asks, so there is no hurry
  run_mcpc_in_terminal "email:" "me@example.com" "priority [" "" "subscribe [" "" \
    "Send this?" "y" -- --timeout 2 "$SESSION" tools-call elicit-demo message:=hi
  assert_success
  assert_not_contains "$TERMINAL" "Times out"
fi
test_pass

# ── Tasks ────────────────────────────────────────────────────

test_case "the spinner of --task makes way for the prompt, and comes back"
run_mcpc_in_terminal "email:" "me@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "y" "Running tool" "" \
  -- "$SESSION" tools-call --task elicit-task delayMs:=300
assert_success
assert_contains "$STDOUT" '"action":"accept"'
# Nothing of the spinner between the first question and the last
DIALOG="${TERMINAL#*asks for input}"
assert_not_contains "${DIALOG%%Send this*}" "Running tool"
test_pass

test_case "a detached task is answered by tasks-result"
run_mcpc --json "$SESSION" tools-call --detach elicit-task delayMs:=1500
assert_success
TASK_ID=$(json_get '.taskId')
run_mcpc_in_terminal "for task $TASK_ID" "me@example.com" "priority [" "" "subscribe [" "" \
  "Send this?" "y" -- "$SESSION" tasks-result "$TASK_ID"
assert_success
assert_contains "$STDOUT" '"email":"me@example.com"'
test_pass

# ── Browser steps ────────────────────────────────────────────

test_case "a URL is opened only after the user agrees"
run_mcpc_in_terminal "in the browser?" "n" -- "$SESSION" tools-call elicit-url completeAfterMs:=200
assert_success
assert_contains "$STDOUT" '{"action":"accept","completed":true}'
assert_contains "$TERMINAL" "URL: $TEST_SERVER_URL/challenge/"
assert_file_not_exists "$E2E_OPENED_URLS"
run_mcpc_in_terminal "in the browser?" "y" -- "$SESSION" tools-call elicit-url completeAfterMs:=200
assert_success
assert_contains "$STDOUT" '{"action":"accept","completed":true}'
assert_contains "$(cat "$E2E_OPENED_URLS")" "$TEST_SERVER_URL/challenge/"
assert_contains "$TERMINAL" "$(cat "$E2E_OPENED_URLS")"
test_pass

test_case "a browser step can be declined"
rm -f "$E2E_OPENED_URLS"
run_mcpc_in_terminal "in the browser?" "d" -- "$SESSION" tools-call elicit-url completeAfterMs:=200
assert_success
assert_contains "$STDOUT" '{"action":"decline"}'
assert_file_not_exists "$E2E_OPENED_URLS"
test_pass

# ── No terminal ──────────────────────────────────────────────

test_case "without a terminal the same session declines"
run_mcpc "$SESSION" tools-call elicit-demo message:=hi
assert_success
assert_contains "$STDERR" "declined: no terminal"
test_pass

test_done
