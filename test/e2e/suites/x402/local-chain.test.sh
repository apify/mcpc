#!/bin/bash
# An exact payment is charged to the session at signing time, before it is redeemed.
source "$(dirname "$0")/../../lib/framework.sh"
umask 077
test_init "x402/local-chain" --isolated

# The native keychain's wallet is shared across homes. Use Node's file fallback here.
[[ "${E2E_RUNTIME:-node}" == node ]] || skip_suite "wallet isolation requires Node --no-addons"
for tool in anvil cast solc; do
  command -v "$tool" >/dev/null || skip_suite "x402 local chain requires $tool"
done
export NODE_OPTIONS="${NODE_OPTIONS:-} --no-addons"

# Match the chain ID and verifying contract in the Base Sepolia USDC signing domain.
# No fork, public RPC, funded wallet or remote facilitator.
USDC=0x036CbD53842c5426634e7929541eC2318f3dCF7e
PAYEE=0x0000000000000000000000000000000000000042
ANVIL_LOG="$MCPC_HOME_DIR/anvil.log"
anvil --host 127.0.0.1 --port 0 --chain-id 84532 --no-cors --color never >"$ANVIL_LOG" 2>&1 &
ANVIL_PID=$!
cleanup() {
  kill "$ANVIL_PID" 2>/dev/null || true
  wait "$ANVIL_PID" || true
  stop_test_server
  _test_cleanup
}
trap cleanup EXIT
PORT=""
for i in {1..100}; do
  kill -0 "$ANVIL_PID" 2>/dev/null || break
  if [[ -s "$ANVIL_LOG" ]]; then
    PORT=$(sed -n 's/^Listening on 127\.0\.0\.1:\([0-9]*\).*/\1/p' "$ANVIL_LOG")
  fi
  [[ -n "$PORT" ]] && break
  sleep 0.1
done
assert_not_empty "$PORT" "Anvil did not start"
export ETH_RPC_URL="http://127.0.0.1:$PORT"
RELAYER=$(cast rpc eth_accounts | jq -er '.[0]')
CODE=$(solc --evm-version shanghai --combined-json bin-runtime "$(dirname "$0")/TestUSDC.sol" |
  jq -er '.contracts[]."bin-runtime"')
cast rpc anvil_setCode "$USDC" "0x$CODE" >/dev/null

balance() {
  cast call "$USDC" 'balanceOf(address)(uint256)' "$1" --json | jq -er '.[0]'
}

challenge() {
  cat >"$MCPC_HOME_DIR/challenge.json" <<EOF
{"x402Version":2,"resource":{"url":"$TEST_SERVER_URL"},"accepts":[{
  "scheme":"exact","network":"eip155:84532","amount":"600000","asset":"$1",
  "payTo":"$PAYEE","maxTimeoutSeconds":300,"extra":{"name":"USDC","version":"2"}
}]}
EOF
}

test_case "create a wallet and a session with a one-dollar budget"
run_mcpc x402 init --json
assert_success
assert_file_exists "$MCPC_HOME_DIR/wallets.json"
PAYER=$(json_get '.address')
cast send --unlocked --from "$RELAYER" "$USDC" 'mint(address,uint256)' "$PAYER" 2000000 >/dev/null
X402_TEST_DIR="$(to_native_path "$MCPC_HOME_DIR")" start_test_server
PAYMENTS="$MCPC_HOME_DIR/payments.jsonl"
SESSION=$(session_name "paid")
run_mcpc connect "$TEST_SERVER_URL" "$SESSION" --x402 exact --x402-budget 1
assert_success
_SESSIONS_CREATED+=("$SESSION")
test_pass

test_case "a different token with the same name and price receives no payment"
OTHER=0x4200000000000000000000000000000000000006 # WETH
challenge "$OTHER"
run_mcpc --json "$SESSION" tools-call echo message:=other
assert_exit_code 2
assert_json_eq "$STDOUT" '.structuredContent.accepts[0].asset' "$OTHER"
assert_file_not_exists "$PAYMENTS"
test_pass

test_case "the paid retry delivers one USDC authorization"
challenge "$USDC"
run_mcpc --json "$SESSION" tools-call echo message:=paid
assert_success
assert_json_eq "$STDOUT" '.content[0].text' "paid"
assert_eq "$(jq -s length "$PAYMENTS")" 1
PAYMENT=$(cat "$PAYMENTS")
assert_json "$PAYMENT" '
  .x402Version == 2 and .accepted.scheme == "exact" and
  .accepted.network == "eip155:84532" and .accepted.amount == "600000"'
assert_json_eq "$PAYMENT" '.accepted.asset' "$USDC"
assert_json_eq "$PAYMENT" '.accepted.payTo' "$PAYEE"
assert_json_eq "$PAYMENT" '.resource.url' "$TEST_SERVER_URL"
assert_eq "$(balance "$PAYER")" 2000000
assert_eq "$(balance "$PAYEE")" 0
test_pass

test_case "restart preserves the charge even though nothing has settled"
run_mcpc "$SESSION" restart
assert_success
run_mcpc --json "$SESSION" tools-call echo message:=again
assert_exit_code 1
assert_json "$STDERR" '.code == 1 and (.error | contains("$0.40") and contains("budget"))'
assert_eq "$(jq -s length "$PAYMENTS")" 1
test_pass

test_case "a relayer redeems the signed authorization on Anvil"
read -r FROM TO VALUE AFTER BEFORE NONCE SIGNATURE < <(
  jq -r '.payload | [(.authorization | .from, .to, .value, .validAfter, .validBefore, .nonce),
    .signature] | @tsv' "$PAYMENTS"
)
assert_eq "$FROM" "$PAYER"
assert_eq "$TO" "$PAYEE"
assert_eq "$VALUE" 600000
cast send --unlocked --from "$RELAYER" "$USDC" \
  'transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)' \
  "$FROM" "$TO" "$VALUE" "$AFTER" "$BEFORE" "$NONCE" "$SIGNATURE" >/dev/null
assert_eq "$(balance "$PAYER")" 1400000
assert_eq "$(balance "$PAYEE")" 600000
test_pass

test_done
