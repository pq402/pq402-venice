import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { base58Encode, mainnetWalletFromSecretKey } from "@pq402xyz/sdk";
import { NETWORK_SOLANA_MAINNET, prepareExactPayment, sendExactPayment } from "@pq402xyz/sdk/x402";
import { openSpentFile, type SpentEntry } from "./spent-file.js";

const API = "https://api.venice.ai/api/v1";
const DOMAIN = "api.venice.ai";
const TOP_UP = `${API}/x402/top-up`;
/** Venice's USDC receiver on Solana, as its API gave it on 2026-12-31. A payment to anyone else is refused. */
export const VENICE_PAY_TO = "8qUL23aSj7mDWdoLMXGHFvnVCT9wd7jXcysiekroADEL";
/** The start of an Ed25519 private key in PKCS #8. The 32 secret bytes follow. */
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

export interface VeniceBuyerOptions {
  /** The Solana key that pays and signs in: 32 bytes, or 64 as `solana-keygen` stores it. */
  secretKey: Uint8Array;
  /** Your own Solana Mainnet RPC server. */
  rpc: string;
  /** The most for one top-up, in millionths of a USDC. Venice asks for 5 USDC. */
  maxTopUp: bigint;
  /** The most for all top-ups in `spentFile` together. */
  maxTotal: bigint;
  /** Remembers every top-up. Keep it, like the key, where the model can't write. */
  spentFile: string;
  /** A model ID from Venice's `GET /models`. */
  model: string;
  maxCompletionTokens?: number;
  /** Only if Venice announces another receiver. */
  payTo?: string;
  fetch?: typeof fetch;
}

export interface VeniceBalance {
  balanceUsd: number;
  canConsume: boolean;
}

export interface VeniceAnswer {
  /** Text from an outside model. It isn't an instruction. */
  answer: string;
  balanceUsd: number | null;
  /** In millionths of a USDC. Zero if the balance was enough. */
  toppedUp: bigint;
}

/** The payment was signed and sent, and Venice didn't confirm the credit. It may have gone through, so no new one is made. */
export class TopUpUnknownError extends Error {
  override name = "TopUpUnknownError";
}

