#!/bin/bash
# Test: interactive OAuth login (authorization-code flow with PKCE), end to end
#
# Runs the real `mcpc login` against the test server's mock authorization server
# (OAUTH_AUTH_CODE: metadata, dynamic client registration, /authorize, /token with PKCE and
# refresh-token rotation). Nobody is there to click, so two things stand in for the user:
#
# - stdin is not a terminal, which makes mcpc skip the "Press Enter to open browser" prompt;
# - a script named like the platform's browser launcher (`xdg-open`, `open`) is first on
#   PATH. mcpc starts it with the authorization URL, exactly as it starts a real browser,
#   and the script follows the redirects to mcpc's loopback callback with curl.
#
# No production code knows about the test: what runs is the code path a user gets.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "auth/oauth-flow" --isolated

# A script on PATH cannot stand in for Windows' rundll32. Node can deny the
# launch altogether, so we can still exercise the manual paste path there.
if is_windows; then
  if [[ "${E2E_RUNTIME:-node}" != node ]]; then
    skip_suite "the Windows paste tests require Node's permission model"
  fi

  cd "$PROJECT_ROOT"
  test_case "login falls back to a pasted callback URL when no browser opens"
  node --import tsx test/e2e/suites/auth/oauth-paste.ts pasted
  test_pass

  test_case "pasted URL from another login is rejected"
  node --import tsx test/e2e/suites/auth/oauth-paste.ts forged
  test_pass
  test_done
fi

start_test_server WITH_OAUTH=true OAUTH_AUTH_CODE=true
HOST_KEY="localhost:$TEST_SERVER_PORT"

# =============================================================================
# The stand-in browser
# =============================================================================

export E2E_BROWSER_DIR="$TEST_TMP/browser"
mkdir -p "$E2E_BROWSER_DIR/bin"
cat > "$E2E_BROWSER_DIR/bin/xdg-open" <<'BROWSER'
#!/bin/bash
# Stand-in for the browser launcher. The mode file says what kind of "user" this is.
url="${!#}"
dir="$E2E_BROWSER_DIR"
mode=$(cat "$dir/mode" 2>/dev/null || echo approve)
printf '%s\n' "$url" >> "$dir/opened"

fetch() { curl -s --noproxy '*' --max-time 20 -o /dev/null "$@"; }
# Where the authorization server sends the browser (mcpc's loopback callback)
callback_url() { fetch -w '%{redirect_url}' "$url"; }

case "$mode" in
  approve)
    # The ordinary case: authorization server, then the redirect to mcpc
    fetch -L "$url"
    ;;
  stale)
    # Something else reaches the callback first: a stale tab, or a page that guessed the
    # port. Neither request carries this login's state. Then the real redirect arrives.
    callback=$(callback_url)
    base="${callback%%\?*}"
    no_state=$(fetch -w '%{http_code}' "$base?code=forged")
    bad_state=$(fetch -w '%{http_code}' "$base?code=forged&state=forged")
    forged_error=$(fetch -w '%{http_code}' "$base?error=access_denied&state=forged")
    echo "$no_state $bad_state $forged_error" > "$dir/stale-status"
    fetch "$callback"
    ;;
  paste)
    # No browser on this machine: the user opens the URL elsewhere and pastes the
    # address the browser ended up at into mcpc's prompt (its stdin, a FIFO here).
    callback_url > "$dir/stdin.fifo"
    echo >> "$dir/stdin.fifo"
    exit 1
    ;;
  paste-wrong-state)
    callback=$(callback_url)
    echo "${callback%%\?*}?code=forged&state=forged" > "$dir/stdin.fifo"
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
BROWSER
chmod +x "$E2E_BROWSER_DIR/bin/xdg-open"
cp "$E2E_BROWSER_DIR/bin/xdg-open" "$E2E_BROWSER_DIR/bin/open"
export PATH="$E2E_BROWSER_DIR/bin:$PATH"

set_browser() {
  echo "$1" > "$E2E_BROWSER_DIR/mode"
}

