import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  ExecutionRevertedError,
  getAddress,
  http,
  isHex,
  pad,
  RawContractError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  webSocket,
  type Address,
  type Hex,
  type PublicClient,
  type StateOverride,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { estimateL1Fee } from "viem/op-stack";
import { executorAbi, gasPriceOracleAbi } from "./abi.ts";
import { chains } from "./chains.ts";
import { cycleOut, findCycles, maximize, probeReturn, toLegs, type Cycle, type Leg, type Pool } from "./cycles.ts";
import { admitPools, createdPool, discoverPools, loadPools, type PoolRef } from "./pools.ts";
import { applyLog, drift } from "./state.ts";
import { chainlistEndpoints, isRevert, rankEndpoints, roundRobin } from "./rpcs.ts";
import { calibrateSlots, sendValidityTransaction, statePredicates } from "./validity.ts";

const { values: args } = parseArgs({
  options: {
    chain: { type: "string", default: "base" },
    once: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "simulate-only": { type: "boolean", default: false },
    submit: { type: "string" },
    "deadline-blocks": { type: "string" },
    "poll-ms": { type: "string", default: "100" },
    "max-in": { type: "string", default: "100" },
    "min-net-profit-wei": { type: "string", default: "0" },
    "bid-bps": { type: "string", default: "3000" },
    "activity-blocks": { type: "string", default: "3000" },
    "top-active": { type: "string", default: "3000" },
    "log-chunk": { type: "string", default: "50" },
    "rediscover-blocks": { type: "string", default: "1800" },
    "resync-blocks": { type: "string", default: "150" },
  },
});

const config = chains[args.chain];
if (!config) throw new Error(`unknown --chain ${args.chain}; expected one of ${Object.keys(chains).join(", ")}`);
const simulateOnly = args["simulate-only"];
const dryRun = args["dry-run"] || simulateOnly;
const operatorKey = simulateOnly ? (process.env.OPERATOR_KEY ?? generatePrivateKey()) : requireEnv("OPERATOR_KEY");
if (!isHex(operatorKey) || operatorKey.length !== 66) throw new Error("OPERATOR_KEY must be a 32-byte hex private key");
const account = privateKeyToAccount(operatorKey);
const submitMode = args.submit ?? (config.validity ? "validity" : "raw");
if (submitMode !== "validity" && submitMode !== "raw") throw new Error("--submit must be validity or raw");
if (submitMode === "validity" && !config.validity) throw new Error(`--chain ${args.chain} has no validity transactions`);
const submitUrl = process.env.SUBMIT_RPC_URL ?? (submitMode === "validity" ? config.sequencerUrl : undefined);
const validityUrl = submitMode === "validity" ? submitUrl : undefined;
if (submitMode === "validity" && !validityUrl) throw new Error(`--chain ${args.chain} has no sequencer URL; set SUBMIT_RPC_URL`);
const deadlineBlocks = BigInt(args["deadline-blocks"] ?? (submitMode === "validity" ? "10" : "2"));
if (deadlineBlocks < 1n) throw new Error("--deadline-blocks must be at least 1");
const maxIn = BigInt(Math.round(Number(args["max-in"]) * 1e18));
const minNetProfit = BigInt(args["min-net-profit-wei"]);
const bidBps = BigInt(args["bid-bps"]);
if (bidBps < 0n || bidBps >= 10_000n) throw new Error("--bid-bps must be in [0, 10000)");
const discovery = {
  activityBlocks: Number(args["activity-blocks"]),
  topActive: Number(args["top-active"]),
  logChunk: Number(args["log-chunk"]),
};
const rediscoverEvery = BigInt(args["rediscover-blocks"]);
const resyncEvery = BigInt(args["resync-blocks"]);

const minIn = 10n ** 14n;
const probeIn = 10n ** 16n;
const maxSized = 6;
const typicalGas = 300_000n;
const oracle = config.chain.contracts?.gasPriceOracle;
const gasPriceOracle = oracle && "address" in oracle ? oracle.address : undefined;

