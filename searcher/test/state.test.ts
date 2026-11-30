import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, parseAbiItem, toEventSelector, type Hex } from "viem";
import type { Pool } from "../src/cycles.ts";
import { applyLog, drift } from "../src/state.ts";

const token0 = "0x4200000000000000000000000000000000000006";
const token1 = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const v2: Pool = { kind: "v2", address: token0, token0, token1, feeBps: 30, reserve0: 1n, reserve1: 2n };
const v3: Pool = { kind: "v3", address: token0, token0, token1, feePips: 500, sqrtPriceX96: 1n, liquidity: 1n };
const user = "0x000000000000000000000000000000000000bEEF";

function log(signature: string, args: Record<string, unknown>): { topics: [Hex, ...Hex[]]; data: Hex } {
  const event = parseAbiItem(signature);
  if (event.type !== "event") throw new Error(signature);
  const topics: [Hex, ...Hex[]] = [
    toEventSelector(event),
    ...event.inputs.filter((i) => i.indexed).map((i) => encodeAbiParameters([i], [args[i.name ?? ""]])),
  ];
  const unindexed = event.inputs.filter((i) => !i.indexed);
  return { topics, data: encodeAbiParameters(unindexed, unindexed.map((i) => args[i.name ?? ""])) };
}

test("a Uniswap V2 Sync replaces the reserves", () => {
  const next = applyLog(v2, log("event Sync(uint112 reserve0, uint112 reserve1)", { reserve0: 10n, reserve1: 20n }));
  assert.deepEqual(next, { ...v2, reserve0: 10n, reserve1: 20n });
});

test("a V3 Swap carries the new price and active liquidity", () => {
  const next = applyLog(
    v3,
    log(
      "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
      { sender: user, recipient: user, amount0: 5n, amount1: -7n, sqrtPriceX96: 99n, liquidity: 42n, tick: -3 },
    ),
  );
  assert.deepEqual(next, { ...v3, sqrtPriceX96: 99n, liquidity: 42n });
});

test("a V2 Swap changes nothing because a Sync follows it", () => {
  const swap = log(
    "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
    { sender: user, amount0In: 1n, amount1In: 0n, amount0Out: 0n, amount1Out: 1n, to: user },
  );
  assert.equal(applyLog(v2, swap), v2);
});

test("a V3 Mint, or any event that does not carry state, marks the pool stale", () => {
  const mint = log(
    "event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)",
    { sender: user, owner: user, tickLower: -10, tickUpper: 10, amount: 5n, amount0: 1n, amount1: 1n },
  );
  assert.equal(applyLog(v3, mint), "stale");
  assert.equal(applyLog(v3, log("event Sync(uint112 reserve0, uint112 reserve1)", { reserve0: 1n, reserve1: 1n })), "stale");
});

test("drift separates expected fee changes from missed state", () => {
  assert.equal(drift(v3, { ...v3, feePips: 400 }), "fee");
  assert.equal(drift(v3, { ...v3, liquidity: 2n }), "state");
  assert.equal(drift(v2, v2), "none");
});
