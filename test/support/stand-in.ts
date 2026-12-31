import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base58Decode } from "@pq402xyz/sdk";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { x402Facilitator } from "@x402/core/facilitator";
import { toFacilitatorSvmSigner } from "@x402/svm";
import { ExactSvmScheme } from "@x402/svm/exact/facilitator";
import { startSvmChain } from "./svm-chain.js";

/**
 * A local stand-in for Venice. The terms are the ones that its API gave on 2026-12-31, except for the fee payer, whose key only
 * Venice's side has. The sign-in rules and the answers follow its API description. The official @x402/svm facilitator checks and
 * settles each payment, on an offline Solana chain. It shows what we expect of Venice, not what Venice does.
 */
export const API = "https://api.venice.ai/api/v1";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const FIVE_MINUTES = 5 * 60_000;

export interface Offer { scheme: string; network: string; amount: string; asset: string; payTo: string; maxTimeoutSeconds: number; extra: Record<string, unknown> }
export const savedTerms = JSON.parse(readFileSync(new URL("../../fixtures/topup-402.body.json", import.meta.url), "utf8")) as { x402Version: number; accepts: Offer[] };

type AfterPayment = "credit" | "settle, then answer 402" | "settle, then lose the answer" | "lose the request" | "refuse with 400";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const decode = (value: string) => JSON.parse(Buffer.from(value, "base64").toString("utf8"));