const timeout = Number(process.env.RPC_TIMEOUT_MS ?? 10_000);
const batchSize = Number(process.env.RPC_BATCH_SIZE ?? 20);
if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("RPC_BATCH_SIZE must be a positive integer");
const endpoints = process.env.RPC_URL
  ? process.env.RPC_URL.split(",").map((url) => ({ url: url.trim(), batchSize }))
  : await rankEndpoints(await chainlistEndpoints(config.chain.id, timeout), config.chain.id, config.blockTimeMs, 10, Math.min(timeout, 5_000));
if (endpoints.length === 0) throw new Error(`no healthy RPC endpoint for chain ${config.chain.id}; set RPC_URL`);
console.log(`rpc=${endpoints.map((e) => `${new URL(e.url).host}${"latencyMs" in e ? `(${e.latencyMs}ms,b${e.batchSize})` : ""}`).join(",")}`);
const reads = roundRobin(endpoints, timeout);
const client = createPublicClient({ chain: config.chain, transport: reads }) as PublicClient;
const submitter = createPublicClient({ chain: config.chain, transport: submitUrl ? http(submitUrl, { timeout }) : reads });
const wsUrl = process.env.WS_URL;
const watcher = wsUrl
  ? createPublicClient({ chain: config.chain, transport: webSocket(wsUrl, { timeout }) })
  : createPublicClient({ chain: config.chain, transport: reads, pollingInterval: Number(args["poll-ms"]) });

const { executor, stateOverride } = simulateOnly ? injectedExecutor(account.address) : await deployedExecutor();
let refs: PoolRef[] = [];
let slots = new Map<string, bigint[]>();
/** Outside --once, pool state is kept locally from logs, so a scan reads no pool state over the network. */
const live = args.once ? undefined : new Map<string, Pool>();
/** Chain position of each pool's latest local update: (block << 32) | logIndex, with a full read counting as the
 * end of its block. A log or read applies only if it is newer, so a slow read never overwrites a later log. */
const position = new Map<string, bigint>();
/** Every log up to this block has been applied. Logs are read by range from here, so none can be missed. */
let logsThrough = 0n;
let logsMs = 0;
/** Cost of a typical cycle at the latest base fee, refreshed at each full read. Gaps below it are not counted. */
let costFloor = 0n;
/** Open gaps by route: the block each was first seen and its best local profit, logged with its lifetime on close. */
const gaps = new Map<string, { opened: bigint; peak: bigint }>();
/** Routes whose on-chain sizing found no profit, keyed to the pool state they were sized at. The same state gives
 * the same simulation, so a route is not re-sized until one of its pools changes. Thin, mispriced pools otherwise
 * win the local ranking every scan. */
const unprofitable = new Map<string, string>();
let discoveredAt = await client.getBlockNumber();
let resyncedAt = discoveredAt;
await discover(discoveredAt);

/** The one transaction this key has in flight. A later opportunity replaces it with the same nonce. */
let pending: { hash: Hex; nonce: number; priorityFee: bigint; lastBlock: bigint; key: string } | undefined;

let busy = false;
let scanned = 0n;
if (args.once) {
  await scan(await client.getBlockNumber());
} else {
  watcher.watchBlockNumber({
    emitOnBegin: true,
    onBlockNumber: async (block) => {
      if (busy || block <= scanned) return;
      scanned = block;
      busy = true;
      try {
        const caughtUp = performance.now();
        await catchUp(block);
        logsMs = Math.round(performance.now() - caughtUp);
        if (block - discoveredAt >= rediscoverEvery) {
          await discover(block);
          discoveredAt = block;
          resyncedAt = block;
        } else if (live && block - resyncedAt >= resyncEvery) {
          await resync(refs, block);
          resyncedAt = block;
        }
        await settle(block);
        await scan(block);
      } catch (error) {
        console.error(`block=${block} scan failed: ${describe(error)}`);
      } finally {
        busy = false;
      }
    },
    onError: (error) => console.error(`block watch failed: ${describe(error)}`),
  });
}

async function discover(block: bigint): Promise<void> {
  refs = await discoverPools(client, config, discovery);
  if (submitMode === "validity") slots = await calibrateSlots(client, refs, await loadPools(client, refs, block), block);
  if (live) {
    position.clear();
    live.clear();
    logsThrough = block;
  }
  await resync(refs, block);
  const kinds = refs.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + 1 }), {});
  console.log(
    `chain=${args.chain} pools=${refs.length} ${JSON.stringify(kinds)} submit=${submitMode}:${submitUrl ? new URL(submitUrl).host : "rpc"} guarded=${slots.size} executor=${executor}${simulateOnly ? " (injected)" : ""} operator=${account.address}`,
  );
}

