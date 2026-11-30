#!/usr/bin/env bash
# End-to-end check against a running Anvil fork of Base at block 55917000:
#   anvil --fork-url https://mainnet.base.org --fork-block-number 55917000 --port 8547 \
#     --compute-units-per-second 100 --retries 10 --fork-retry-backoff 2000
# The throttling flags keep public RPCs from rate-limiting Anvil's lazy state fetches.
# Anvil has no validity transactions, so the run submits raw.
# Deploys the executor, dumps WETH into the Aerodrome volatile WETH/USDC pool, runs one searcher pass,
# and fails unless the cold owner received WETH profit.
set -euo pipefail
cd "$(dirname "$0")/../.."

RPC=${RPC:-http://127.0.0.1:8547}
KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 # Anvil default account 0
ME=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
OWNER=0x000000000000000000000000000000000000bEEF
WETH=0x4200000000000000000000000000000000000006
PAIR=0xcDAC0d6c6C59727a65F871236188350531885C43 # Aerodrome volatile WETH/USDC

EXECUTOR=$(forge create src/TriArbExecutor.sol:TriArbExecutor --rpc-url "$RPC" --private-key "$KEY" --broadcast \
  --constructor-args "$OWNER" "$ME" | awk '/Deployed to/ {print $3}')
echo "executor=$EXECUTOR"

cast send "$WETH" "deposit()" --value 40ether --rpc-url "$RPC" --private-key "$KEY" >/dev/null
USDC_OUT=$(cast call "$PAIR" "getAmountOut(uint256,address)(uint256)" 40000000000000000000 "$WETH" --rpc-url "$RPC" \
  | awk '{print $1}')
cast send "$WETH" "transfer(address,uint256)" "$PAIR" 40ether --rpc-url "$RPC" --private-key "$KEY" >/dev/null
cast send "$PAIR" "swap(uint256,uint256,address,bytes)" 0 "$USDC_OUT" "$ME" 0x --rpc-url "$RPC" --private-key "$KEY" >/dev/null

owner_weth() { cast call "$WETH" "balanceOf(address)(uint256)" "$OWNER" --rpc-url "$RPC" | awk '{print $1}'; }
BEFORE=$(owner_weth)
(cd searcher && RPC_TIMEOUT_MS=120000 RPC_URL="$RPC" EXECUTOR="$EXECUTOR" OPERATOR_KEY="$KEY" node src/main.ts --once --submit raw --activity-blocks 0)
AFTER=$(owner_weth)

echo "owner WETH profit=$(python3 -c "print($AFTER - $BEFORE)")"
python3 -c "import sys; sys.exit(0 if $AFTER > $BEFORE else 1)" || { echo "FAIL: owner received no profit"; exit 1; }