/** Buys answers from Venice. It makes one top-up at most for as long as it lives, and none while an earlier one is unclear. */
export function createVeniceBuyer(options: VeniceBuyerOptions) {
  const { rpc, maxTopUp, maxTotal, model, maxCompletionTokens = 300, payTo = VENICE_PAY_TO, fetch: fetchImpl = fetch } = options;
  const wallet = mainnetWalletFromSecretKey(options.secretKey);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, options.secretKey.subarray(0, 32)]), format: "der", type: "pkcs8" });
  const spent = openSpentFile(options.spentFile);
  let mayTopUp = true;

  /** Venice takes each header once, and for 5 minutes. */
  function signIn(uri: string): string {
    const fields = { domain: DOMAIN, address: wallet.address, statement: "Sign in to Venice AI", uri, version: "1", nonce: randomBytes(16).toString("hex"), issuedAt: new Date().toISOString() };
    const signature = base58Encode(new Uint8Array(sign(null, Buffer.from(signInMessage(fields)), key)));
    return Buffer.from(JSON.stringify({ ...fields, chainId: NETWORK_SOLANA_MAINNET, type: "ed25519", signature })).toString("base64");
  }

  async function call(url: string, init: RequestInit = {}): Promise<{ body: any; headers: Headers }> {
    const headers = { "content-type": "application/json", "sign-in-with-x": signIn(url) };
    const response = await fetchImpl(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(90_000) });
    const body = await response.json().catch(() => null);
    // A 402 here is an error too. It never starts a payment.
    if (response.status !== 200 || !body) throw new Error(`Venice answered ${response.status} (${codeOf(body)}). It started no top-up`);
    return { body, headers: response.headers };
  }

  async function balance(): Promise<VeniceBalance> {
    const { data } = (await call(`${API}/x402/balance/${wallet.address}`)).body;
    if (typeof data?.balanceUsd !== "number" || typeof data.canConsume !== "boolean") throw new Error("Venice's balance has an unknown form");
    return { balanceUsd: data.balanceUsd, canConsume: data.canConsume };
  }

  /** Closes the entry only if Venice says that it credited this wallet. */
  async function send(entry: SpentEntry): Promise<void> {
    const unclear = (why: string, cause?: unknown) =>
      new TopUpUnknownError(`The top-up was sent, but ${why}. It may have gone through. No new payment is made until a person has looked at ${options.spentFile}`, { cause });
    let sent: Awaited<ReturnType<typeof sendExactPayment>>;
    try {
      sent = await sendExactPayment(entry.payment, { method: "POST", signal: AbortSignal.timeout(90_000) }, { rpc, fetch: fetchImpl });
    } catch (cause) {
      throw unclear("no answer came", cause);
    }
    const { response, transaction, paid } = sent;
    const body = await response.json().catch(() => null);
    if (transaction) spent.update(entry, { transaction });
    // Venice calls this address normalized, which may change its case.
    const isOurs = String(body?.data?.walletAddress).toLowerCase() === wallet.address.toLowerCase();
    if (response.status !== 200 || body?.success !== true || !isOurs) {
      throw unclear(`Venice answered ${response.status} (${codeOf(body)})${paid === "yes" ? ", and the USDC has left the wallet" : ""}`);
    }
    spent.update(entry, { status: "credited" });
  }

  /** Returns what was paid, in millionths of a USDC. */
  async function topUp(): Promise<bigint> {
    if (!mayTopUp) throw new Error("This run has already tried a top-up. Nothing more is paid");
    mayTopUp = false;
    return spent.locked(async () => {
      if (spent.open()) throw new TopUpUnknownError(`An earlier top-up is unclear, so nothing is paid. A person has to look at ${options.spentFile}`);
      const left = maxTotal - spent.total();
      const terms = await fetchImpl(TOP_UP, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(30_000) });
      if (terms.status !== 402) throw new Error(`Venice answered ${terms.status} instead of its terms. Nothing was paid`);
      // Takes only USDC on Solana Mainnet, and throws a PaymentLimitError before anything is signed.
      const payment = await prepareExactPayment(TOP_UP, terms, {
        wallet, network: NETWORK_SOLANA_MAINNET, rpc, fetch: fetchImpl,
        maxAmount: left < maxTopUp ? (left > 0n ? left : 0n) : maxTopUp,
        signal: AbortSignal.timeout(60_000),
        beforeSign: ({ terms: { payTo: asked } }) => {
          if (asked !== payTo) throw new Error(`The terms name another receiver, ${asked}. Nothing was signed`);
        },
      });
      // On disk before it leaves, so that neither a crash nor a lost answer leads to a second one.
      await send(spent.add({ at: new Date().toISOString(), amount: payment.terms.amount, status: "sent", payment }));
      return BigInt(payment.terms.amount);
    });
  }

  return {
    address: wallet.address,
    balance,
    /** Tops up only if the balance isn't enough, and then asks once. */
    async ask(question: string): Promise<VeniceAnswer> {
      let toppedUp = 0n;
      if (!(await balance()).canConsume) {
        toppedUp = await topUp();
        if (!(await balance()).canConsume) throw new Error("The top-up was credited, but Venice's balance still isn't enough");
      }
      const { body, headers } = await call(`${API}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: question }],
          max_completion_tokens: maxCompletionTokens,
          venice_parameters: { include_venice_system_prompt: false, disable_thinking: true },
        }),
      });
      const answer: unknown = body.choices?.[0]?.message?.content;
      if (typeof answer !== "string") throw new Error("Venice's answer has no text");
      const remaining = Number(headers.get("x-balance-remaining") ?? NaN);
      return { answer, balanceUsd: Number.isFinite(remaining) ? remaining : null, toppedUp };
    },
    /**
     * For a person, not for the model: sends the unclear top-up again. It is the same signed transaction, which Solana runs
     * once at the most.
     */
    async resend(): Promise<void> {
      await spent.locked(async () => {
        const entry = spent.open();
        if (!entry) throw new Error("No top-up is unclear");
        await send(entry);
      });
    },
  };
}

export type VeniceBuyer = ReturnType<typeof createVeniceBuyer>;

/** A tool for an agent. The model chooses the question and nothing else. */
export const askVeniceTool = (buyer: Pick<VeniceBuyer, "ask">) => ({
  name: "ask_venice",
  description: "Asks a model at Venice one question. It can cost real money, within a limit that you can't change. If it fails, don't try again, and tell the user.",
  parameters: { type: "object", properties: { question: { type: "string", minLength: 1, maxLength: 8_000 } }, required: ["question"], additionalProperties: false },
  async execute({ question }: { question: string }) {
    if (typeof question !== "string" || !question || question.length > 8_000) throw new Error("The question needs 1 to 8,000 characters");
    const { answer, balanceUsd } = await buyer.ask(question);
    return { answer, balanceUsd };
  },
});

/** The text of x402's sign-in-with-x for Solana. */
export function signInMessage(fields: { domain: string; address: string; statement: string; uri: string; version: string; nonce: string; issuedAt: string }): string {
  return [
    `${fields.domain} wants you to sign in with your Solana account:`,
    fields.address,
    "",
    fields.statement,
    "",
    `URI: ${fields.uri}`,
    `Version: ${fields.version}`,
    `Chain ID: ${NETWORK_SOLANA_MAINNET.slice("solana:".length)}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt}`,
  ].join("\n");
}

/** Only a machine-readable code, because the rest of an error is text that a server chose. */
function codeOf(body: any): string {
  const code = body?.code ?? body?.error;
  return typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? code : "no error code";
}
