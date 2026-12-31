# pq402-venice

Lets an AI agent buy answers from the [Venice API](https://docs.venice.ai) with USDC on Solana, under a limit that the agent can't raise. A Solana wallet pays and signs in, so there is no API key and no account.

This is an independent community project. It isn't made or endorsed by Venice AI.

**Read this first.** It has been used with real money once. On 2026-12-31 it topped up Venice with 5 USDC on Solana Mainnet, Venice credited the balance, and one question was paid from it. Everything else, including every failure below, was tested only against a local stand-in for Venice and an offline Solana chain. [`@pq402xyz/sdk`](https://www.npmjs.com/package/@pq402xyz/sdk) is beta software without an independent security audit. The payments are ordinary Ed25519 transactions, and nothing about them is post-quantum.

## Try it without money

```bash
npm install
npm run demo
npm test
```

The demo runs the real command line program with throwaway keys. Its answer comes from the stand-in, not from Venice.

## Use it

You need a new Solana wallet that holds only what you can lose, at least 5 USDC in it, and a Mainnet RPC server. The wallet needs no SOL, because the fee payer in Venice's terms pays the network fee.

```bash
export SOLANA_KEY_FILE=/safe/place/agent.key.json   # as solana-keygen writes it
export SOLANA_RPC_URL=https://your-rpc.example
export MAX_TOP_UP_USDC=5      # for one top-up
export MAX_TOTAL_USDC=5       # for all of them together
export SPENT_FILE=/safe/place/spent.json
npm run ask -- "What is x402?"
```

**This spends real money.** Venice's smallest top-up is 5 USDC. It becomes a prepaid balance at Venice, from which each answer is paid. We found no documented way to get it back. `VENICE_MODEL` chooses the model.

One run does this:

1. Signs in and reads the balance.
2. Tops up once, only if Venice says that the balance isn't enough.
3. Reads the balance again and asks one question.

In your own agent, give the model only the tool:

```ts
import { askVeniceTool, createVeniceBuyer } from "./src/venice.js";

const buyer = createVeniceBuyer({ secretKey, rpc, maxTopUp: 5_000_000n, maxTotal: 5_000_000n, spentFile: "/safe/place/spent.json", model });
export const tool = askVeniceTool(buyer); // the model chooses the question and nothing else
```

## What it refuses to pay

| Terms | Result |
|---|---|
| Above `maxTopUp`, or above what is left of `maxTotal` | Nothing is signed |
| To another receiver than the one Venice's API gave on 2026-12-31 | Nothing is signed |
| In another token, on another network or with another scheme | Nothing is signed |
| A second top-up in the same run | Nothing is requested |
| Any top-up while an earlier one is unclear | Nothing is requested |

If Venice changes its receiver, check the new address with Venice and set `payTo`.

## When the result is unclear

The signed payment is saved in the spent file before it is sent. Only Venice's confirmation of the credit closes the entry. If the answer is lost, or Venice answers with an error, the entry stays `sent` and blocks every new top-up, also after a restart. A person then decides:

- **Look at the wallet's latest transactions and its Venice balance.** If the credit is there, write `"status": "credited"` in the entry.
- **Within a minute or two, `npm run ask -- --resend`** sends the same signed transaction again. Solana runs it once at the most.
- **If no transfer is on the chain a few minutes later,** the payment has expired. Write `"status": "not-paid"`, and it stops counting.

After a crash, `spent.json.lock` can stay behind and also blocks payments. Delete it if no other run is active.

## What the limit can't do

- **This program applies it, not the blockchain or Venice.** Whoever has the key can pay without it. An agent that can read the key file, change these settings or edit the spent file can get around it. The money in the wallet is the only hard ceiling.
- **It limits top-ups, not single answers.** Answers are paid from the balance at Venice, and `maxCompletionTokens` keeps each one short.
- **It covers one spent file.** Two files are two limits.
- **Only chat was built.** Venice's video routes don't take a wallet sign-in.

## Permissions and data

It reads the key file, writes the spent file, and talks to `api.venice.ai` and your RPC server. Your questions go to Venice, together with the wallet's address. The spent file has mode 0600 and holds the signed payments, but not the key.

## How it was tested

29 tests, offline. The terms are a saved answer of Venice's API, with a throwaway fee payer. Venice's side is a stand-in written from its API description, and the official `@x402/svm` facilitator settles each payment on LiteSVM. So the tests show that this follows the published formats. Against Venice's own server there was one run, on 2026-12-31: sign-in, one top-up of 5 USDC on Solana Mainnet, and one question. A lost answer, `--resend` and refused terms were never tried there.

MIT license.