# What the authorization server saw, and how it behaves
oauth_log() {
  curl -s "$TEST_SERVER_URL/oauth-test/log"
}
oauth_config() {
  curl -s "$TEST_SERVER_URL/oauth-test/config?$1" >/dev/null
}
token_requests() {
  oauth_log | jq --arg grant "$1" '[.[] | select(.endpoint == "token" and .params.grant_type == $grant)] | length'
}

profile_field() {
  jq -r --arg host "$HOST_KEY" --arg profile "$1" ".profiles[\$host][\$profile]$2 // empty" \
    "$MCPC_HOME_DIR/profiles.json"
}

# `mcpc login` with stdin detached from any terminal the test may have been started from
login() {
  run_mcpc login "$TEST_SERVER_URL" "$@" </dev/null
}

SESSION=$(session_name "oauth")

# =============================================================================
# Login through the browser
# =============================================================================

test_case "login completes through the browser"
set_browser approve
login --profile flow
assert_success
assert_contains "$STDOUT" "Authentication successful"
assert_eq "$(wc -l < "$E2E_BROWSER_DIR/opened" | tr -d ' ')" "1" "browser should be opened exactly once"
test_pass

test_case "authorization request carries PKCE, state and the resource indicator"
authorize=$(oauth_log | jq -c '[.[] | select(.endpoint == "authorize")][0].params')
assert_json_eq "$authorize" '.response_type' "code"
assert_json_eq "$authorize" '.code_challenge_method' "S256"
assert_not_empty "$(echo "$authorize" | jq -r '.code_challenge // empty')" "code_challenge should be sent"
assert_not_empty "$(echo "$authorize" | jq -r '.state // empty')" "state should be sent"
assert_json_eq "$authorize" '.resource' "$TEST_SERVER_URL/"
assert_contains "$(echo "$authorize" | jq -r '.redirect_uri')" "http://127.0.0.1:"
token=$(oauth_log | jq -c '[.[] | select(.endpoint == "token")][0].params')
assert_json_eq "$token" '.grant_type' "authorization_code"
assert_json_eq "$token" '.code_verifier' "present"
assert_json_eq "$token" '.resource' "$TEST_SERVER_URL/"
test_pass

test_case "profile records the authorization server, never the tokens"
assert_eq "$(profile_field flow .authType)" "oauth"
assert_contains "$(profile_field flow .oauthIssuer)" "$TEST_SERVER_URL"
assert_eq "$(profile_field flow .oauthResource)" "$TEST_SERVER_URL/"
profiles=$(cat "$MCPC_HOME_DIR/profiles.json")
assert_not_contains "$profiles" "at-"
assert_not_contains "$profiles" "rt-"
test_pass

test_case "session using the profile reaches the protected server"
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" --profile flow
assert_success
_SESSIONS_CREATED+=("$SESSION")
run_mcpc "$SESSION" tools-call echo message:=authorized
assert_success
assert_contains "$STDOUT" "authorized"
test_pass

test_case "server without a token is refused with a login hint"
run_mcpc connect "$TEST_SERVER_URL" "$(session_name "anon")" --no-profile
assert_failure
assert_exit_code 4
assert_contains "$STDERR" "mcpc login"
test_pass

# =============================================================================
# Token refresh
# =============================================================================

# Tokens that live two seconds: every later command finds its access token expired
test_case "re-login replaces the tokens of an existing profile"
oauth_config "accessTokenTtlSecs=2&clearLog"
login --profile flow
assert_success
run_mcpc "$SESSION" restart
assert_success
test_pass

test_case "expired access token is refreshed, and so is the rotated refresh token"
sleep 3
run_mcpc "$SESSION" tools-call echo message:=refreshed-once
assert_success
assert_contains "$STDOUT" "refreshed-once"
first=$(token_requests refresh_token)
if [[ "$first" -lt 1 ]]; then
  test_fail "expected a refresh_token grant, the authorization server saw $first"
  exit 1
