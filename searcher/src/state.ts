import { decodeEventLog, parseAbi, type Hex } from "viem";
import type { Pool } from "./cycles.ts";

const stateEvents = parseAbi([
  "event Sync(uint112 reserve0, uint112 reserve1)",
  "event Sync(uint256 reserve0, uint256 reserve1)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  "event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)",
]);

/** The pool after `log`, or "stale" when the log changes state it does not carry (mint, burn, fee changes, or
 * anything unrecognized), so the caller re-reads the pool. V2 and Solidly swaps are always followed by a Sync,
 * which carries the reserves, so the swap itself changes nothing here. */
export function applyLog(pool: Pool, log: { topics: [Hex, ...Hex[]] | []; data: Hex }): Pool | "stale" {
  let decoded;
  try {
    decoded = decodeEventLog({ abi: stateEvents, topics: log.topics, data: log.data, strict: true });
  } catch {
    return "stale";
  }
  switch (decoded.eventName) {
    case "Sync":
      if (pool.kind === "v3") return "stale";
      return { ...pool, reserve0: BigInt(decoded.args.reserve0), reserve1: BigInt(decoded.args.reserve1) };
    case "Swap":
      if (!("sqrtPriceX96" in decoded.args)) return pool.kind === "v3" ? "stale" : pool;
      if (pool.kind !== "v3") return "stale";
      return { ...pool, sqrtPriceX96: decoded.args.sqrtPriceX96, liquidity: decoded.args.liquidity };
    default: {
      const unreachable: never = decoded;
      throw new Error(`unhandled event ${JSON.stringify(unreachable)}`);
    }
  }
}

/** How a locally maintained pool differs from a fresh read: fees can change without an event (Slipstream's dynamic
 * fee, Aerodrome's factory fee), so fee drift is expected; price or liquidity drift means a missed event. */
export function drift(local: Pool, fresh: Pool): "none" | "fee" | "state" {
  switch (fresh.kind) {
    case "v2":
      return local.kind === "v2" && local.reserve0 === fresh.reserve0 && local.reserve1 === fresh.reserve1 ? "none" : "state";
    case "v3":
      if (local.kind !== "v3" || local.sqrtPriceX96 !== fresh.sqrtPriceX96 || local.liquidity !== fresh.liquidity) return "state";
      return local.feePips === fresh.feePips ? "none" : "fee";
    case "solidly":
      if (local.kind !== "solidly" || local.reserve0 !== fresh.reserve0 || local.reserve1 !== fresh.reserve1) return "state";
      return local.feeBps === fresh.feeBps ? "none" : "fee";
    default: {
      const unreachable: never = fresh;
      throw new Error(`unknown pool ${JSON.stringify(unreachable)}`);
    }
  }
}
