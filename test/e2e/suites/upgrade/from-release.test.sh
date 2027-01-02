#!/bin/bash
# Test: Upgrading in place from the last published release
#
# Users upgrade mcpc with their ~/.mcpc directory, keychain entries and background bridges
# left over from the version they had. Every other suite starts from an empty home, so none
# of them sees what the new CLI does with state it did not write. This one creates sessions
# with the published release, then drives the same home directory with the build under test.
#
# Covered scenarios:
#  1. The new CLI talks to a bridge the old release left running (IPC compatibility)
#  2. An explicit restart replaces that bridge with one of the new version
#  3. After the old bridge dies, the new CLI brings the session back by itself
#  4. A session connected with an Authorization header keeps working, or fails with the
#     error that says how to recreate it (where the two versions store credentials differently)
#  5. A stdio session keeps working: restarted automatically when the old release recorded
#     its working directory, otherwise refused with a pointer to `restart`, which revives it
#  6. The x402 wallet created by the old release is still the wallet
#  7. The new CLI closes a session whose bridge is still the old one
#
# The release is installed from npm once per version and cached. Which one:
#   E2E_UPGRADE_FROM=<version|dist-tag>   default: latest
# Without network access the suite is skipped. With E2E_UPGRADE_REQUIRED=1 — the default
# when CI is set — it fails instead, so a registry outage cannot hide it behind a skip.

source "$(dirname "$0")/../../lib/framework.sh"
test_init "upgrade/from-release" --isolated

UPGRADE_FROM="${E2E_UPGRADE_FROM:-latest}"
NEW_VERSION=$(node -p "require('$(to_native_path "$PROJECT_ROOT/package.json")').version")

# Bail out, as a skip or (when the suite is required) as a failure
unavailable() {
  if [[ "${E2E_UPGRADE_REQUIRED:-${CI:+1}}" == "1" ]]; then
    echo "# ERROR: $1 (E2E_UPGRADE_REQUIRED=1)"
    exit 1
  fi
  skip_suite "$1"
}

# =============================================================================
# Install the release to upgrade from
# =============================================================================

command -v npm >/dev/null 2>&1 || unavailable "npm is not available to install the previous release"

OLD_VERSION=$(npm view "@apify/mcpc@$UPGRADE_FROM" version 2>/dev/null | tail -1 || true)
[[ -n "$OLD_VERSION" ]] || unavailable "cannot resolve @apify/mcpc@$UPGRADE_FROM on the npm registry"

# One install per version, shared by every run on this machine. Installed into a private
# directory first and moved into place, so parallel runs never see a half-written tree.
OLD_PREFIX="${TMPDIR:-/tmp}/mcpc-e2e-release-$OLD_VERSION"
OLD_CLI="$OLD_PREFIX/node_modules/@apify/mcpc/dist/cli/index.js"
if [[ ! -f "$OLD_CLI" ]]; then
  staging="$OLD_PREFIX.$$"
  mkdir -p "$staging"
  # --ignore-scripts: nothing in the tree needs an install script (the keychain binding
  # ships prebuilt), and this install resolves dependencies outside the lockfile's age gate.
  if ! npm install --prefix "$staging" --ignore-scripts --no-audit --no-fund --loglevel=error \
    "@apify/mcpc@$OLD_VERSION" >"$_TEST_RUN_DIR/npm-install.log" 2>&1; then
    rm -rf "$staging"
    unavailable "npm install @apify/mcpc@$OLD_VERSION failed (see npm-install.log)"
  fi
  mv "$staging" "$OLD_PREFIX" 2>/dev/null || rm -rf "$staging"
fi
[[ -f "$OLD_CLI" ]] || unavailable "previous release is not installed at $OLD_PREFIX"

echo "# Upgrading from @apify/mcpc@$OLD_VERSION to the build under test ($NEW_VERSION)"

NEW_MCPC="$MCPC"
OLD_MCPC="${E2E_RUNTIME:-node} $(to_native_path "$OLD_CLI")"

# run_mcpc with the previous release
run_old_mcpc() {
  MCPC="$OLD_MCPC"
  run_mcpc "$@"
  MCPC="$NEW_MCPC"
}

# Run a command from a given directory (run_mcpc captures into shell variables, so no subshell)
run_in() {
  local dir="$1" runner="$2"
  shift 2
  pushd "$dir" >/dev/null
  "$runner" "$@"
  popd >/dev/null
}

session_field() {
  run_mcpc --json
  json_get ".sessions[] | select(.name == \"$1\") | $2"
}

# Simulate a bridge crash. SIGKILL for an HTTP session: on SIGTERM the bridge shuts down
# cleanly and ends the server-side MCP session, which is a different scenario (expired).
kill_bridge() {
  local pid
  pid=$(session_field "$1" ".pid")
  assert_not_empty "$pid" "session $1 should have a bridge PID"
  # The PID in sessions.json is a Windows PID there, which Git Bash's `kill` (MSYS PIDs
  # only) cannot signal; _kill_tree also runs taskkill, which is as abrupt as SIGKILL.
  if [[ "${2:-}" == "--tree" ]] || is_windows; then
    _kill_tree "$pid"
  else
    kill -9 "$pid" 2>/dev/null || true
  fi
  if ! wait_for_process_exit "$pid"; then
    test_fail "bridge process of $1 should have been killed"
    exit 1
  fi
}