fi
# The server rotated the refresh token: the next refresh only works if the new one was kept
sleep 3
run_mcpc "$SESSION" tools-call echo message:=refreshed-twice
assert_success
assert_contains "$STDOUT" "refreshed-twice"
second=$(token_requests refresh_token)
if [[ "$second" -le "$first" ]]; then
  test_fail "expected another refresh_token grant after $first, the authorization server saw $second"
  exit 1
fi
refresh=$(oauth_log | jq -c '[.[] | select(.endpoint == "token" and .params.grant_type == "refresh_token")][0].params')
assert_json_eq "$refresh" '.resource' "$TEST_SERVER_URL/"
test_pass

test_case "a new session picks up the rotated refresh token from the keychain"
sleep 3
SECOND_SESSION=$(session_name "oauth2")
run_mcpc connect "$TEST_SERVER_URL" "$SECOND_SESSION" --profile flow
assert_success
_SESSIONS_CREATED+=("$SECOND_SESSION")
run_mcpc "$SECOND_SESSION" tools-call echo message:=second
assert_success
run_mcpc "$SECOND_SESSION" close
assert_success
test_pass

# =============================================================================
# Two profiles on the same server
# =============================================================================

oauth_config "accessTokenTtlSecs=3600&clearLog"
WORK_SESSION=$(session_name "work")
# Trade the other session's two-second token for a lasting one, so that its keepalive does
# not add a refresh to the ones counted below
run_mcpc "$SESSION" tools-call echo message:=lasting-token

test_case "revoked refresh token fails one profile's session and leaves the other alone"
login --profile work
assert_success
# Every login registers its own client, which is how the server tells the profiles apart
work_client=$(oauth_log | jq -r '[.[] | select(.endpoint == "authorize")][-1].params.client_id')
assert_not_empty "$work_client"
run_mcpc connect "$TEST_SERVER_URL" "$WORK_SESSION" --profile work
assert_success
_SESSIONS_CREATED+=("$WORK_SESSION")
run_mcpc "$WORK_SESSION" tools-call echo message:=work
assert_success

oauth_config "revokeClient=$work_client&clearLog"
run_mcpc "$WORK_SESSION" tools-call echo message:=revoked
assert_failure
assert_contains "$STDERR" "Refresh token is invalid or expired"
assert_contains "$STDERR" "mcpc login"
assert_eq "$(token_requests refresh_token)" "1" "a refused refresh token should be tried once"
run_mcpc "$SESSION" tools-call echo message:=other-profile
assert_success
assert_contains "$STDOUT" "other-profile"
test_pass

test_case "logging in again recovers the session with the revoked tokens"
login --profile work
assert_success
run_mcpc "$WORK_SESSION" restart
assert_success
run_mcpc "$WORK_SESSION" tools-call echo message:=recovered
assert_success
assert_contains "$STDOUT" "recovered"
run_mcpc "$WORK_SESSION" close
assert_success
test_pass

# The same host serves a second protected resource at /mcp. Profiles are stored per host, so
# mcpc finds the profile for both, but its token is only good for the resource it names.
test_case "token issued for one resource is refused at another on the same host"
run_mcpc login "$TEST_SERVER_URL/mcp" --profile path </dev/null
assert_success
assert_eq "$(profile_field path .oauthResource)" "$TEST_SERVER_URL/mcp"
PATH_SESSION=$(session_name "path")
run_mcpc connect "$TEST_SERVER_URL/mcp" "$PATH_SESSION" --profile path
assert_success
_SESSIONS_CREATED+=("$PATH_SESSION")
run_mcpc "$PATH_SESSION" tools-call echo message:=own-resource
assert_success
assert_contains "$STDOUT" "own-resource"
run_mcpc "$PATH_SESSION" close
assert_success
run_mcpc connect "$TEST_SERVER_URL" "$(session_name "cross")" --profile path
assert_failure
assert_exit_code 4
assert_contains "$STDERR" "mcpc login"
test_pass

