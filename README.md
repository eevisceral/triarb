# triarb

[![CI](https://github.com/eevisceral/triarb/actions/workflows/ci.yml/badge.svg)](https://github.com/eevisceral/triarb/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A stateless flash-swap cycle executor and an event-driven searcher for Base, built to answer one question with measurements: does a searcher reading public RPCs find cyclic arbitrage on Base that clears its full cost?

![forge test on a Base mainnet fork: 19 tests pass, including 4 invariants; searcher: 21 tests pass](docs/tests.png)

## What it is and why

`TriArbExecutor` runs a closed swap cycle (A → B → C → A, or a two-leg cross-venue loop) in one transaction. It borrows the input from the first pool through a flash swap and reverts unless the cycle repays it plus `minProfit`. It holds no inventory. Profit goes to a cold `owner`, and only a hot `operator` key can trigger cycles, so a leaked hot key can trigger cycles but can't withdraw anything.

The TypeScript searcher keeps live pool state for a few hundred Base pools, models every cycle locally, sizes the best ones against the executor with `eth_call`, and prices the true cost: L2 gas, the L1 data fee and the operator fee. **Result: over about 1,000 live Base blocks, across about 300 pools and 11,000 cycles with an exact local model, every cycle that was sized on-chain came in below full cost. There is no edge on Base for a searcher on public RPCs.** The contract has not been deployed, and nothing was broadcast on mainnet; the measurements are in [docs/decisions.md](docs/decisions.md).

## Features

- **Executor**
  - Uniswap V2 and forks (including PancakeSwap V2 `pancakeCall`).
  - Uniswap V3 and forks (including PancakeSwap V3 and Aerodrome Slipstream).
  - Solidly pools (Aerodrome and Velodrome, volatile and stable, via `hook`).
  - No chain-specific addresses.
  - Callbacks are authenticated against the pool currently being called (transient storage), with no factory lists or init-code hashes.
- **Searcher**
  - **Pool discovery:** pools are found from configured factories and recent activity, and each one is verified against its factory.
  - **Log-driven state:** pool state is kept from `eth_getLogs` ranges, so no log can be missed. Periodic full re-reads check for drift.
  - **Modeling and sizing:** exact local V2/V3/Solidly models rank the cycles, and golden-section `eth_call` sizing confirms the best six against the executor.
  - **Base validity transactions:** these pin each pool's storage slots to the simulated values. A cycle that misses is never included and costs nothing.
  - **RPCs:** the searcher ranks Chainlist endpoints and rotates reads across them with failover.

## How it works

```
src/TriArbExecutor.sol        flash-swap cycle executor (Solidity 0.8.38, Foundry)
script/Deploy.s.sol           deploy script (simulation only so far)
test/                         Base fork tests and a stateful invariant suite
searcher/src/                 pools, state, cycles, rpcs, validity, main (Node 24 TypeScript, viem)
searcher/test/                node:test unit tests
searcher/scripts/fork-e2e.sh  end-to-end run against a local Anvil fork
```

Key design decisions (the full log, with the check behind each, is in [docs/decisions.md](docs/decisions.md)):

- **Flash swaps, not inventory.** The cycle repays within the transaction or reverts, so there's nothing to hold or lose.
- **Immutable roles, stateless contract.** Rotating a key means redeploying, which loses nothing. Profit is sent to the owner every cycle, so a fake pool's callback has nothing to claim.
- **Size with the contract itself.** `eth_call` against the executor is exact, including V3 tick crossings, so there's no second copy of the math to drift.
- **Rank with a local test trade, not spot price.** Dust pools quoting around 25,000x had pushed the real cycle down to 115th place.
- **Range-read logs, not subscriptions.** The WebSocket subscription silently dropped logs, while range reads held price and liquidity drift at 0 over about 1,400 blocks.
- **Pin state on Base.** Storage slot layouts are learned per factory from raw storage, not hardcoded.

## Quickstart

Prerequisites: [Foundry](https://getfoundry.sh), Node.js 24+, pnpm.

```sh
git clone --recurse-submodules https://github.com/eevisceral/triarb.git && cd triarb
forge build
forge test                      # forks Base at block 55,917,000 via https://mainnet.base.org

cd searcher
pnpm install
pnpm test
pnpm typecheck
node src/main.ts --simulate-only --once   # one live pass on Base, no deployment, no key, signs nothing
```

`--simulate-only` needs `forge build` first: it injects the compiled executor through an `eth_call` state override. Leaving out `--once` follows new blocks.
- A live run would use `EXECUTOR=0x... OPERATOR_KEY=0x...`, and `--dry-run` stops it before signing.
- `RPC_URL` overrides the Chainlist rotation with your own comma-separated endpoints.
- `WS_URL` follows blocks over a WebSocket instead of polling.

End-to-end check on a local fork (run Anvil in a second terminal):

```sh
anvil --fork-url https://mainnet.base.org --fork-block-number 55917000 --port 8547 \
  --compute-units-per-second 100 --retries 10 --fork-retry-backoff 2000
./searcher/scripts/fork-e2e.sh
```

The script deploys the executor, plants a gap with 40 WETH into the Aerodrome volatile WETH/USDC pool, runs one pass with `--submit raw`, and fails unless the owner's WETH goes up. It currently picks the planted cycle, sizes it at 33.9 WETH and lands 4.696 WETH, matching the simulation. Use a fresh Anvil for each run.

## Results and proof

- **Contract tests:** 18 Base fork tests cover:
  - flash legs on V2, V3, Aerodrome and Slipstream, an Aerodrome stable leg and a two-leg cross-venue cycle;
  - reverts for unprofitable cycles, `minProfit`, a wrong `tokenIn`, expired deadlines and oversized amounts;
  - forged callbacks on every callback, and the access roles;
  - a fuzz over trade size asserting the executor never keeps a balance.
- **Invariants:** a stateful suite (16 runs × 20 calls) mixes price moves, operator cycles, forged callbacks and stranger calls. It asserts that the executor holds nothing, owner profit equals reported profit, roles never change, and no unauthorized call succeeds.
- **Searcher:** 21 unit tests cover the state model, cycles, pools, RPC ranking and validity predicates, and `tsc --noEmit` is clean.
- **Gas** (V2 / V3 / Aerodrome borrow, Slipstream):
  - three-leg cycles: 287k / 293k / 313k, and 472k for Slipstream;
  - two-leg cycles: 205k.
- **Measured on live Base:**
  - **Blue-chip pairs:** over 173 blocks, the best of about 7,700 triangles on the main pairs stayed between −1.3 and −0.1 bps after fees.
  - **Long tail:** across about 300 pools and 11,000 cycles, sized profits of 0.9–1.3e12 wei came in against 2.3–2.7e12 wei of fees.
- **Self-review:** [audit-report.md](audit-report.md) covers Aderyn plus a manual review. It found 2 Medium and 4 Low issues; both Mediums and two Lows are fixed, and two Lows are accepted with reasons.

## Project status

Research complete. The negative result on Base is the outcome, and the code is kept as a tested reference for flash-swap execution, log-driven pool state and validity-transaction submission. The executor has never been deployed, and there are no plans to run it on mainnet.

## License

[MIT](LICENSE)
