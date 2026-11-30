import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { poolCreatedEvents } from "../src/abi.ts";
import { createdPool } from "../src/pools.ts";

const weth = "0x4200000000000000000000000000000000000006";
const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const pool = "0x000000000000000000000000000000000000bEEF";

function log(encoded: (Hex | Hex[] | null)[], data: Hex): { topics: [Hex, ...Hex[]]; data: Hex } {
  const topics = encoded.map((t) => {
    if (typeof t !== "string") throw new Error(`unexpected topic ${JSON.stringify(t)}`);
    return t;
  });
  const [first, ...rest] = topics;
  if (!first) throw new Error("no topics");
  return { topics: [first, ...rest], data };
}

test("createdPool reads the pool from every factory kind", () => {
  const v2 = log(
    encodeEventTopics({ abi: poolCreatedEvents, eventName: "PairCreated", args: { token0: weth, token1: usdc } }),
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [pool, 1n]),
  );
  const [v3Event, slipstreamEvent, solidlyEvent] = poolCreatedEvents.slice(1);
  const v3 = log(
    encodeEventTopics({ abi: [v3Event], args: { token0: weth, token1: usdc, fee: 500 } }),
    encodeAbiParameters([{ type: "int24" }, { type: "address" }], [10, pool]),
  );
  const slipstream = log(
    encodeEventTopics({ abi: [slipstreamEvent], args: { token0: weth, token1: usdc, tickSpacing: 100 } }),
    encodeAbiParameters([{ type: "address" }], [pool]),
  );
  const solidly = log(
    encodeEventTopics({ abi: [solidlyEvent], args: { token0: weth, token1: usdc, stable: false } }),
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [pool, 7n]),
  );
  for (const created of [v2, v3, slipstream, solidly]) assert.equal(createdPool(created), pool);
});

test("createdPool ignores other logs", () => {
  assert.equal(createdPool(log([`0x${"11".repeat(32)}`], "0x")), undefined);
  assert.equal(createdPool({ topics: [], data: "0x" }), undefined);
});
