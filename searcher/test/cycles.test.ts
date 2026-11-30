import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import {
  cyclablePools,
  edgeOut,
  findCycles,
  maximize,
  probeReturn,
  spotRate,
  toLegs,
  type Cycle,
  type Pool,
} from "../src/cycles.ts";

const A = "0x000000000000000000000000000000000000000a" as Address;
const B = "0x000000000000000000000000000000000000000b" as Address;
const C = "0x000000000000000000000000000000000000000c" as Address;
const DAI = "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;

const v2 = (address: string, token0: Address, token1: Address, reserve0: bigint, reserve1: bigint): Pool => ({
  kind: "v2",
  address: address as Address,
  token0,
  token1,
  feeBps: 30,
  reserve0,
  reserve1,
});

const relativeError = (actual: number, expected: number) => Math.abs(actual - expected) / expected;

test("v3 spot rate reads sqrtPriceX96 in both directions after the fee", () => {
  const pool: Pool = {
    kind: "v3",
    address: A,
    token0: A,
    token1: B,
    feePips: 500,
    sqrtPriceX96: 2n * 2n ** 96n,
    liquidity: 1n,
  };
  assert.ok(Math.abs(spotRate(pool, true) - 4 * 0.9995) < 1e-12);
  assert.ok(Math.abs(spotRate(pool, false) - 0.25 * 0.9995) < 1e-12);
});

test("Aerodrome stable model matches the pool's own getAmountOut at Base block 55,917,000", () => {
  const stable: Pool = {
    kind: "solidly",
    address: "0x67b00B46FA4f4F24c03855c5C8013C0B938B3eEc",
    token0: DAI,
    token1: USDC,
    stable: true,
    feeBps: 5,
    reserve0: 2762820622197766544387n,
    reserve1: 2247068283n,
    decimals0: 18,
    decimals1: 6,
  };
  const daiToUsdc = edgeOut({ pool: stable, tokenIn: DAI, tokenOut: USDC, rate: 0 }, 1000e18);
  const usdcToDai = edgeOut({ pool: stable, tokenIn: USDC, tokenOut: DAI, rate: 0 }, 1000e6);
  assert.ok(relativeError(daiToUsdc, 930017105) < 1e-6, `DAI->USDC ${daiToUsdc}`);
  assert.ok(relativeError(usdcToDai, 990280202889646121101) < 1e-6, `USDC->DAI ${usdcToDai}`);
});

test("Aerodrome volatile model matches getAmountOut at Base block 55,917,000", () => {
  const volatile: Pool = {
    kind: "solidly",
    address: "0xcDAC0d6c6C59727a65F871236188350531885C43",
    token0: WETH,
    token1: USDC,
    stable: false,
    feeBps: 30,
    reserve0: 280756098360601331604n,
    reserve1: 580233935436n,
    decimals0: 18,
    decimals1: 6,
  };
  const out = edgeOut({ pool: volatile, tokenIn: WETH, tokenOut: USDC, rate: 0 }, 1e18);
  assert.ok(relativeError(out, 2053192092) < 1e-6, `WETH->USDC ${out}`);
});

test("balanced triangle is rejected, mispriced one is found and encodes legs for the executor", () => {
  const balanced = [v2("0x1", A, B, 1000n, 2000n), v2("0x2", B, C, 2000n, 4000n), v2("0x3", A, C, 1000n, 4000n)];
  assert.equal(findCycles(balanced, A, 1).length, 0);

  const mispriced = [...balanced.slice(0, 2), v2("0x3", A, C, 1000n, 3000n)];
  const [best] = findCycles(mispriced, A, 1);
  assert.ok(best, "mispriced cycle found");
  assert.deepEqual(
    toLegs(best).map((l) => [l.tokenIn, l.kind, l.zeroForOne, l.v2FeeBps]),
    [
      [A, 0, true, 30],
      [B, 0, true, 30],
      [C, 0, false, 30],
    ],
  );
});

test("probe return exposes a dust pool that wins on spot price", () => {
  const deep = [v2("0x1", A, B, 10n ** 21n, 2n * 10n ** 21n), v2("0x2", B, C, 2n * 10n ** 21n, 4n * 10n ** 21n)];
  const realExit = v2("0x3", A, C, 10n ** 21n, 3n * 10n ** 21n);
  const dustExit = v2("0x4", A, C, 10n, 1n);
  const triangles = findCycles([...deep, realExit, dustExit], A, 1).filter((c) => c.edges.length === 3);
  const exit = (c: Cycle) => c.edges.at(-1)?.pool.address;
  const [top] = triangles;
  assert.ok(top);
  assert.equal(exit(top), "0x4", "dust wins on spot alone");
  const dust = triangles.find((c) => exit(c) === "0x4");
  const real = triangles.find((c) => exit(c) === "0x3");
  assert.ok(dust && probeReturn(dust, 1e16) < 0.01, "dust cycle returns almost nothing");
  assert.ok(real && Math.abs(probeReturn(real, 1e16) - (4 / 3) * 0.997 ** 3) < 1e-3, "real cycle near spot");
});

test("a token priced differently on two venues forms a two-leg cycle", () => {
  const cheap = v2("0x1", A, B, 10n ** 21n, 2n * 10n ** 21n);
  const dear = v2("0x2", A, B, 10n ** 21n, 18n * 10n ** 20n);
  const loops = findCycles([cheap, dear], A, 1).filter((c) => c.edges.length === 2);
  assert.equal(loops.length, 1);
  const [loop] = loops;
  assert.ok(loop);
  assert.deepEqual(loop.edges.map((e) => e.pool.address), ["0x1", "0x2"]);
  assert.ok(Math.abs(loop.product - (2 / 1.8) * 0.997 ** 2) < 1e-9);
  assert.deepEqual(toLegs(loop).map((l) => [l.tokenIn, l.zeroForOne]), [[A, true], [B, false]]);
});

test("pools that cannot close a loop through the start token are pruned", () => {
  const D = "0x00000000000000000000000000000000000000d0";
  const E = "0x00000000000000000000000000000000000000e0";
  const lone = v2("0x1", A, D, 1n, 1n);
  const twice = [v2("0x2", A, B, 1n, 1n), v2("0x3", A, B, 1n, 1n)];
  const bridge = [v2("0x4", A, C, 1n, 1n), v2("0x5", B, C, 1n, 1n)];
  const offGraph = v2("0x6", C, E, 1n, 1n);
  const kept = cyclablePools([lone, ...twice, ...bridge, offGraph], A).map((p) => p.address);
  assert.deepEqual(kept, ["0x2", "0x3", "0x4", "0x5"]);
});

test("maximize finds the peak of a concave profit curve", async () => {
  const peak = 5n * 10n ** 18n;
  const curve = (x: bigint) => 10n ** 18n - ((x - peak) * (x - peak)) / 10n ** 19n;
  const { amountIn } = await maximize(curve, 10n ** 15n, 100n * 10n ** 18n, 30);
  assert.ok(relativeError(Number(amountIn), Number(peak)) < 0.01, `amountIn ${amountIn} within 1% of peak`);
});
