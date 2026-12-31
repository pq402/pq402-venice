import { readFileSync } from "node:fs";
import { createVeniceBuyer } from "./venice.js";

/** Real money. The limits come from the person who starts it, and the question is all that an agent adds. */
const { SOLANA_KEY_FILE, SOLANA_RPC_URL, MAX_TOP_UP_USDC, MAX_TOTAL_USDC, SPENT_FILE = "spent.json", VENICE_MODEL = "nvidia-nemotron-3-nano-30b-a3b" } = process.env;

function usdc(name: string, text: string | undefined): bigint {
  const [, whole, rest = ""] = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(text ?? "") ?? [];
  if (whole === undefined) throw new Error(`Set ${name} to an amount in USDC, such as 5`);
  return BigInt(whole + rest.padEnd(6, "0"));
}

async function main(argument: string | undefined) {
  if (!argument) throw new Error('Usage: npm run ask -- "your question", or npm run ask -- --resend');
  if (!SOLANA_KEY_FILE || !SOLANA_RPC_URL) throw new Error("Set SOLANA_KEY_FILE and SOLANA_RPC_URL");
  const buyer = createVeniceBuyer({
    secretKey: Uint8Array.from(JSON.parse(readFileSync(SOLANA_KEY_FILE, "utf8")) as number[]),
    rpc: SOLANA_RPC_URL,
    maxTopUp: usdc("MAX_TOP_UP_USDC", MAX_TOP_UP_USDC),
    maxTotal: usdc("MAX_TOTAL_USDC", MAX_TOTAL_USDC),
    spentFile: SPENT_FILE,
    model: VENICE_MODEL,
  });
  console.log(`Wallet:    ${buyer.address}`);
  if (argument === "--resend") {
    await buyer.resend();
    return console.log("Venice has credited the earlier top-up.");
  }
  const { answer, balanceUsd, toppedUp } = await buyer.ask(argument);
  console.log(`Topped up: ${Number(toppedUp) / 1e6} USDC`);
  console.log(`Balance:   ${balanceUsd ?? "unknown"} USD`);
  console.log(`Answer:    ${answer}`);
}

export const done = main(process.argv[2]).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