# Version line the bridge writes at the top of every start
bridge_log_versions() {
  grep -o "mcpc v[0-9][^ ]*" "$MCPC_HOME_DIR/logs/bridge-$1.log" | sort -u | tr '\n' ' '
}

# =============================================================================
# State created by the previous release
# =============================================================================

TOKEN="upgrade-test-token"
start_test_server REQUIRE_AUTH=true EXPECTED_BEARER_TOKEN="$TOKEN"

HTTP_SESSION=$(session_name "http")
KEEP_SESSION=$(session_name "keep")
STDIO_SESSION=$(session_name "stdio")
_SESSIONS_CREATED+=("$HTTP_SESSION" "$KEEP_SESSION" "$STDIO_SESSION")

PROJECT_DIR="$TEST_TMP/project"
mkdir -p "$PROJECT_DIR"
cat > "$PROJECT_DIR/server.mjs" <<'EOF'
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    return reply({
      protocolVersion: msg.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'upgrade-stdio', version: '1.0.0' },
    });
  }
  if (msg.method === 'ping') return reply({});
  if (msg.method === 'tools/list') {
    return reply({ tools: [{ name: 'from-project', inputSchema: { type: 'object' } }] });
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
});
EOF
# A relative script path, as project configs usually have
cat > "$PROJECT_DIR/mcp.json" <<'EOF'
{ "mcpServers": { "local": { "command": "node", "args": ["server.mjs"] } } }
EOF

test_case "previous release creates the sessions"
run_old_mcpc --version
assert_success
assert_contains "$STDOUT" "$OLD_VERSION"
run_old_mcpc connect "$TEST_SERVER_URL" "$HTTP_SESSION" --header "Authorization: Bearer $TOKEN"
assert_success
run_old_mcpc connect "$TEST_SERVER_URL" "$KEEP_SESSION" --header "Authorization: Bearer $TOKEN"
assert_success
run_in "$PROJECT_DIR" run_old_mcpc connect "mcp.json:local" "$STDIO_SESSION"
assert_success
run_old_mcpc "$HTTP_SESSION" tools-list
assert_success
assert_contains "$STDOUT" "echo"
test_pass

# =============================================================================
# The new CLI against bridges the old release left running
# =============================================================================

test_case "new CLI lists the old release's sessions"
run_mcpc --json
assert_success
assert_json_valid "$STDOUT"
assert_json "$STDOUT" "[.sessions[].name] | index(\"$HTTP_SESSION\") != null"
assert_json "$STDOUT" "[.sessions[].name] | index(\"$STDIO_SESSION\") != null"
run_mcpc
assert_success
assert_contains "$STDOUT" "$HTTP_SESSION"
test_pass

test_case "new CLI talks to a bridge of the old release"
old_pid=$(session_field "$KEEP_SESSION" ".pid")
run_mcpc "$KEEP_SESSION" tools-list
assert_success
assert_contains "$STDOUT" "echo"
run_mcpc "$KEEP_SESSION" tools-call echo message:=upgraded
assert_success
assert_contains "$STDOUT" "upgraded"
run_mcpc "$KEEP_SESSION" ping
assert_success
run_mcpc "$KEEP_SESSION" --json
assert_success
assert_json_valid "$STDOUT"
assert_eq "$(session_field "$KEEP_SESSION" ".pid")" "$old_pid" "the old bridge should still be the one serving"
test_pass

test_case "new CLI talks to an old stdio bridge"
run_mcpc "$STDIO_SESSION" tools-list
assert_success
assert_contains "$STDOUT" "from-project"
test_pass

test_case "--elicit is refused on a live session of the old release"
# Its bridge has not declared elicitation, and cannot start to
run_mcpc connect "$TEST_SERVER_URL" "$KEEP_SESSION" --header "Authorization: Bearer $TOKEN" --elicit
assert_exit_code 1
assert_contains "$STDERR" "mcpc $KEEP_SESSION close"
test_pass

# =============================================================================
# Bridges replaced by the new version
# =============================================================================

# Where the two versions keep credentials in different places (0.8.0 used the Linux kernel
# keyring on hosts without a Secret Service), the header an old connect stored is not
# found. That must be the documented, actionable error — never a session silently
# reconnected without its credentials.
headers_survive=1
expect_session_or_recreate_hint() {
  local session="$1"
  if [[ $EXIT_CODE -eq 0 ]]; then
    return 0
  fi
  headers_survive=0
  assert_contains "$STDERR" "Missing HTTP header(s) in keychain"
  assert_contains "$STDERR" "mcpc $session close"
  echo "# NOTE: stored headers of $session are not readable by the new version; recreating it"
  run_mcpc "$session" close
  assert_success
  run_mcpc connect "$TEST_SERVER_URL" "$session" --header "Authorization: Bearer $TOKEN"
  assert_success
}