/** Reads `targets` at `block` into the local state, reporting how far the local copies had drifted. */
async function resync(targets: PoolRef[], block: bigint): Promise<void> {
  if (targets === refs) await refreshCostFloor(block);
  if (!live) return;
  const fresh = await loadPools(client, targets, block);
  const at = (block << 32n) | 0xffffffffn;
  const counts = { none: 0, fee: 0, state: 0 };
  for (const pool of fresh) {
    const key = pool.address.toLowerCase();
    if ((position.get(key) ?? -1n) >= at) continue;
    const local = live.get(key);
    if (local) counts[drift(local, pool)]++;
    live.set(key, pool);
    position.set(key, at);
  }
  if (targets === refs) {
    const keep = new Set(refs.map((r) => r.address.toLowerCase()));
    for (const key of live.keys()) if (!keep.has(key)) live.delete(key);
    if (counts.fee + counts.state > 0) console.log(`block=${block} resync drift state=${counts.state} fee=${counts.fee} of ${fresh.length}`);
  }
}

/** Applies every pool log after `logsThrough` up to `head`, in chain order. */
async function catchUp(head: bigint): Promise<void> {
  if (!live || head <= logsThrough) return;
  const factories = new Set(config.factories.map((f) => f.address.toLowerCase()));
  const stale = new Map<string, PoolRef>();
  for (let from = logsThrough + 1n; from <= head; from += BigInt(discovery.logChunk)) {
    const to = from + BigInt(discovery.logChunk) - 1n < head ? from + BigInt(discovery.logChunk) - 1n : head;
    const byAddress = new Map(refs.map((r) => [r.address.toLowerCase(), r]));
    const addresses = [...refs.map((r) => r.address), ...config.factories.map((f) => f.address)];
    const logs = await client.getLogs({ address: addresses, fromBlock: from, toBlock: to });
    const created = logs.flatMap((log) => {
      const pool = factories.has(log.address.toLowerCase()) ? createdPool(log) : undefined;
      return pool ? [pool] : [];
    });
    for (const log of logs) {
      if (log.blockNumber === null || log.logIndex === null) continue;
      const key = log.address.toLowerCase();
      const at = (log.blockNumber << 32n) | BigInt(log.logIndex);
      const pool = live.get(key);
      const ref = byAddress.get(key);
      if (!pool || !ref || at <= (position.get(key) ?? -1n)) continue;
      position.set(key, at);
      const next = applyLog(pool, log);
      if (next === "stale") stale.set(key, ref);
      else live.set(key, next);
    }
    if (created.length > 0) await admit(created, to);
    logsThrough = to;
  }
  if (stale.size > 0) await resync([...stale.values()], head);
}

/** Starts tracking newly created pools that close a cycle, reading their state at `block`, the last block whose
 * logs were fetched without them. */
async function admit(created: Address[], block: bigint): Promise<void> {
  if (!live) return;
  const admitted = await admitPools(client, config, refs, created);
  console.log(`block=${block} pools created=${created.length} admitted=${admitted.length}${admitted.map((r) => ` ${r.kind}:${r.address}`).join("")}`);
  if (admitted.length === 0) return;
  refs = [...refs, ...admitted];
  if (submitMode === "validity") {
    const calibrated = await calibrateSlots(client, admitted, await loadPools(client, admitted, block), block);
    slots = new Map([...slots, ...calibrated]);
  }
  await resync(admitted, block);
}

