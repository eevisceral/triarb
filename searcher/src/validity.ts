import { isHex, numberToHex, type Address, type Hex, type PublicClient } from "viem";
import type { Pool } from "./cycles.ts";
import type { PoolRef } from "./pools.ts";

/** Base validity predicate (`base_sendRawTransactionValidity`). Values are minimal 0x-prefixed hex. */
export type Predicate =
  | { type: "storage"; params: { address: Address; slot: Hex; op: "="; value: Hex } }
  | { type: "block_number"; params: { op: "<="; value: Hex } };

const scannedSlots = 64;
const slotChunk = 16;
const mask112 = (1n << 112n) - 1n;
const mask128 = (1n << 128n) - 1n;
const mask160 = (1n << 160n) - 1n;

/** Storage slots holding each pool's pricing state, keyed by lowercase pool address. Layouts are found once per
 * factory by matching one sample pool's raw storage against its decoded state at the same block, so no layout is
 * hardcoded. A factory whose layout does not match gets no storage predicates and relies on the block bound. */
export async function calibrateSlots(
  client: PublicClient,
  refs: PoolRef[],
  pools: Pool[],
  blockNumber: bigint,
): Promise<Map<string, bigint[]>> {
  const state = new Map(pools.map((p) => [p.address.toLowerCase(), p]));
  const samples = new Map<string, Pool>();
  for (const ref of refs) {
    const pool = state.get(ref.address.toLowerCase());
    const factory = ref.factory.toLowerCase();
    if (pool && hasState(pool) && !samples.has(factory)) samples.set(factory, pool);
  }
  const layouts = new Map<string, bigint[]>();
  for (const [factory, pool] of samples) {
    const values: bigint[] = [];
    let slots: bigint[] | undefined;
    while (!slots && values.length < scannedSlots) {
      const from = values.length;
      const words = await Promise.all(
        Array.from({ length: slotChunk }, (_, i) =>
          client.getStorageAt({ address: pool.address, slot: numberToHex(from + i, { size: 32 }), blockNumber }),
        ),
      );
      values.push(...words.map((w) => BigInt(w ?? "0x0")));
      slots = layoutOf(pool, (match) => {
        const index = values.findIndex(match);
        return index < 0 ? undefined : BigInt(index);
      });
    }
    if (slots) layouts.set(factory, slots);
    else console.error(`no storage layout matched for factory ${factory}; its pools are guarded by the block bound only`);
  }
  return new Map(
    refs.flatMap((ref): [string, bigint[]][] => {
      const slots = layouts.get(ref.factory.toLowerCase());
      return slots ? [[ref.address.toLowerCase(), slots]] : [];
    }),
  );
}

function hasState(pool: Pool): boolean {
  switch (pool.kind) {
    case "v2":
    case "solidly":
      return pool.reserve0 > 0n && pool.reserve1 > 0n && pool.reserve0 !== pool.reserve1;
    case "v3":
      return pool.liquidity > 0n;
    default: {
      const unreachable: never = pool;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}

export function layoutOf(pool: Pool, find: (match: (word: bigint) => boolean) => bigint | undefined): bigint[] | undefined {
  switch (pool.kind) {
    case "v2": {
      const reserves = find((w) => (w & mask112) === pool.reserve0 && ((w >> 112n) & mask112) === pool.reserve1);
      return reserves === undefined ? undefined : [reserves];
    }
    case "v3": {
      const price = find((w) => (w & mask160) === pool.sqrtPriceX96);
      const liquidity = find((w) => (w & mask128) === pool.liquidity);
      return price === undefined || liquidity === undefined ? undefined : [price, liquidity];
    }
    case "solidly": {
      const reserve0 = find((w) => w === pool.reserve0);
      const reserve1 = find((w) => w === pool.reserve1);
      return reserve0 === undefined || reserve1 === undefined ? undefined : [reserve0, reserve1];
    }
    default: {
      const unreachable: never = pool;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Pins every calibrated slot of `pools` to its value at `blockNumber`, plus the required expiry, so the
 * transaction is only included against the exact state it was simulated on and costs nothing otherwise. */
export async function statePredicates(
  client: PublicClient,
  slots: Map<string, bigint[]>,
  pools: Address[],
  blockNumber: bigint,
  lastBlock: bigint,
): Promise<Predicate[]> {
  const targets = pools.flatMap((address) =>
    (slots.get(address.toLowerCase()) ?? []).map((slot) => ({ address, slot: numberToHex(slot) })),
  );
  const words = await Promise.all(
    targets.map(({ address, slot }) => client.getStorageAt({ address, slot, blockNumber })),
  );
  return [
    ...targets.map(({ address, slot }, i): Predicate => ({
      type: "storage",
      params: { address, slot, op: "=", value: numberToHex(BigInt(words[i] ?? "0x0")) },
    })),
    { type: "block_number", params: { op: "<=", value: numberToHex(lastBlock) } },
  ];
}

export async function sendValidityTransaction(
  url: string,
  rawTransaction: Hex,
  validity: Predicate[],
  timeoutMs: number,
): Promise<Hex> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "base_sendRawTransactionValidity",
      params: [rawTransaction, { validity }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) throw new Error(`validity RPC returned ${response.status}: not JSON-RPC`);
  if ("error" in body) throw new Error(`validity RPC rejected: ${JSON.stringify(body.error)}`);
  const result = "result" in body ? body.result : undefined;
  if (typeof result !== "string" || !isHex(result) || result.length !== 66) {
    throw new Error(`validity RPC returned no transaction hash: ${JSON.stringify(body)}`);
  }
  return result;
}