test_case "new CLI revives a session whose old bridge died"
kill_bridge "$HTTP_SESSION"
run_mcpc "$HTTP_SESSION" tools-list
expect_session_or_recreate_hint "$HTTP_SESSION"
run_mcpc "$HTTP_SESSION" tools-call echo message:=revived
assert_success
assert_contains "$STDOUT" "revived"
assert_contains "$(bridge_log_versions "$HTTP_SESSION")" "mcpc v$NEW_VERSION"
test_pass

test_case "explicit restart replaces a live old bridge with a new one"
old_pid=$(session_field "$KEEP_SESSION" ".pid")
run_mcpc "$KEEP_SESSION" restart
expect_session_or_recreate_hint "$KEEP_SESSION"
if ! wait_for_process_exit "$old_pid"; then
  test_fail "old bridge (PID $old_pid) should have exited"
  exit 1
fi
run_mcpc "$KEEP_SESSION" tools-call echo message:=restarted
assert_success
assert_contains "$STDOUT" "restarted"
assert_contains "$(bridge_log_versions "$KEEP_SESSION")" "mcpc v$NEW_VERSION"
# A session from before elicitation existed does not get it by being restarted
run_mcpc --json "$KEEP_SESSION"
assert_json "$STDOUT" '._mcpc.clientCapabilities | type == "object" and (has("elicitation") | not)'
test_pass

test_case "stdio session survives the upgrade"
recorded_cwd=$(session_field "$STDIO_SESSION" '.cwd // ""')
kill_bridge "$STDIO_SESSION" --tree
if [[ -n "$recorded_cwd" ]]; then
  # The old release recorded the directory: restarted there, wherever the command runs
  run_in "$TEST_TMP" run_mcpc "$STDIO_SESSION" tools-list
  assert_success
  assert_contains "$STDOUT" "from-project"
else
  # It did not (mcpc 0.8 or earlier): never restarted implicitly, and says what to do
  edit_sessions_json --arg s "$STDIO_SESSION" \
    '.sessions[$s].lastSeenAt = "2026-01-01T00:00:00.000Z"
     | .sessions[$s].lastConnectionAttemptAt = "2026-01-01T00:00:00.000Z"'
  run_in "$TEST_TMP" run_mcpc
  assert_success
  assert_contains "$STDOUT" "mcpc $STDIO_SESSION restart"
  run_in "$TEST_TMP" run_mcpc "$STDIO_SESSION" tools-list
  assert_failure
  assert_contains "$STDERR" "no recorded working directory"
  run_in "$PROJECT_DIR" run_mcpc "$STDIO_SESSION" restart
  assert_success
  run_in "$TEST_TMP" run_mcpc "$STDIO_SESSION" tools-list
  assert_success
  assert_contains "$STDOUT" "from-project"
fi
test_pass

# =============================================================================
# x402 wallet
# =============================================================================

test_case "x402 wallet of the old release is still the wallet"
run_old_mcpc x402 init
assert_success
run_old_mcpc x402 info --json
assert_success
old_address=$(json_get ".address")
assert_not_empty "$old_address" "old release should report a wallet address"
run_mcpc x402 info --json
assert_success
assert_eq "$(json_get ".address")" "$old_address" "the new version should find the same wallet"
# ...and keeps finding it (a wallet moved out of the kernel keyring is moved exactly once)
run_mcpc x402 info --json
assert_success
assert_eq "$(json_get ".address")" "$old_address" "the wallet should stay available"
test_pass

# =============================================================================
# Closing
# =============================================================================

test_case "new CLI closes a session whose bridge is the old release's"
CLOSE_SESSION=$(session_name "close")
_SESSIONS_CREATED+=("$CLOSE_SESSION")
run_old_mcpc connect "$TEST_SERVER_URL" "$CLOSE_SESSION" --header "Authorization: Bearer $TOKEN"
assert_success
close_pid=$(session_field "$CLOSE_SESSION" ".pid")
assert_not_empty "$close_pid" "session should have a bridge PID"
run_mcpc "$CLOSE_SESSION" close
assert_success
if ! wait_for_process_exit "$close_pid"; then
  test_fail "old bridge (PID $close_pid) should have exited on close"
  exit 1
fi
run_mcpc --json
assert_json "$STDOUT" "[.sessions[].name] | index(\"$CLOSE_SESSION\") == null"
test_pass

test_case "a session of the old release gets elicitation by closing and connecting again"
run_mcpc "$KEEP_SESSION" close
assert_success
run_mcpc --json connect "$TEST_SERVER_URL" "$KEEP_SESSION" --header "Authorization: Bearer $TOKEN" --elicit
assert_success
assert_json "$STDOUT" '.[0]._mcpc.clientCapabilities.elicitation == { form: {}, url: {} }'
test_pass

test_case "close the remaining sessions"
for session in "$HTTP_SESSION" "$KEEP_SESSION" "$STDIO_SESSION"; do
  run_mcpc "$session" close
  assert_success
done
_SESSIONS_CREATED=()
test_pass

test_done