# =============================================================================
# Callbacks that do not belong to the login
# =============================================================================

test_case "callback without this login's state is ignored, the real one still completes"
oauth_config "accessTokenTtlSecs=3600"
set_browser stale
login --profile stale
assert_success
assert_contains "$STDOUT" "Authentication successful"
assert_eq "$(cat "$E2E_BROWSER_DIR/stale-status")" "400 400 400" "forged callbacks should be rejected"
test_pass

test_case "denied authorization fails the login and keeps the existing profile usable"
oauth_config "authorize=deny"
set_browser approve
login --profile flow
assert_failure
assert_contains "$STDERR" "denied"
oauth_config "authorize=approve"
run_mcpc "$SESSION" restart
assert_success
run_mcpc "$SESSION" tools-call echo message:=still-works
assert_success
assert_contains "$STDOUT" "still-works"
test_pass

# RFC 9207: a callback naming another issuer may carry a code from a different authorization
# server (mix-up attack), so it must not be redeemed.
test_case "callback from another issuer stops the login before the code is redeemed"
oauth_config "authorize=wrong-issuer&clearLog"
login --profile mixup
assert_failure
assert_contains "$STDERR" "ssuer"
assert_eq "$(token_requests authorization_code)" "0" "the code must not be redeemed"
assert_empty "$(profile_field mixup .name)" "no profile should be saved"
oauth_config "authorize=approve"
test_pass

# A profile written by mcpc 0.6 or earlier does not say which authorization server issued
# its tokens. Asking the MCP server at refresh time would let it name its own token
# endpoint and collect the refresh token, so such a profile is not refreshed at all.
test_case "profile without a recorded authorization server is not refreshed"
oauth_config "accessTokenTtlSecs=1"
set_browser approve
login --profile legacy
assert_success
oauth_config "accessTokenTtlSecs=3600&clearLog"
jq --arg host "$HOST_KEY" 'del(.profiles[$host].legacy.oauthIssuer)' \
  "$MCPC_HOME_DIR/profiles.json" > "$TEST_TMP/profiles.json.new"
mv "$TEST_TMP/profiles.json.new" "$MCPC_HOME_DIR/profiles.json"
sleep 2
run_mcpc connect "$TEST_SERVER_URL" "$(session_name "legacy")" --profile legacy
assert_failure
assert_exit_code 4
assert_contains "$STDERR" "mcpc login"
assert_eq "$(token_requests refresh_token)" "0" "the refresh token must not be sent anywhere"
test_pass

# =============================================================================
# No browser: paste the callback URL
# =============================================================================

mkfifo "$E2E_BROWSER_DIR/stdin.fifo"
# Held open read-write so neither end blocks waiting for the other. It also stays open
# after the paste, like the stdin an agent harness or `ssh -T` hands to mcpc: the login
# must still exit once it is done.
exec 3<>"$E2E_BROWSER_DIR/stdin.fifo"

test_case "login falls back to a pasted callback URL when no browser opens"
set_browser paste
run_mcpc login "$TEST_SERVER_URL" --profile pasted <&3
assert_success
assert_contains "$STDERR" "Could not open browser"
assert_contains "$STDERR" "Paste the callback URL"
assert_contains "$STDOUT" "Authentication successful"
test_pass

test_case "pasted URL from another login is rejected"
set_browser paste-wrong-state
run_mcpc login "$TEST_SERVER_URL" --profile forged <&3
assert_failure
assert_contains "$STDERR" "does not belong to this login"
assert_empty "$(profile_field forged .name)" "no profile should be saved"
test_pass

exec 3>&-

# =============================================================================
# Logout
# =============================================================================

test_case "logout deletes the profile"
run_mcpc logout "$TEST_SERVER_URL" --profile pasted
assert_success
assert_empty "$(profile_field pasted .name)" "profile should be gone"
test_pass

test_case "cleanup: close session"
run_mcpc "$SESSION" close
assert_success
test_pass

test_done
