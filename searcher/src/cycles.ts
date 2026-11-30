import type { Address } from "viem";

type PoolBase = { address: Address; token0: Address; token1: Address };

export type V2Pool = PoolBase & { kind: "v2"; feeBps: number; reserve0: bigint; reserve1: bigint };

/** Uniswap V3 and its forks, including Aerodrome Slipstream. */
export type V3Pool = PoolBase & { kind: "v3"; feePips: number; sqrtPriceX96: bigint; liquidity: bigint };

/** Aerodrome / Velodrome classic. Stable pools price on x^3*y + x*y^3 in whole-token units. */
export type SolidlyPool = PoolBase & {
  kind: "solidly";
  stable: boolean;
  feeBps: number;
  reserve0: bigint;
  reserve1: bigint;
  decimals0: number;
  decimals1: number;
};

export type Pool = V2Pool | V3Pool | SolidlyPool;

export type Edge = { pool: Pool; tokenIn: Address; tokenOut: Address; rate: number };

/** Matches `Leg` in TriArbExecutor.sol. PoolKind: 0 = V2, 1 = V3, 2 = Solidly. */
export type Leg = { pool: Address; tokenIn: Address; kind: 0 | 1 | 2; zeroForOne: boolean; v2FeeBps: number };

/** Two legs (one token across two venues) or three (a triangle), always starting and ending in the same token. */
export type Cycle = { edges: [Edge, Edge] | [Edge, Edge, Edge]; product: number };

const Q96 = 2 ** 96;

