import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "../src/cycles.ts";
import { layoutOf } from "../src/validity.ts";

const zero = 0n;
const finder = (words: Record<number, bigint>) => (match: (word: bigint) => boolean) => {
  for (let slot = 0; slot < 64; slot++) if (match(words[slot] ?? zero)) return BigInt(slot);
  return undefined;
};

const token0 = "0x4200000000000000000000000000000000000006";
const token1 = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

test("Uniswap V2 pair packs reserves into slot 8 (Base WETH/USDC storage)", () => {
  const pool: Pool = {
    kind: "v2",
    address: "0x88A43bbDF9D098eEC7bCEda4e2494615dfD9bB9C",
    token0,
    token1,
    feeBps: 30,
    reserve0: 308631633905231776959n,
    reserve1: 636837021735n,
  };
  const words = {
    5: 0x8909dc15e40173ff4699343b6eb8132c65e18ec6n,
    8: 0x6af40291000000000000000000944671c827000000000010bb1fd3d619beccbfn,
    12: 1n,
  };
  assert.deepEqual(layoutOf(pool, finder(words)), [8n]);
});

test("Uniswap V3 pool keeps slot0 in slot 0 and liquidity in slot 4 (Base WETH/USDC 0.05% storage)", () => {
  const pool: Pool = {
    kind: "v3",
    address: "0xd0b53D9277642d899DF5C87A3966A349A798F224",
    token0,
    token1,
    sqrtPriceX96: 3602756779625073118591859n,
    liquidity: 527970436089115770n,
    feePips: 500,
  };
  const words = {
    0: 0x0001441a2c1a2c15b0fcf2d600000000000000000002fae9d61c5d804fc8bb73n,
    1: 0xb611af094355b400700284b5bedbf534ffen,
    4: 0x753ba5076fff47an,
  };
  assert.deepEqual(layoutOf(pool, finder(words)), [0n, 4n]);
});

test("Slipstream keeps slot0 in slot 6 and packs liquidity into the low half of slot 16 (Base WETH/USDC cl100)", () => {
  const pool: Pool = {
    kind: "v3",
    address: "0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59",
    token0,
    token1,
    sqrtPriceX96: 3604176813253841126308453n,
    liquidity: 128417821408283128n,
    feePips: 400,
  };
  const words = {
    6: 0x10bc20bc2060ffcf2de00000000000000000002fb36d109433481ce3a65n,
    8: 0x5bd914c63b2440e541d1c5046b56n,
    11: 0x202a7f0aeb9fc41n,
    16: 0x3b1762b13ec52766279d8d8a13b4e000000000000000001c83b5403dec9f8n,
  };
  assert.deepEqual(layoutOf(pool, finder(words)), [6n, 16n]);
});

test("an unmatched layout yields no predicates", () => {
  const pool: Pool = {
    kind: "solidly",
    address: "0xcDAC0d6c6C59727a65F871236188350531885C43",
    token0,
    token1,
    stable: false,
    feeBps: 30,
    reserve0: 5n,
    reserve1: 7n,
    decimals0: 18,
    decimals1: 6,
  };
  assert.equal(layoutOf(pool, finder({ 3: 5n })), undefined);
});
