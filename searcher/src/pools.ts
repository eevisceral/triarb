import {
  ContractFunctionRevertedError,
  decodeEventLog,
  type Hex,
  ContractFunctionZeroDataError,
  getAddress,
  isAddress, zeroAddress, type Address, type ContractFunctionParameters, type PublicClient,
} from "viem";
import { factoryAbi, poolAbi, poolCreatedEvents, slipstreamFactoryAbi, solidlyFactoryAbi, swapEvents } from "./abi.ts";
import type { ChainConfig, Factory } from "./chains.ts";
import { cyclablePools, type Pool } from "./cycles.ts";

/** Calldata per aggregate3 call. viem's 1 KB default split one block's state read into many calls, so each scan
 * waited on the slowest endpoint in the rotation. */
const multicallBytes = 64 * 1024;

/** A pool proven to come from a configured factory, with the static facts needed to price it each block. */
export type PoolRef =
  | { kind: "v2"; address: Address; factory: Address; token0: Address; token1: Address; feeBps: number }
  | { kind: "v3"; address: Address; factory: Address; token0: Address; token1: Address }
  | {
      kind: "solidly";
      address: Address;
      factory: Address;
      token0: Address;
      token1: Address;
      stable: boolean;
      decimals0: number;
      decimals1: number;
    };

/** Pools for every seed-token pair on every factory, plus the `topActive` pools with the most swaps over the
 * last `activityBlocks` blocks, keeping only pools that can sit on a loop through WETH. Every candidate is validated against its factory before use, so a contract that
 * merely emits Swap events can never become a leg. */
export async function discoverPools(
  client: PublicClient,
  config: ChainConfig,
  options: { activityBlocks: number; topActive: number; logChunk: number },
): Promise<PoolRef[]> {
  const [seeded, active] = await Promise.all([
    seedPools(client, config),
    activePools(client, options.activityBlocks, options.topActive, options.logChunk),
  ]);
  const unique = [...new Map([...seeded, ...active].map((a) => [a.toLowerCase(), a])).values()];
  return cyclablePools(await validatePools(client, config.factories, unique), config.weth);
}

/** The pool a factory creation log names, or undefined for any other log. */
export function createdPool(log: { topics: [Hex, ...Hex[]] | []; data: Hex }): Address | undefined {
  try {
    const { args } = decodeEventLog({ abi: poolCreatedEvents, topics: log.topics, data: log.data, strict: true });
    return getAddress("pair" in args ? args.pair : args.pool);
  } catch {
    return undefined;
  }
}

/** Validated refs for newly created `addresses` that can close a loop through WETH together with `known`. */
export async function admitPools(
  client: PublicClient,
  config: ChainConfig,
  known: PoolRef[],
  addresses: Address[],
): Promise<PoolRef[]> {
  const fresh = new Set(addresses.map((a) => a.toLowerCase()));
  const validated = await validatePools(client, config.factories, addresses);
  return cyclablePools([...known, ...validated], config.weth).filter((r) => fresh.has(r.address.toLowerCase()));
}

async function seedPools(client: PublicClient, config: ChainConfig): Promise<Address[]> {
  const tokens = [config.weth, ...config.tokens];
  const pairs = tokens.flatMap((a, i) => tokens.slice(i + 1).map((b) => [a, b] as const));
  const calls = pairs.flatMap(([a, b]) => config.factories.flatMap((factory) => lookupCalls(factory, a, b)));
  const results = await client.multicall({ contracts: calls, allowFailure: true, batchSize: multicallBytes });
  reportFailures("seed lookups", results);
  return results.flatMap((r) => {
    const pool = r.status === "success" ? asAddress(r.result) : undefined;
    return pool && pool !== zeroAddress ? [pool] : [];
  });
}