/** Ranks every cycle by its locally optimized profit, then sizes the best few against the real executor. */
async function scan(block: bigint): Promise<void> {
  const started = performance.now();
  let pools = live ? [...live.values()] : await loadPools(client, refs, block);
  let probed = probeAll(pools);
  if (live) {
    const suspects = new Map<string, PoolRef>();
    const byAddress = new Map(refs.map((r) => [r.address.toLowerCase(), r]));
    for (const { cycle } of probed.filter((c) => c.probe > 1)) {
      for (const edge of cycle.edges) {
        const ref = byAddress.get(edge.pool.address.toLowerCase());
        if (ref) suspects.set(ref.address.toLowerCase(), ref);
      }
    }
    if (suspects.size > 0) {
      await resync([...suspects.values()], block);
      pools = [...live.values()];
      probed = probeAll(pools);
    }
  }
  const closest = probed.reduce((best, c) => Math.max(best, c.probe), 0);
  const local = await Promise.all(
    probed
      .filter((c) => c.probe > 1)
      .map(async ({ cycle }) => ({ cycle, local: await localOptimum(cycle) })),
  );
  const ranked = local
    .filter((c) => c.local.profit > 0n && unprofitable.get(routeOf(c.cycle)) !== stateOf(c.cycle))
    .sort((x, y) => compare(y.local.profit, x.local.profit));
  const sized = await Promise.all(
    ranked.slice(0, maxSized).map(async (c) => {
      const legs = toLegs(c.cycle);
      return { ...c, legs, sized: await size(legs, c.local.amountIn, block) };
    }),
  );
  for (const { cycle, sized: result } of sized) {
    if (result.profit > 0n) unprofitable.delete(routeOf(cycle));
    else unprofitable.set(routeOf(cycle), stateOf(cycle));
  }
  trackGaps(sized, block);
  const best = sized.sort((x, y) => compare(y.sized.profit, x.sized.profit))[0];
  const ms = Math.round(performance.now() - started);
  console.log(
    `block=${block} pools=${pools.length} cycles=${probed.length} closestBps=${((closest - 1) * 10_000).toFixed(1)} candidates=${ranked.length} sized=${sized.length} logsMs=${logsMs} ms=${ms}`,
  );
  if (!best || best.sized.profit <= 0n) return;
  await submit(best.cycle, best.legs, best.sized, best.local.profit, block);
}

async function refreshCostFloor(block: bigint): Promise<void> {
  const header = await client.getBlock({ blockNumber: block });
  costFloor = typicalGas * (header.baseFeePerGas ?? 0n);
}

/** Records how long each gap whose on-chain sized profit exceeds `costFloor` stays open. The lifetime distribution is the evidence
 * for whether a searcher that is a few blocks late still finds work. */
function trackGaps(sized: { cycle: Cycle; sized: { profit: bigint } }[], block: bigint): void {
  const open = new Set<string>();
  for (const { cycle, sized: { profit } } of sized) {
    if (profit <= costFloor) continue;
    const key = routeOf(cycle);
    open.add(key);
    const gap = gaps.get(key);
    if (!gap) gaps.set(key, { opened: block, peak: profit });
    else if (profit > gap.peak) gap.peak = profit;
  }
  for (const [key, gap] of gaps) {
    if (open.has(key)) continue;
    console.log(`block=${block} gap closed route=${key} legs=${key.split(">").length} lived=${block - gap.opened} peak=${gap.peak}`);
    gaps.delete(key);
  }
}

function probeAll(pools: Pool[]) {
  return findCycles(pools, config.weth, 0).map((cycle) => ({ cycle, probe: probeReturn(cycle, Number(probeIn)) }));
}