export async function startStandIn(options: { usdc?: bigint } = {}) {
  const chain = await startSvmChain({ genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
  // Throwaway keys, made from the numbers 1 and 2.
  const sponsor = chain.createWallet(1);
  const buyer = chain.createWallet(2);
  const solana = savedTerms.accepts.find(({ network }) => network === SOLANA)!;
  chain.airdrop(sponsor.address, 1_000_000_000n);
  chain.createMint({ address: USDC, decimals: 6 });
  await chain.createTokenAccount(buyer.address, USDC, options.usdc ?? 20_000_000n);
  await chain.createTokenAccount(solana.payTo, USDC, 0n);
  const signer = toFacilitatorSvmSigner(await createKeyPairSignerFromBytes(sponsor.secretKey), { defaultRpcUrl: chain.url });
  const facilitator = new x402Facilitator().register(SOLANA, new ExactSvmScheme(signer));

  const state = {
    terms: { ...savedTerms, accepts: savedTerms.accepts.map((offer) => (offer.network === SOLANA ? { ...offer, extra: { ...offer.extra, feePayer: sponsor.address } } : offer)) },
    afterPayment: "credit" as AfterPayment,
    credit: new Map<string, number>(),
    /** Every request except those to the chain. */
    requests: [] as Array<{ method: string; path: string; paid: boolean; body: string; signIn: string | null }>,
    bodies: {} as Record<string, unknown>,
  };
  const settled = new Set<string>();
  const nonces = new Set<string>();

  /** Rebuilds the signed text from the fields, as Venice's description says. Returns the wallet or the refusal. */
  function wallet(header: string | null): string | Response {
    const refuse = (code: string) => json(401, { error: "The sign-in was refused", code: `X402_SIGN_IN_${code}` });
    if (!header) return json(402, { error: "Authentication required" });
    const proof = decode(header);
    const text = `${proof.domain} wants you to sign in with your Solana account:\n${proof.address}\n\n${proof.statement}\n\nURI: ${proof.uri}\nVersion: ${proof.version}\nChain ID: ${proof.chainId.split(":")[1]}\nNonce: ${proof.nonce}\nIssued At: ${proof.issuedAt}`;
    const age = Date.now() - Date.parse(proof.issuedAt);
    if (proof.domain !== "api.venice.ai" || new URL(proof.uri).origin !== "https://api.venice.ai") return refuse("DOMAIN");
    if (proof.version !== "1" || proof.type !== "ed25519" || proof.chainId !== SOLANA) return refuse("CHAIN");
    if (!(age >= -1_000 && age < FIVE_MINUTES)) return refuse("EXPIRED");
    if (!/^[0-9a-f]{32}$/.test(proof.nonce) || nonces.has(proof.nonce)) return refuse("NONCE_REUSED");
    if (!ed25519.verify(base58Decode(proof.signature), new TextEncoder().encode(text), base58Decode(proof.address))) return refuse("SIGNATURE");
    nonces.add(proof.nonce);
    return proof.address;
  }

  async function topUp(header: string | null): Promise<Response> {
    const terms = () => json(402, state.terms, { "payment-required": encode(state.terms) });
    if (!header) return terms();
    if (state.afterPayment === "lose the request") throw new TypeError("connection lost");
    if (state.afterPayment === "refuse with 400") return json(400, { error: "PAYMENT_VERIFICATION_FAILED", message: "refused" });
    const payment = decode(header);
    const asked = state.terms.accepts.find(({ network }) => network === SOLANA)!;
    const { isValid, invalidReason } = await facilitator.verify(payment, asked as never);
    if (!isValid) return json(400, { error: "PAYMENT_VERIFICATION_FAILED", message: String(invalidReason) });
    const result = await facilitator.settle(payment, asked as never);
    if (!result.success) return json(400, { error: "SETTLEMENT_FAILED", message: String(result.errorReason) });
    const payer = result.payer!;
    if (!settled.has(result.transaction)) state.credit.set(payer, (state.credit.get(payer) ?? 0) + Number(asked.amount) / 1e6);
    settled.add(result.transaction);
    if (state.afterPayment === "settle, then answer 402") return terms();
    if (state.afterPayment === "settle, then lose the answer") throw new TypeError("connection lost");
    const body = { success: true, data: { walletAddress: payer, amountCredited: Number(asked.amount) / 1e6, newBalance: state.credit.get(payer), paymentId: "payment_1" } };
    state.bodies.topUp200 = body;
    return json(200, body, { "payment-response": encode({ success: true, network: SOLANA, payer, transaction: result.transaction }) });
  }

  async function venice(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const payment = request.headers.get("payment-signature");
    const signIn = request.headers.get("sign-in-with-x");
    const body = await request.text();
    state.requests.push({ method: request.method, path: pathname.replace("/api/v1", ""), paid: payment !== null, body, signIn });
    if (request.method === "POST" && pathname === "/api/v1/x402/top-up") return topUp(payment);
    const who = wallet(signIn);
    if (who instanceof Response) return who;
    const credit = state.credit.get(who) ?? 0;
    if (request.method === "GET" && pathname.startsWith("/api/v1/x402/balance/")) {
      if (pathname.split("/").at(-1) !== who) return json(403, { error: "Another wallet" });
      const answer = { success: true, data: { walletAddress: who, balanceUsd: credit, canConsume: credit >= 0.1, minimumTopUpUsd: 5, suggestedTopUpUsd: 10 } };
      state.bodies.balance200 = answer;
      return json(200, answer);
    }
    if (request.method === "POST" && pathname === "/api/v1/chat/completions") {
      if (credit < 0.1) return json(402, { error: "Payment required", code: "PAYMENT_REQUIRED", reason: "insufficient_balance" });
      state.credit.set(who, credit - 0.00001);
      const { model } = JSON.parse(body);
      const answer = { id: "chatcmpl-1", object: "chat.completion", created: 1_798_700_000, model, choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", content: "A stand-in answer.", reasoning_content: null, tool_calls: [] } }], usage: { prompt_tokens: 27, completion_tokens: 5, total_tokens: 32 } };
      state.bodies.chat200 = answer;
      return json(200, answer, { "x-balance-remaining": String(credit - 0.00001) });
    }
    return json(404, { error: "Not found" });
  }

  return {
    chain, buyer, sponsor, state,
    payTo: solana.payTo,
    /** Knows Venice's address and the chain, and refuses everything else, so a test can't reach the internet. */
    fetch: (async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(chain.url)) return chain.fetch(input, init);
      if (new URL(url).origin !== new URL(API).origin) throw new TypeError(`${url} is not part of the test`);
      return venice(new Request(input, init));
    }) as typeof fetch,
    received: () => chain.tokenBalance(solana.payTo, USDC),
    payments: () => state.requests.filter(({ paid }) => paid).length,
    /** Changes the Solana offer. */
    offer(change: Partial<Offer>) {
      state.terms = { ...state.terms, accepts: state.terms.accepts.map((offer) => (offer.network === SOLANA ? { ...offer, ...change } : offer)) };
    },
  };
}
