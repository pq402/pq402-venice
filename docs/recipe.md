# Fund a Venice agent from Solana, and never pay twice

An agent can use the Venice API with a wallet instead of an API key. Venice's guides show this with USDC on Base. This recipe does it with a Solana wallet, and deals with the hard case: a payment was sent, and no answer came.

**Before you start:** this has been used with real money once. On 2026-12-31 one top-up of 5 USDC on Solana Mainnet was credited by Venice. The failures below were tested only offline. The `@pq402xyz/sdk` package is beta and unaudited. The payments are ordinary Ed25519 transactions. This recipe is independent and not endorsed by Venice AI.

## 1. Read the terms

An empty request costs nothing and needs no wallet:

```bash
curl -X POST https://api.venice.ai/api/v1/x402/top-up
```

The answer is a 402 with one offer for each network. This was the Solana one on 2026-12-31:

```json
{
  "scheme": "exact",
  "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "amount": "5000000",
  "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "payTo": "8qUL23aSj7mDWdoLMXGHFvnVCT9wd7jXcysiekroADEL",
  "maxTimeoutSeconds": 300,
  "extra": { "name": "USD Coin", "version": "2", "feePayer": "BFK9TLC3edb13K6v4YyH3DwPb5DSUpkWvb7XnqCL9b4F" }
}
```

USDC has six decimals, so this is 5 USDC. The `feePayer` pays the network fee, so your wallet needs no SOL. A plain transfer to `payTo` is not credited. The payment has to go through this endpoint.

## 2. Sign in with a Solana key

Balance and chat need a `SIGN-IN-WITH-X` header, signed anew for each request. The signed text is:

```text
api.venice.ai wants you to sign in with your Solana account:
<wallet address>

Sign in to Venice AI

URI: <URL of the request>
Version: 1
Chain ID: 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp
Nonce: <32 random hex characters>
Issued At: <time in ISO 8601>
```

Sign it with Ed25519. The header is the base64 of a JSON object with the same fields, `"type": "ed25519"` and the signature in base58. Two details are easy to miss: `chainId` in the JSON has the prefix `solana:`, and the `Chain ID` line doesn't. The text has no line break at the end.

## 3. Check the terms before you sign

`prepareExactPayment` signs and sends nothing. It takes only the token and network you name, and throws if the price is above `maxAmount`:

```ts
const terms = await fetch(TOP_UP, { method: "POST" });
const payment = await prepareExactPayment(TOP_UP, terms, {
  wallet, rpc, network: NETWORK_SOLANA_MAINNET, maxAmount: 5_000_000n,
  beforeSign: ({ terms }) => {
    if (terms.payTo !== VENICE_PAY_TO) throw new Error("Another receiver. Nothing was signed");
  },
});
```

The limit belongs in your code, not in the prompt. Give the model a tool that takes a question and nothing else.

## 4. Save the payment, then send it

Between sending and hearing back, a payment is neither made nor failed. If the agent simply tries again, it may pay twice. So write it down first:

```ts
save({ status: "sent", payment }); // on disk before it leaves
const { response } = await sendExactPayment(payment, { method: "POST" }, { rpc });
if (response.status === 200 && (await response.json()).success) save({ status: "credited", payment });
```

At the next start, an entry that is still `sent` blocks every new top-up. That covers a lost answer, a crash and a server that answers 402 again. A person can send the saved payment once more. It is the same transaction, so Solana runs it once at the most.

## 5. Ask

With at least 0.10 USD of balance, chat is a normal request:

```ts
const url = "https://api.venice.ai/api/v1/chat/completions";
const response = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", "sign-in-with-x": signIn(url) },
  body: JSON.stringify({ model, messages: [{ role: "user", content: question }], max_completion_tokens: 300 }),
});
```

A 402 here means that the balance is too low. Report it, and don't let it start a payment by itself. Take the model ID from `GET /models`.

## The whole program

[`src/venice.ts`](../src/venice.ts) and [`src/spent-file.ts`](../src/spent-file.ts) have all of this, with tests for each failure above. `npm run demo` runs it offline.

The limit is applied by your program, not by Solana or Venice. Use a wallet of its own, with no more in it than you can lose.
