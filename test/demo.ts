import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandIn } from "./support/stand-in.js";

/** Runs the real command line program against the stand-in. Throwaway keys, an offline chain and no real money. */
const venice = await startStandIn();
const folder = mkdtempSync(join(tmpdir(), "pq402-venice-demo-"));
const keyFile = join(folder, "throwaway.key.json");
writeFileSync(keyFile, JSON.stringify([...venice.buyer.secretKey]), { mode: 0o600 });
Object.assign(process.env, { SOLANA_KEY_FILE: keyFile, SOLANA_RPC_URL: venice.chain.url, MAX_TOP_UP_USDC: "5", MAX_TOTAL_USDC: "5", SPENT_FILE: join(folder, "spent.json") });
process.argv[2] = "What is x402?";
const original = globalThis.fetch;
// The facilitator reaches the chain through its real local address.
globalThis.fetch = (input, init) => (String(input instanceof Request ? input.url : input).startsWith(venice.chain.url) ? original(input, init) : venice.fetch(input, init));
console.log("Offline demo. The answer comes from a stand-in, not from Venice.\n");
await import("../src/cli.js").then(({ done }) => done);
console.log(`\nRequests:  ${venice.state.requests.map(({ method, path, paid }) => `${method} ${path}${paid ? " (payment)" : ""}`).join("\n           ")}`);
console.log(`Received:  ${Number(await venice.received()) / 1e6} USDC, on the offline chain`);
await venice.chain.close();
rmSync(folder, { recursive: true, force: true });