/** Marginal output per unit input in raw token units, after the pool fee. */
export function spotRate(pool: Pool, zeroForOne: boolean): number {
  switch (pool.kind) {
    case "v2": {
      if (pool.reserve0 === 0n || pool.reserve1 === 0n) return 0;
      const price = Number(pool.reserve1) / Number(pool.reserve0);
      return (zeroForOne ? price : 1 / price) * (1 - pool.feeBps / 10_000);
    }
    case "v3": {
      if (pool.liquidity === 0n || pool.sqrtPriceX96 === 0n) return 0;
      const price = (Number(pool.sqrtPriceX96) / Q96) ** 2;
      return (zeroForOne ? price : 1 / price) * (1 - pool.feePips / 1_000_000);
    }
    case "solidly": {
      if (pool.reserve0 === 0n || pool.reserve1 === 0n) return 0;
      const fee = 1 - pool.feeBps / 10_000;
      if (!pool.stable) {
        const price = Number(pool.reserve1) / Number(pool.reserve0);
        return (zeroForOne ? price : 1 / price) * fee;
      }
      const { x, y, scaleIn, scaleOut } = stableUnits(pool, zeroForOne);
      const marginal = (3 * x * x * y + y ** 3) / (x ** 3 + 3 * x * y * y);
      return (marginal * scaleOut) / scaleIn * fee;
    }
    default: {
      const unreachable: never = pool;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Output of `amountIn` raw units through `edge`. Exact for V2 and Solidly; for V3 it treats the pool as constant
 * product on its virtual reserves at the current price, which is exact while the trade stays inside the tick. */
export function edgeOut(edge: Edge, amountIn: number): number {
  const { pool } = edge;
  const zeroForOne = sameAddress(edge.tokenIn, pool.token0);
  switch (pool.kind) {
    case "v2":
      return constantProduct(Number(pool.reserve0), Number(pool.reserve1), zeroForOne, amountIn * (1 - pool.feeBps / 10_000));
    case "v3": {
      const sqrtPrice = Number(pool.sqrtPriceX96) / Q96;
      const liquidity = Number(pool.liquidity);
      return constantProduct(liquidity / sqrtPrice, liquidity * sqrtPrice, zeroForOne, amountIn * (1 - pool.feePips / 1_000_000));
    }
    case "solidly": {
      const amount = amountIn * (1 - pool.feeBps / 10_000);
      if (!pool.stable) return constantProduct(Number(pool.reserve0), Number(pool.reserve1), zeroForOne, amount);
      const { x, y, scaleIn, scaleOut } = stableUnits(pool, zeroForOne);
      const k = x ** 3 * y + x * y ** 3;
      const x1 = x + amount / scaleIn;
      let y1 = y;
      for (let i = 0; i < 64; i++) {
        const f = x1 ** 3 * y1 + x1 * y1 ** 3 - k;
        const step = f / (x1 ** 3 + 3 * x1 * y1 * y1);
        y1 -= step;
        if (Math.abs(step) <= y1 * 1e-15) break;
      }
      return Math.max(0, (y - y1) * scaleOut);
    }
    default: {
      const unreachable: never = pool;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Start-token amount returned per unit put through the cycle at `amountIn`. Dust pools collapse it. */
export function probeReturn(cycle: Cycle, amountIn: number): number {
  return cycleOut(cycle, amountIn) / amountIn;
}

export function cycleOut(cycle: Cycle, amountIn: number): number {
  return cycle.edges.reduce((amount, edge) => edgeOut(edge, amount), amountIn);
}

/** Every priced edge for each directed token pair. A pair keeps all its pools, because spot price alone
 * cannot tell a deep pool from a dust one. */
export function edgesByPair(pools: Pool[]): Map<string, Edge[]> {
  const edges = new Map<string, Edge[]>();
  for (const pool of pools) {
    for (const zeroForOne of [true, false]) {
      const tokenIn = zeroForOne ? pool.token0 : pool.token1;
      const tokenOut = zeroForOne ? pool.token1 : pool.token0;
      const rate = spotRate(pool, zeroForOne);
      if (!(rate > 0) || !Number.isFinite(rate)) continue;
      const key = edgeKey(tokenIn, tokenOut);
      const list = edges.get(key);
      if (list) list.push({ pool, tokenIn, tokenOut, rate });
      else edges.set(key, [{ pool, tokenIn, tokenOut, rate }]);
    }
  }
  return edges;
}

/** Two-leg loops start -> b -> start across two different pools, and triangles start -> b -> c -> start, over every
 * pool combination whose spot product clears `minProduct`. */
export function findCycles(pools: Pool[], start: Address, minProduct: number): Cycle[] {
  const edges = edgesByPair(pools);
  const neighbors = new Set<string>();
  for (const pool of pools) {
    if (sameAddress(pool.token0, start)) neighbors.add(pool.token1.toLowerCase());
    if (sameAddress(pool.token1, start)) neighbors.add(pool.token0.toLowerCase());
  }
  const cycles: Cycle[] = [];
  const s = start.toLowerCase();
  for (const b of neighbors) {
    for (const ab of edges.get(`${s}>${b}`) ?? []) {
      for (const ba of edges.get(`${b}>${s}`) ?? []) {
        if (ab.pool.address === ba.pool.address) continue;
        const product = ab.rate * ba.rate;
        if (product > minProduct) cycles.push({ edges: [ab, ba], product });
      }
    }
    for (const c of neighbors) {
      if (b === c) continue;
      const bcs = edges.get(`${b}>${c}`);
      if (!bcs) continue;
      for (const ab of edges.get(`${start.toLowerCase()}>${b}`) ?? []) {
        for (const bc of bcs) {
          for (const ca of edges.get(`${c}>${start.toLowerCase()}`) ?? []) {
            const product = ab.rate * bc.rate * ca.rate;
            if (product > minProduct) cycles.push({ edges: [ab, bc, ca], product });
          }
        }
      }
    }
  }
  return cycles.sort((x, y) => y.product - x.product);
}

export function toLegs(cycle: Cycle): Leg[] {
  return cycle.edges.map(({ pool, tokenIn }) => ({
    pool: pool.address,
    tokenIn,
    kind: legKind(pool),
    zeroForOne: sameAddress(tokenIn, pool.token0),
    v2FeeBps: pool.kind === "v2" ? pool.feeBps : 0,
  }));
}

/** Pools that can sit on a two- or three-leg loop through `start`: a `start` pair whose other token has a second
 * `start` pool or a pool to another `start` neighbor, or a pool joining two `start` neighbors. Everything else is
 * dead weight in the scan. */
export function cyclablePools<P extends { address: Address; token0: Address; token1: Address }>(pools: P[], start: Address): P[] {
  const s = start.toLowerCase();
  const startPools = new Map<string, number>();
  for (const p of pools) {
    const [a, b] = [p.token0.toLowerCase(), p.token1.toLowerCase()];
    if (a === s) startPools.set(b, (startPools.get(b) ?? 0) + 1);
    if (b === s) startPools.set(a, (startPools.get(a) ?? 0) + 1);
  }
  const bridged = new Set<string>();
  for (const p of pools) {
    const [a, b] = [p.token0.toLowerCase(), p.token1.toLowerCase()];
    if (a !== s && b !== s && startPools.has(a) && startPools.has(b)) {
      bridged.add(a);
      bridged.add(b);
    }
  }
  return pools.filter((p) => {
    const [a, b] = [p.token0.toLowerCase(), p.token1.toLowerCase()];
    if (a === s || b === s) {
      const other = a === s ? b : a;
      return (startPools.get(other) ?? 0) >= 2 || bridged.has(other);
    }
    return startPools.has(a) && startPools.has(b);
  });
}

/** Golden-section search for the input maximizing `profit` on a unimodal curve, over log-spaced amounts. */
export async function maximize(
  profit: (amountIn: bigint) => Promise<bigint> | bigint,
  minIn: bigint,
  maxIn: bigint,
  iterations: number,
): Promise<{ amountIn: bigint; profit: bigint }> {
  const phi = (Math.sqrt(5) - 1) / 2;
  const at = (x: number) => BigInt(Math.round(Math.exp(x)));
  let lo = Math.log(Number(minIn));
  let hi = Math.log(Number(maxIn));
  const cache = new Map<bigint, bigint>();
  const evaluate = async (amount: bigint) => {
    const known = cache.get(amount);
    if (known !== undefined) return known;
    const value = await profit(amount);
    cache.set(amount, value);
    return value;
  };
  let x1 = hi - phi * (hi - lo);
  let x2 = lo + phi * (hi - lo);
  let [f1, f2] = await Promise.all([evaluate(at(x1)), evaluate(at(x2))]);
  for (let i = 0; i < iterations; i++) {
    if (f1 < f2) {
      lo = x1;
      x1 = x2;
      f1 = f2;
      x2 = lo + phi * (hi - lo);
      f2 = await evaluate(at(x2));
    } else {
      hi = x2;
      x2 = x1;
      f2 = f1;
      x1 = hi - phi * (hi - lo);
      f1 = await evaluate(at(x1));
    }
  }
  let best = { amountIn: 0n, profit: 0n };
  for (const [amountIn, value] of cache) if (value > best.profit) best = { amountIn, profit: value };
  return best;
}

export function sameAddress(a: Address, b: Address): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function legKind(pool: Pool): 0 | 1 | 2 {
  switch (pool.kind) {
    case "v2":
      return 0;
    case "v3":
      return 1;
    case "solidly":
      return 2;
    default: {
      const unreachable: never = pool;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}

function constantProduct(reserve0: number, reserve1: number, zeroForOne: boolean, amountInAfterFee: number): number {
  const [reserveIn, reserveOut] = zeroForOne ? [reserve0, reserve1] : [reserve1, reserve0];
  return (amountInAfterFee * reserveOut) / (reserveIn + amountInAfterFee);
}

function stableUnits(pool: SolidlyPool, zeroForOne: boolean) {
  const scale0 = 10 ** pool.decimals0;
  const scale1 = 10 ** pool.decimals1;
  const r0 = Number(pool.reserve0) / scale0;
  const r1 = Number(pool.reserve1) / scale1;
  return zeroForOne
    ? { x: r0, y: r1, scaleIn: scale0, scaleOut: scale1 }
    : { x: r1, y: r0, scaleIn: scale1, scaleOut: scale0 };
}

function edgeKey(tokenIn: Address, tokenOut: Address): string {
  return `${tokenIn.toLowerCase()}>${tokenOut.toLowerCase()}`;
}
