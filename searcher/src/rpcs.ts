import { custom, http, type Transport } from "viem";

/** Chainlist's privacy label. "yes" endpoints are excluded; unlabeled ones rank after labeled ones. */
type Tracking = "none" | "limited" | "unknown";
export type Endpoint = { url: string; tracking: Tracking; latencyMs: number; batchSize: number };

const chainlistUrl = "https://chainlist.org/rpcs.json";
const trackingRank: Record<Tracking, number> = { none: 0, limited: 1, unknown: 2 };
const maxLagMs = 1_000;
const probeConcurrency = 8;

/** Candidate HTTPS endpoints for `chainId` from Chainlist, minus tracking ones and any needing an API key. */
/** The list is fetched once at startup; a fetch is idempotent, so a transient connect failure is retried. */
async function fetchChainlist(timeoutMs: number, attempts = 3): Promise<Response> {
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(chainlistUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return response;
      last = new Error(`status ${response.status}`);
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`could not fetch ${chainlistUrl} after ${attempts} attempts; set RPC_URL instead`, { cause: last });
}

export async function chainlistEndpoints(chainId: number, timeoutMs: number): Promise<{ url: string; tracking: Tracking }[]> {
  const response = await fetchChainlist(timeoutMs);
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error(`${chainlistUrl} is not a chain list`);
  const chain: unknown = body.find((c: unknown) => typeof c === "object" && c !== null && "chainId" in c && c.chainId === chainId);
  const rpcs = typeof chain === "object" && chain !== null && "rpc" in chain && Array.isArray(chain.rpc) ? chain.rpc : [];
  const seen = new Set<string>();
  return rpcs.flatMap((entry: unknown): { url: string; tracking: Tracking }[] => {
    const url = typeof entry === "string" ? entry : typeof entry === "object" && entry !== null && "url" in entry ? entry.url : undefined;
    const label = typeof entry === "object" && entry !== null && "tracking" in entry ? entry.tracking : undefined;
    if (typeof url !== "string" || !url.startsWith("https://") || url.includes("${") || label === "yes") return [];
    try {
      new URL(url);
    } catch {
      return [];
    }
    if (seen.has(url)) return [];
    seen.add(url);
    return [{ url, tracking: label === "none" || label === "limited" ? label : "unknown" }];
  });
}

/** Probes every candidate for the calls the searcher depends on and returns the best `count`: correct chain, no
 * more than `maxLagMs` behind the freshest node (heads are compared at the moment each node answered), answering a
 * block-pinned read, then by tracking label and latency. */
export async function rankEndpoints(
  candidates: { url: string; tracking: Tracking }[],
  chainId: number,
  blockTimeMs: number,
  count: number,
  timeoutMs: number,
): Promise<Endpoint[]> {
  const healthy: (Awaited<ReturnType<typeof probe>> & { url: string; tracking: Tracking })[] = [];
  const queue = [...candidates];
  await Promise.all(
    Array.from({ length: probeConcurrency }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const result = await probe(c.url, chainId, timeoutMs);
        if (result) healthy.push({ ...c, ...result });
      }
    }),
  );
  const freshest = healthy.reduce<(typeof healthy)[number] | undefined>((best, p) => (!best || p.head > best.head ? p : best), undefined);
  if (!freshest) return [];
  const lagMs = (p: (typeof healthy)[number]) => Number(freshest.head - p.head) * blockTimeMs - (freshest.at - p.at);
  const fastest = healthy.reduce((min, p) => Math.min(min, p.latencyMs), Infinity);
  return healthy
    .filter((p) => lagMs(p) <= maxLagMs && p.latencyMs <= fastest * 3 + 50)
    .sort((a, b) => trackingRank[a.tracking] - trackingRank[b.tracking] || a.latencyMs - b.latencyMs)
    .slice(0, count)
    .map(({ url, tracking, latencyMs, batchSize }) => ({ url, tracking, latencyMs, batchSize }));
}

async function probe(url: string, chainId: number, timeoutMs: number) {
  try {
    const started = performance.now();
    const [id, head] = await Promise.all([rpc(url, "eth_chainId", [], timeoutMs), rpc(url, "eth_blockNumber", [], timeoutMs)]);
    const at = performance.now();
    if (typeof id !== "string" || Number(id) !== chainId || typeof head !== "string") return undefined;
    const pinned = `0x${(BigInt(head) - 1n).toString(16)}`;
    const code = await rpc(url, "eth_getCode", ["0x4200000000000000000000000000000000000006", pinned], timeoutMs);
    if (typeof code !== "string" || code.length <= 2) return undefined;
    const latencyMs = Math.round((performance.now() - started) / 2);
    const batchSize = (await batches(url, 10, timeoutMs)) ? 10 : (await batches(url, 3, timeoutMs)) ? 3 : 1;
    return { head: BigInt(head), at, latencyMs, batchSize };
  } catch {
    return undefined;
  }
}

async function rpc(url: string, method: string, params: unknown[], timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "result" in body ? body.result : undefined;
}

async function batches(url: string, size: number, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Array.from({ length: size }, (_, id) => ({ jsonrpc: "2.0", id, method: "eth_blockNumber", params: [] }))),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response.json();
    return Array.isArray(body) && body.length === size && body.every((r: unknown) => typeof r === "object" && r !== null && "result" in r);
  } catch {
    return false;
  }
}

/** Spreads requests across endpoints in turn. A request that fails for a node-specific reason (rate limit,
 * timeout, transport, a node that has not seen the pinned block) moves on to the next endpoint; a contract
 * revert does not, because every node would return it. */
export function roundRobin(endpoints: { url: string; batchSize: number }[], timeoutMs: number): Transport {
  if (endpoints.length === 0) throw new Error("no RPC endpoints");
  let next = 0;
  return (config) => {
    const nodes = endpoints.map(({ url, batchSize }) =>
      http(url, { batch: batchSize > 1 ? { batchSize } : false, timeout: timeoutMs, retryCount: 0 })({ ...config, retryCount: 0 }),
    );
    return custom(
      {
        async request(args) {
          const start = next++ % nodes.length;
          let last: unknown;
          for (let i = 0; i < nodes.length; i++) {
            const node = nodes[(start + i) % nodes.length];
            if (!node) continue;
            try {
              return await node.request(args);
            } catch (error) {
              if (isRevert(error)) throw error;
              last = error;
            }
          }
          throw last;
        },
      },
      { key: "roundRobin", name: "Round robin", retryCount: 3 },
    )(config);
  };
}

export function isRevert(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    if ("code" in current && current.code === 3) return true;
    const message = "details" in current && typeof current.details === "string" ? current.details : "";
    if (/revert/i.test(message)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}
