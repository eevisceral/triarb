# TriArbExecutor self-review (Aderyn + manual)

This is a self-review, not a third-party audit. The contract has not been deployed.

Scope: `src/TriArbExecutor.sol` (Solidity 0.8.38, Cancun, OpenZeppelin v5.1.0). Method: Aderyn static analysis, then a manual pass over access control, callback authentication, reentrancy, arithmetic and casts, token behavior, and MEV exposure. Evidence: `forge test` on a Base fork at block 55,917,000: 17 unit and fuzz tests, plus a stateful invariant suite covering no retained balance, exact profit delivery, fixed roles, and no accepted forged callback or stranger call.

## Summary

| Severity | Found | Fixed | Accepted |
|----------|-------|-------|----------|
| Medium | 2 | 2 | 0 |
| Low | 4 | 2 | 2 |
| Informational | 3 | 0 | 3 |

## M-1: Signed cast of `amountIn` could flip a V3 swap to exact-output (fixed)

`int256(amountIn)` wraps for inputs above `type(int256).max`, and a negative `amountSpecified` means exact-output on V3. Fixed with `SafeCast.toInt256`. Test: `test_oversizedAmountRejected`.

## M-2: The hot trading key also received the profit (fixed)

The bot's always-online key was the owner and the profit recipient. Split into a cold `owner` (receives profit, sweeps tokens) and a hot `operator` (can only call `execute`). Both are `immutable` and non-zero, so there is no admin function to attack; rotating a key is a redeploy. The contract holds no balance between transactions, so a leaked operator key can only waste gas. Tests: `test_onlyOperatorExecutes`, `test_rolesSurviveExecution`, `test_constructorRejectsZeroRoles`.

## L-1: V3 callback delta casts trusted the pool's sign convention (fixed)

`uint256(-delta)` wraps if a non-conforming pool reports deltas with the wrong sign. Now `SafeCast.toUint256` reverts instead.

## L-4: An idle callback guard relied on `msg.sender` never being zero (fixed)

When no swap was running, `expectedPool` was `address(0)`, so the check `msg.sender != expectedPool` only held because no real caller can be the zero address. Fuzzing at 256 runs found the case. Both callbacks now reject outright when `expectedPool` is unset. Test: `test_forgedCallbacksRevert`, 1,000 runs.

## L-2: Pool addresses are operator-supplied (accepted)

The contract does not verify pools against factories, which keeps it fork-agnostic across chains. A malicious or wrong pool can only cause a revert. Callbacks are accepted only from the pool currently being called (`expectedPool`, in transient storage), which is cleared when the callback starts, so a second callback is rejected. The contract holds no inventory. Profit is computed from the amounts the flash callback actually received and owes, and `execute` reverts with `Unprofitable` or `InsufficientProfit` otherwise. Test: `test_forgedCallbacksRevert` (fuzzed caller and payload).

## L-3: Fee-on-transfer and rebasing tokens on V2 legs (accepted)

The output is computed from the nominal input, so the pair's K check reverts. This fails safe. The searcher should exclude these tokens.

## I-1: Public mempool exposure

Only the operator can call `execute`, so the call itself can't be copied, but a pending transaction reveals the opportunity to backrunners. On Base the searcher submits validity transactions straight to the sequencer, which also stops a stale cycle from being included at all. Elsewhere, set `SUBMIT_RPC_URL` to a sequencer or private route.

## I-3: Statelessness is a security property

Profit is sent to the owner in the same transaction rather than accumulated. A balance left in the contract would be reachable by the operator: it chooses the pools, and a fake pool's callback could claim that balance as owed. Keep the executor empty.

## I-2: Aderyn lows

Centralization (by design, see M-2), the sqrt-price literals (Uniswap's `TickMath` bounds), a revert inside a loop (intended, since the cycle must be all or nothing), and the unused `_v3Swap` return on the flash leg (the callback carries the amounts).