function stateOf(cycle: Cycle): string {
  return JSON.stringify(cycle.edges.map((e) => e.pool), (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
}

function routeOf(cycle: Cycle): string {
  return cycle.edges.map((e) => `${e.pool.kind}:${e.pool.address.slice(0, 10)}`).join(">");
}

function localOptimum(cycle: Cycle) {
  return maximize((x) => BigInt(Math.floor(cycleOut(cycle, Number(x)) - Number(x))), minIn, maxIn, 40);
}

/** On-chain golden-section search within 4x either side of the local optimum. */
function size(legs: Leg[], center: bigint, block: bigint) {
  const lo = center / 4n > minIn ? center / 4n : minIn;
  const hi = center * 4n < maxIn ? center * 4n : maxIn;
  return maximize((amountIn) => simulateProfit(legs, amountIn, block), lo, hi, 12);
}

async function submit(
  cycle: Cycle,
  legs: Leg[],
  sized: { amountIn: bigint; profit: bigint },
  localProfit: bigint,
  block: bigint,
) {
  const lastBlock = block + deadlineBlocks;
  const route = routeOf(cycle);
  const key = `${route}@${sized.amountIn}`;
  if (pending?.key === key) return;
  const draft = encodeFunctionData({
    abi: executorAbi,
    functionName: "execute",
    args: [legs, sized.amountIn, sized.profit, lastBlock],
  });
  const [gas, latest] = await Promise.all([
    // A local account makes viem pre-fill gas from an estimate that drops stateOverride.
    client.estimateGas({ account: account.address, to: executor, data: draft, stateOverride, blockNumber: block }).catch((error: unknown) => {
      if (isRevert(error)) return error;
      throw error;
    }),
    client.getBlock({ blockNumber: block }),
  ]);
  if (typeof gas !== "bigint") {
    console.log(`block=${block} skip route=${route} amountIn=${sized.amountIn} reason=${describe(gas)}`);
    return;
  }
  const baseFee = latest.baseFeePerGas ?? (await client.getGasPrice());
  const [l1Fee, operatorFee] = await Promise.all([
    gasPriceOracle ? estimateL1Fee(client, { account, to: executor, data: draft, chain: config.chain }) : 0n,
    gasPriceOracle ? readOperatorFee(gasPriceOracle, gas) : 0n,
  ]);
  const baseCost = gas * baseFee + l1Fee + operatorFee;
  const surplus = sized.profit - baseCost - minNetProfit;
  if (surplus <= 0n) {
    console.log(`block=${block} skip route=${route} profit=${sized.profit} cost=${baseCost} margin=${minNetProfit}`);
    return;
  }
  const bid = (surplus * bidBps) / 10_000n / gas;
  const replacing = pending !== undefined && pending.lastBlock >= block;
  const priorityFee = replacing && pending && bid <= (pending.priorityFee * 11n) / 10n ? (pending.priorityFee * 11n) / 10n + 1n : bid;
  const minProfit = baseCost + gas * priorityFee + minNetProfit;
  if (minProfit > sized.profit) {
    console.log(`block=${block} skip route=${route}: outbidding own pending ${pending?.hash} costs more than the profit`);
    return;
  }
  console.log(
    `block=${block} opportunity route=${route} amountIn=${sized.amountIn} profit=${sized.profit} local=${localProfit} gas=${gas} l1Fee=${l1Fee} operatorFee=${operatorFee} priorityFee=${priorityFee} minProfit=${minProfit}`,
  );
  if (dryRun) return;

  const data = encodeFunctionData({
    abi: executorAbi,
    functionName: "execute",
    args: [legs, sized.amountIn, minProfit, lastBlock],
  });
  const nonce =
    replacing && pending ? pending.nonce : await client.getTransactionCount({ address: account.address, blockTag: "latest" });
  const raw = await account.signTransaction({
    chainId: config.chain.id,
    type: "eip1559",
    nonce,
    to: executor,
    data,
    value: 0n,
    gas: (gas * 13n) / 10n,
    maxPriorityFeePerGas: priorityFee,
    maxFeePerGas: baseFee * 2n + priorityFee,
  });
  try {
    const hash =
      validityUrl
        ? await sendValidityTransaction(
            validityUrl,
            raw,
            await statePredicates(client, slots, cycle.edges.map((e) => e.pool.address), block, lastBlock),
            timeout,
          )
        : await submitter.sendRawTransaction({ serializedTransaction: raw });
    pending = { hash, nonce, priorityFee, lastBlock, key };
    console.log(`block=${block} sent tx=${hash} nonce=${nonce} mode=${submitMode} lastBlock=${lastBlock}`);
  } catch (error) {
    console.error(`block=${block} submission failed: ${describe(error)}`);
  }
  if (args.once && pending) {
    try {
      const receipt = await client.waitForTransactionReceipt({ hash: pending.hash, timeout: 60_000 });
      console.log(`tx=${receipt.transactionHash} status=${receipt.status} gasUsed=${receipt.gasUsed}`);
    } catch (error) {
      if (!(error instanceof WaitForTransactionReceiptTimeoutError)) throw error;
      console.log(`tx=${pending.hash} not included within 60s; no fee paid`);
    }
  }
}

/** Clears the in-flight transaction once it has a receipt or its last allowed block has passed. */
async function settle(block: bigint): Promise<void> {
  const tx = pending;
  if (!tx) return;
  try {
    const receipt = await client.getTransactionReceipt({ hash: tx.hash });
    console.log(`tx=${tx.hash} status=${receipt.status} block=${receipt.blockNumber} gasUsed=${receipt.gasUsed}`);
    pending = undefined;
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
    if (block > tx.lastBlock) {
      console.log(`tx=${tx.hash} expired unincluded after block ${tx.lastBlock}; no fee paid`);
      pending = undefined;
    }
  }
}

async function readOperatorFee(oracle: Address, gas: bigint): Promise<bigint> {
  try {
    return await client.readContract({ address: oracle, abi: gasPriceOracleAbi, functionName: "getOperatorFee", args: [gas] });
  } catch (error) {
    if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError)) return 0n;
    throw error;
  }
}