function lookupCalls(factory: Factory, a: Address, b: Address): ContractFunctionParameters[] {
  switch (factory.kind) {
    case "v2":
      return [{ address: factory.address, abi: factoryAbi, functionName: "getPair", args: [a, b] } as const];
    case "v3":
      return factory.feeTiers.map(
        (fee) => ({ address: factory.address, abi: factoryAbi, functionName: "getPool", args: [a, b, fee] }) as const,
      );
    case "slipstream":
      return factory.tickSpacings.map(
        (spacing) =>
          ({ address: factory.address, abi: slipstreamFactoryAbi, functionName: "getPool", args: [a, b, spacing] }) as const,
      );
    case "solidly":
      return [true, false].map(
        (stable) =>
          ({ address: factory.address, abi: solidlyFactoryAbi, functionName: "getPool", args: [a, b, stable] }) as const,
      );
    default: {
      const unreachable: never = factory;
      throw new Error(`unknown factory ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Pools ranked by swap count over recent blocks. Chunks that the RPC rejects are skipped and logged, so
 * discovery degrades to the seed set instead of failing startup. */
async function activePools(client: PublicClient, blocks: number, top: number, chunk: number): Promise<Address[]> {
  if (blocks <= 0 || top <= 0) return [];
  const head = await client.getBlockNumber();
  const counts = new Map<Address, number>();
  let failed = 0;
  for (let from = head - BigInt(blocks) + 1n; from <= head; from += BigInt(chunk)) {
    const to = from + BigInt(chunk) - 1n > head ? head : from + BigInt(chunk) - 1n;
    try {
      const logs = await client.getLogs({ events: swapEvents, fromBlock: from, toBlock: to, strict: false });
      for (const log of logs) counts.set(log.address, (counts.get(log.address) ?? 0) + 1);
    } catch (error) {
      failed++;
      console.error(`swap log scan ${from}-${to} failed: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
    }
  }
  if (failed > 0) console.error(`swap log scan: ${failed} chunk(s) failed; continuing with what was read`);
  return [...counts.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, top)
    .map(([address]) => getAddress(address));
}

async function validatePools(client: PublicClient, factories: Factory[], addresses: Address[]): Promise<PoolRef[]> {
  const byFactory = new Map(factories.map((f) => [f.address.toLowerCase(), f]));
  const basics = await client.multicall({
    allowFailure: true,
    batchSize: multicallBytes,
    contracts: addresses.flatMap((address) =>
      (["factory", "token0", "token1"] as const).map(
        (functionName): ContractFunctionParameters => ({ address, abi: poolAbi, functionName }),
      ),
    ),
  });
  reportFailures("pool descriptions", basics);
  const candidates = addresses.flatMap((address, i) => {
    const [factory, token0, token1] = basics.slice(i * 3, i * 3 + 3);
    if (factory?.status !== "success" || token0?.status !== "success" || token1?.status !== "success") return [];
    const config = byFactory.get(String(asAddress(factory.result)).toLowerCase());
    const t0 = asAddress(token0.result);
    const t1 = asAddress(token1.result);
    if (!config || !t0 || !t1) return [];
    return [{ address, factory: config, token0: t0, token1: t1 }];
  });

  const params = await client.multicall({
    allowFailure: true,
    batchSize: multicallBytes,
    contracts: candidates.map(({ address, factory }): ContractFunctionParameters => {
      switch (factory.kind) {
        case "v2":
          return { address, abi: poolAbi, functionName: "token0" } as const;
        case "v3":
          return { address, abi: poolAbi, functionName: "fee" } as const;
        case "slipstream":
          return { address, abi: poolAbi, functionName: "tickSpacing" } as const;
        case "solidly":
          return { address, abi: poolAbi, functionName: "metadata" } as const;
        default: {
          const unreachable: never = factory;
          throw new Error(`unknown factory ${JSON.stringify(unreachable)}`);
        }
      }
    }),
  });
  const described = candidates.flatMap((c, i) => {
    const param = params[i];
    return param?.status === "success" ? [{ ...c, param: param.result }] : [];
  });

  const lookups = await client.multicall({
    allowFailure: true,
    batchSize: multicallBytes,
    contracts: described.map(({ factory, token0, token1, param }): ContractFunctionParameters => {
      switch (factory.kind) {
        case "v2":
          return { address: factory.address, abi: factoryAbi, functionName: "getPair", args: [token0, token1] } as const;
        case "v3":
          return {
            address: factory.address,
            abi: factoryAbi,
            functionName: "getPool",
            args: [token0, token1, Number(param)],
          } as const;
        case "slipstream":
          return {
            address: factory.address,
            abi: slipstreamFactoryAbi,
            functionName: "getPool",
            args: [token0, token1, Number(param)],
          } as const;
        case "solidly": {
          const stable = asMetadata(param)?.stable ?? false;
          return {
            address: factory.address,
            abi: solidlyFactoryAbi,
            functionName: "getPool",
            args: [token0, token1, stable],
          } as const;
        }
        default: {
          const unreachable: never = factory;
          throw new Error(`unknown factory ${JSON.stringify(unreachable)}`);
        }
      }
    }),
  });

  return described.flatMap((d, i): PoolRef[] => {
    const lookup = lookups[i];
    if (lookup?.status !== "success" || asAddress(lookup.result) !== d.address) return [];
    const { factory, address, token0, token1 } = d;
    switch (factory.kind) {
      case "v2":
        return [{ kind: "v2", address, factory: factory.address, token0, token1, feeBps: factory.feeBps }];
      case "v3":
      case "slipstream":
        return [{ kind: "v3", address, factory: factory.address, token0, token1 }];
      case "solidly": {
        const metadata = asMetadata(d.param);
        if (!metadata) return [];
        const { scale0, scale1, stable } = metadata;
        return [
          {
            kind: "solidly",
            address,
            factory: factory.address,
            token0,
            token1,
            stable,
            decimals0: scale0.toString().length - 1,
            decimals1: scale1.toString().length - 1,
          },
        ];
      }
      default: {
        const unreachable: never = factory;
        throw new Error(`unknown factory ${JSON.stringify(unreachable)}`);
      }
    }
  });
}

/** Current state for every pool in one multicall at `blockNumber`. V3 fees are re-read because Slipstream's are
 * dynamic; Solidly fees come from the factory for the same reason. */
export async function loadPools(client: PublicClient, refs: PoolRef[], blockNumber: bigint): Promise<Pool[]> {
  const calls = refs.flatMap((ref): ContractFunctionParameters[] => {
    switch (ref.kind) {
      case "v2":
        return [{ address: ref.address, abi: poolAbi, functionName: "getReserves" }];
      case "v3":
        return [
          { address: ref.address, abi: poolAbi, functionName: "slot0" },
          { address: ref.address, abi: poolAbi, functionName: "liquidity" },
          { address: ref.address, abi: poolAbi, functionName: "fee" },
        ];
      case "solidly":
        return [
          { address: ref.address, abi: poolAbi, functionName: "getReserves" },
          { address: ref.factory, abi: factoryAbi, functionName: "getFee", args: [ref.address, ref.stable] },
        ];
      default: {
        const unreachable: never = ref;
        throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
      }
    }
  });
  const results = await client.multicall({ contracts: calls, allowFailure: true, blockNumber, batchSize: multicallBytes });
  reportFailures(`pool state at ${blockNumber}`, results);
  let cursor = 0;
  const take = (n: number) => {
    const slice = results.slice(cursor, cursor + n);
    cursor += n;
    return slice.every((r) => r.status === "success") ? slice.map((r) => r.result) : undefined;
  };
  return refs.flatMap((ref): Pool[] => {
    const common = { address: ref.address, token0: ref.token0, token1: ref.token1 };
    switch (ref.kind) {
      case "v2": {
        const reserves = asReserves(take(1)?.[0]);
        if (!reserves) return [];
        return [{ kind: "v2", ...common, feeBps: ref.feeBps, ...reserves }];
      }
      case "v3": {
        const [sqrtPriceX96, liquidity, fee] = (take(3) ?? []).map(asBigint);
        if (sqrtPriceX96 === undefined || liquidity === undefined || fee === undefined) return [];
        return [{ kind: "v3", ...common, sqrtPriceX96, liquidity, feePips: Number(fee) }];
      }
      case "solidly": {
        const values = take(2);
        const reserves = asReserves(values?.[0]);
        const feeBps = asBigint(values?.[1]);
        if (!reserves || feeBps === undefined) return [];
        const { reserve0, reserve1 } = reserves;
        return [
          {
            kind: "solidly",
            ...common,
            stable: ref.stable,
            feeBps: Number(feeBps),
            reserve0,
            reserve1,
            decimals0: ref.decimals0,
            decimals1: ref.decimals1,
          },
        ];
      }
      default: {
        const unreachable: never = ref;
        throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
      }
    }
  });
}

function asAddress(value: unknown): Address | undefined {
  return typeof value === "string" && isAddress(value) ? getAddress(value) : undefined;
}

function asBigint(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  return typeof value === "number" && Number.isInteger(value) ? BigInt(value) : undefined;
}

function asReserves(value: unknown): { reserve0: bigint; reserve1: bigint } | undefined {
  if (!Array.isArray(value)) return undefined;
  const reserve0 = asBigint(value[0]);
  const reserve1 = asBigint(value[1]);
  return reserve0 === undefined || reserve1 === undefined ? undefined : { reserve0, reserve1 };
}

/** Aerodrome `metadata()`: (10**dec0, 10**dec1, r0, r1, stable, t0, t1). */
function asMetadata(value: unknown): { scale0: bigint; scale1: bigint; stable: boolean } | undefined {
  if (!Array.isArray(value) || typeof value[4] !== "boolean") return undefined;
  const scale0 = asBigint(value[0]);
  const scale1 = asBigint(value[1]);
  return scale0 === undefined || scale1 === undefined ? undefined : { scale0, scale1, stable: value[4] };
}

/** Reverts are normal here (a factory with no pool for a fee tier, a non-pool emitting Swap); transport errors are
 * not, and they silently shrink what the searcher sees, so they are surfaced. */
function reportFailures(stage: string, results: readonly { status: string; error?: unknown }[]): void {
  const transport = results.filter(
    (r) => r.status === "failure" && !(r.error instanceof ContractFunctionRevertedError || r.error instanceof ContractFunctionZeroDataError),
  );
  if (transport.length > 0) {
    const first = transport[0]?.error;
    console.error(`${stage}: ${transport.length}/${results.length} calls failed: ${first instanceof Error ? first.message.split("\n")[0] : first}`);
  }
}
