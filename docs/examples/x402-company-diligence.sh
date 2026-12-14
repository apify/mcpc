#!/usr/bin/env bash
# Code-mode example: call a paid Streamable HTTP MCP server using mcpc + x402
# (for agents with an x402-capable client or wallet funded with USDC on Base).
#
# Server: https://x402apis.dev/mcp (Base Mainnet eip155:8453, x402 v2 exact scheme)
# Tools used:
#   - verify_domain_trust  ($0.01 USDC) — live DNS/MX/SPF/DMARC, RDAP age, HTTPS, 0-100 score
#   - get_sec_filings      ($0.02 USDC) — live SEC EDGAR CIK, 10-K/10-Q/8-K & headline XBRL
#   - get_company_dossier  ($0.025 USDC) — unified domain + SEC + site signals bundle
#
# Prerequisites:
#   1. Install mcpc & jq:  npm install -g @apify/mcpc
#   2. Initialize wallet:  mcpc x402 init   (fund with >= $0.05 USDC on Base)
#
# Usage:
#   ./docs/examples/x402-company-diligence.sh domain stripe.com
#   ./docs/examples/x402-company-diligence.sh sec AAPL
#   ./docs/examples/x402-company-diligence.sh dossier stripe.com

set -euo pipefail

MODE="${1:-domain}"
TARGET="${2:-stripe.com}"
SESSION="@x402apis"
SERVER_URL="https://x402apis.dev/mcp"
BUDGET_USD="${X402_BUDGET_USD:-0.10}"

for cmd in mcpc jq; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

mcpc connect --x402 exact --x402-budget "$BUDGET_USD" "$SERVER_URL" "$SESSION" >/dev/null

cleanup() {
  mcpc close "$SESSION" >/dev/null 2>&1 || true
}
trap cleanup EXIT

case "$MODE" in
  domain)
    mcpc --json "$SESSION" tools-call verify_domain_trust domain:="$TARGET" \
      | jq '{tool: "verify_domain_trust", payment: ._meta["x402/payment-response"], result: (.content[0].text | fromjson? // .content[0].text)}'
    ;;
  sec)
    mcpc --json "$SESSION" tools-call get_sec_filings ticker:="$TARGET" \
      | jq '{tool: "get_sec_filings", payment: ._meta["x402/payment-response"], result: (.content[0].text | fromjson? // .content[0].text)}'
    ;;
  dossier)
    TICKER="${3:-}"
    if [[ -n "$TICKER" ]]; then
      mcpc --json "$SESSION" tools-call get_company_dossier domain:="$TARGET" ticker:="$TICKER" \
        | jq '{tool: "get_company_dossier", payment: ._meta["x402/payment-response"], result: (.content[0].text | fromjson? // .content[0].text)}'
    else
      mcpc --json "$SESSION" tools-call get_company_dossier domain:="$TARGET" \
        | jq '{tool: "get_company_dossier", payment: ._meta["x402/payment-response"], result: (.content[0].text | fromjson? // .content[0].text)}'
    fi
    ;;
  *)
    echo "Usage: $0 <domain|sec|dossier> <domain-or-ticker> [optional-ticker-for-dossier]" >&2
    exit 2
    ;;
esac