/** Profit of `execute` at `block`, or -1 if the cycle reverts. Transport and rate-limit failures propagate. */
async function simulateProfit(legs: Leg[], amountIn: bigint, block: bigint): Promise<bigint> {
  const data = encodeFunctionData({ abi: executorAbi, functionName: "execute", args: [legs, amountIn, 0n, block + 1n] });
  try {
    const { data: result } = await client.call({ account, to: executor, data, blockNumber: block, stateOverride });
    if (!result) return -1n;
    return decodeFunctionResult({ abi: executorAbi, functionName: "execute", data: result });
  } catch (error) {
    if (error instanceof BaseError && error.walk((e) => e instanceof RawContractError || e instanceof ExecutionRevertedError)) {
      return -1n;
    }
    throw error;
  }
}

async function deployedExecutor(): Promise<{ executor: Address; stateOverride: StateOverride | undefined }> {
  const executor = getAddress(requireEnv("EXECUTOR"));
  const onchain = await client.readContract({ address: executor, abi: executorAbi, functionName: "operator" });
  if (getAddress(onchain) !== account.address) {
    throw new Error(`OPERATOR_KEY is ${account.address} but executor ${executor} expects ${onchain}`);
  }
  return { executor, stateOverride: undefined };
}

/** Runs the compiled executor at an unused address via eth_call state override, so the searcher can be measured
 * on a live chain before anything is deployed. Both immutable roles are written into the runtime code as the
 * operator. */
function injectedExecutor(operator: Address): { executor: Address; stateOverride: StateOverride } {
  const artifact: unknown = JSON.parse(
    readFileSync(new URL("../../out/TriArbExecutor.sol/TriArbExecutor.json", import.meta.url), "utf8"),
  );
  const deployed =
    typeof artifact === "object" && artifact !== null && "deployedBytecode" in artifact ? artifact.deployedBytecode : undefined;
  if (
    typeof deployed !== "object" ||
    deployed === null ||
    !("object" in deployed) ||
    typeof deployed.object !== "string" ||
    !isHex(deployed.object) ||
    !("immutableReferences" in deployed) ||
    typeof deployed.immutableReferences !== "object" ||
    deployed.immutableReferences === null
  ) {
    throw new Error("out/TriArbExecutor.sol/TriArbExecutor.json is not a forge artifact; run forge build");
  }
  const word = pad(operator, { size: 32 }).slice(2);
  let code = deployed.object.slice(2);
  for (const ranges of Object.values(deployed.immutableReferences)) {
    for (const range of Array.isArray(ranges) ? ranges : []) {
      const { start, length } = range as { start: unknown; length: unknown };
      if (typeof start !== "number" || length !== 32) throw new Error("unexpected immutable reference in artifact");
      code = code.slice(0, start * 2) + word + code.slice((start + 32) * 2);
    }
  }
  return {
    executor: "0x7121a2b17ec7a6b1aa0ebe0a3a7a0000000aaaaa",
    stateOverride: [{ address: "0x7121a2b17ec7a6b1aa0ebe0a3a7a0000000aaaaa", code: `0x${code}` }],
  };
}

function compare(a: bigint, b: bigint): number {
  return a > b ? 1 : a < b ? -1 : 0;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing required env ${name}`);
  return value;
}

function describe(error: unknown): string {
  return error instanceof BaseError ? error.shortMessage : error instanceof Error ? error.message : String(error);
}
