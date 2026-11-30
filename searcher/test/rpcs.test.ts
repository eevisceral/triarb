import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { createPublicClient } from "viem";
import { base } from "viem/chains";
import { roundRobin } from "../src/rpcs.ts";

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function node(reply: (id: number) => { status: number; body: unknown }): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      hits++;
      const { id } = JSON.parse(raw) as { id: number };
      const { status, body } = reply(id);
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
}

test("a rate-limited endpoint fails over to the next one", async () => {
  const limited = await node(() => ({ status: 429, body: { error: "Too Many Requests" } }));
  const healthy = await node((id) => ({ status: 200, body: { jsonrpc: "2.0", id, result: "0x10" } }));
  const client = createPublicClient({
    chain: base,
    transport: roundRobin([limited, healthy].map(({ url }) => ({ url, batchSize: 1 })), 2_000),
  });
  for (let i = 0; i < 4; i++) assert.equal(await client.getBlockNumber({ cacheTime: 0 }), 16n);
  assert.ok(limited.hits() >= 1, "rotation reached the limited endpoint");
  assert.ok(healthy.hits() >= 4);
});

test("a revert is returned without trying other endpoints", async () => {
  const reverting = await node((id) => ({
    status: 200,
    body: { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted", data: "0x" } },
  }));
  const other = await node((id) => ({ status: 200, body: { jsonrpc: "2.0", id, result: "0x" } }));
  const client = createPublicClient({
    chain: base,
    transport: roundRobin([reverting, other].map(({ url }) => ({ url, batchSize: 1 })), 2_000),
  });
  await assert.rejects(client.call({ to: "0x4200000000000000000000000000000000000006", data: "0x" }));
  assert.equal(other.hits(), 0);
});
