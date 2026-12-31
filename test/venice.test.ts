import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaymentLimitError } from "@pq402xyz/sdk";
import { isExactOffer } from "@pq402xyz/sdk/x402";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askVeniceTool, createVeniceBuyer, signInMessage, TopUpUnknownError, VENICE_PAY_TO, type VeniceBuyerOptions } from "../src/venice.js";
import { API, savedTerms, SOLANA, startStandIn, USDC } from "./support/stand-in.js";

const FIVE = 5_000_000n;
let venice: Awaited<ReturnType<typeof startStandIn>>;
let folder: string;
let spentFile: string;

beforeEach(async () => {
  venice = await startStandIn();
  folder = mkdtempSync(join(tmpdir(), "pq402-venice-"));
  spentFile = join(folder, "spent.json");
});
afterEach(async () => {
  rmSync(folder, { recursive: true, force: true });
  await venice.chain.close();
});

/** Each buyer is a new run of the program with the same file. */
const buyer = (change: Partial<VeniceBuyerOptions> = {}) =>
  createVeniceBuyer({ secretKey: venice.buyer.secretKey, rpc: venice.chain.url, maxTopUp: FIVE, maxTotal: 2n * FIVE, spentFile, model: "a-model", fetch: venice.fetch, ...change });
const entries = () => (existsSync(spentFile) ? (JSON.parse(readFileSync(spentFile, "utf8")) as Array<{ status: string; amount: string }>) : []);
const nothingPaid = async () => {
  expect(venice.payments()).toBe(0);
  expect(await venice.received()).toBe(0n);
  expect(entries()).toEqual([]);
};

describe("the saved terms of Venice", () => {
  it("have a Solana offer that the SDK accepts, and the header says the same as the body", () => {
    const offer = savedTerms.accepts.find(({ network }) => network === SOLANA);
    expect(savedTerms.x402Version).toBe(2);
    expect(isExactOffer(offer, SOLANA, USDC)).toBe(true);
    expect(offer).toMatchObject({ amount: "5000000", payTo: VENICE_PAY_TO });
    const headers = readFileSync(new URL("../fixtures/topup-402.headers.txt", import.meta.url), "utf8");
    const header = JSON.parse(Buffer.from(/^payment-required: (.*)$/im.exec(headers)![1]!, "base64").toString());
    expect(header).toEqual({ x402Version: savedTerms.x402Version, accepts: savedTerms.accepts });
  });
});

describe("a normal run", () => {
  it("tops up once, signs in, reads the balance and gets one answer", async () => {
    const result = await buyer().ask("What is x402?");
    expect(result).toEqual({ answer: "A stand-in answer.", balanceUsd: 4.99999, toppedUp: FIVE });
    expect(await venice.received()).toBe(FIVE);
    expect(venice.state.requests.map(({ method, path, paid }) => `${method} ${path}${paid ? " with payment" : ""}`)).toEqual([
      `GET /x402/balance/${venice.buyer.address}`, "POST /x402/top-up", "POST /x402/top-up with payment", `GET /x402/balance/${venice.buyer.address}`, "POST /chat/completions",
    ]);
    // The buyer holds no SOL. The fee payer in Venice's terms pays the network fee.
    expect(venice.chain.balance(venice.buyer.address)).toBe(0n);
    expect(entries()).toMatchObject([{ status: "credited", amount: "5000000" }]);
    expect(statSync(spentFile).mode & 0o777).toBe(0o600);
  });

  it("pays nothing while the balance is enough, also in a new run", async () => {
    await buyer().ask("One?");
    expect((await buyer().ask("Two?")).toppedUp).toBe(0n);
    expect(await venice.received()).toBe(FIVE);
  });

  it("signs in with a new header for each request", async () => {
    await buyer().ask("One?");
    const headers = venice.state.requests.flatMap(({ signIn }) => signIn ?? []);
    expect(headers).toHaveLength(3);
    expect(new Set(headers).size).toBe(3);
    // The stand-in refuses a used one, as Venice says it does.
    const again = await venice.fetch(`${API}/x402/balance/${venice.buyer.address}`, { headers: { "sign-in-with-x": headers[0]! } });
    expect(again.status).toBe(401);
  });

  it("uses the text of the x402 specification for the sign-in", () => {
    const text = signInMessage({ domain: "api.example.com", address: "BSmWDgE9ex6dZYbiTsJGcwMEgFp8q4aWh92hdErQPeVW", statement: "Sign in to access premium data", uri: "https://api.example.com/premium-data", version: "1", nonce: "a1b2c3d4e5f67890a1b2c3d4e5f67890", issuedAt: "2024-01-15T10:30:00.000Z" });
    expect(text).toBe("api.example.com wants you to sign in with your Solana account:\nBSmWDgE9ex6dZYbiTsJGcwMEgFp8q4aWh92hdErQPeVW\n\nSign in to access premium data\n\nURI: https://api.example.com/premium-data\nVersion: 1\nChain ID: 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp\nNonce: a1b2c3d4e5f67890a1b2c3d4e5f67890\nIssued At: 2024-01-15T10:30:00.000Z");
  });
});

describe("the limits", () => {
  it("signs nothing above the limit for one top-up", async () => {
    await expect(buyer({ maxTopUp: FIVE - 1n }).ask("?")).rejects.toThrow(PaymentLimitError);
    await nothingPaid();
  });

  it("signs nothing if Venice raises its price above the limit", async () => {
    venice.offer({ amount: "5000001" });
    await expect(buyer().ask("?")).rejects.toThrow(PaymentLimitError);
    await nothingPaid();
  });

  it("keeps the limit for all top-ups across runs", async () => {
    for (let run = 0; run < 2; run += 1) {
      await buyer().ask("?");
      venice.state.credit.clear(); // all used up
    }
    await expect(buyer().ask("?")).rejects.toThrow(PaymentLimitError);
    expect(await venice.received()).toBe(2n * FIVE);
  });

  it("makes one top-up at most in one run", async () => {
    const one = buyer({ maxTotal: 100n * FIVE });
    await one.ask("?");
    venice.state.credit.clear();
    await expect(one.ask("?")).rejects.toThrow("already tried a top-up");
    expect(await venice.received()).toBe(FIVE);
  });

  it("makes one top-up if two questions come at once", async () => {
    const one = buyer();
    const results = await Promise.allSettled([one.ask("A?"), one.ask("B?"), buyer().ask("C?")]);
    expect(results.filter(({ status }) => status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(await venice.received()).toBe(FIVE);
  });

  it("gives the model no way to change them", async () => {
    const tool = askVeniceTool(buyer({ maxTopUp: 1n }));
    expect(Object.keys(tool.parameters.properties)).toEqual(["question"]);
    await expect(tool.execute({ question: "?", maxTopUp: FIVE, maxTotal: FIVE } as never)).rejects.toThrow(PaymentLimitError);
    await nothingPaid();
  });

  it("pays nothing if the file is damaged or locked", async () => {
    writeFileSync(spentFile, "{");
    await expect(buyer().ask("?")).rejects.toThrow();
    writeFileSync(spentFile, "[]");
    writeFileSync(`${spentFile}.lock`, "");
    await expect(buyer().ask("?")).rejects.toThrow("Can't lock");
    expect(venice.payments()).toBe(0);
  });
});

describe("wrong terms", () => {
  it.each([
    ["another receiver", { payTo: "BFK9TLC3edb13K6v4YyH3DwPb5DSUpkWvb7XnqCL9b4F" }, "name another receiver"],
    ["another token", { asset: "So11111111111111111111111111111111111111112" }, "no offer"],
    ["another network", { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }, "no offer"],
    ["another scheme", { scheme: "upto" }, "no offer"],
    ["no fee payer", { extra: {} }, "no offer"],
  ])("signs nothing for %s", async (_name, change, message) => {
    venice.offer(change);
    await expect(buyer().ask("?")).rejects.toThrow(message);
    await nothingPaid();
  });

  it("signs nothing if only the offer on Base is left", async () => {
    venice.state.terms = { ...venice.state.terms, accepts: venice.state.terms.accepts.filter(({ network }) => network.startsWith("eip155:")) };
    await expect(buyer().ask("?")).rejects.toThrow("no offer");
    await nothingPaid();
  });

  it("signs nothing if the RPC server is on another network", async () => {
    venice.chain.onCall("getGenesisHash", () => "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    await expect(buyer().ask("?")).rejects.toThrow("not on solana:");
    await nothingPaid();
  });
});

describe("after a payment was sent", () => {
  it.each([
    ["the server still answers 402", "settle, then answer 402", FIVE],
    ["the answer is lost after the transfer", "settle, then lose the answer", FIVE],
    ["the request is lost before the transfer", "lose the request", 0n],
    ["the server refuses it", "refuse with 400", 0n],
  ] as const)("never makes a second one if %s", async (_name, afterPayment, moved) => {
    venice.state.afterPayment = afterPayment;
    const first = buyer();
    await expect(first.ask("?")).rejects.toThrow(TopUpUnknownError);
    venice.state.afterPayment = "credit";
    venice.state.credit.clear(); // the credit never shows up
    await expect(first.ask("?")).rejects.toThrow("already tried a top-up");
    // A restart changes nothing.
    for (let run = 0; run < 3; run += 1) await expect(buyer({ maxTotal: 100n * FIVE }).ask("?")).rejects.toThrow(TopUpUnknownError);
    expect(venice.payments()).toBe(1);
    expect(await venice.received()).toBe(moved);
    expect(entries()).toMatchObject([{ status: "sent" }]);
  });

  it("has the payment on disk before it leaves", async () => {
    let seen: unknown;
    const watching: typeof fetch = (input, init) => {
      if (new Headers(init?.headers).has("payment-signature")) seen = entries()[0]?.status;
      return venice.fetch(input, init);
    };
    await buyer({ fetch: watching }).ask("?");
    expect(seen).toBe("sent");
  });

  it("sends nothing if the file can't be written", async () => {
    await expect(buyer({ spentFile: join(folder, "missing", "spent.json") }).ask("?")).rejects.toThrow("Can't lock");
    expect(venice.payments()).toBe(0);
  });

  it("lets a person send the same payment again if it never arrived", async () => {
    venice.state.afterPayment = "lose the request";
    await expect(buyer().ask("?")).rejects.toThrow(TopUpUnknownError);
    venice.state.afterPayment = "credit";
    await buyer().resend();
    expect(await venice.received()).toBe(FIVE);
    expect(entries()).toMatchObject([{ status: "credited" }]);
    expect((await buyer().ask("?")).toppedUp).toBe(0n);
  });

  it("moves the money once if a person sends a payment again that has landed", async () => {
    venice.state.afterPayment = "settle, then lose the answer";
    await expect(buyer().ask("?")).rejects.toThrow(TopUpUnknownError);
    venice.state.afterPayment = "credit";
    // The official facilitator refuses it, so the entry stays unclear, although the money has moved.
    await expect(buyer().resend()).rejects.toThrow("400 (PAYMENT_VERIFICATION_FAILED)");
    expect(await venice.received()).toBe(FIVE);
    expect(entries()).toMatchObject([{ status: "sent" }]);
  });

  it("counts a payment no longer if a person marks it as not paid", async () => {
    venice.state.afterPayment = "lose the request";
    await expect(buyer({ maxTotal: FIVE }).ask("?")).rejects.toThrow(TopUpUnknownError);
    venice.chain.expireBlockhash(); // it can't land any more
    writeFileSync(spentFile, JSON.stringify(entries().map((entry) => ({ ...entry, status: "not-paid" }))));
    venice.state.afterPayment = "credit";
    expect((await buyer({ maxTotal: FIVE }).ask("?")).toppedUp).toBe(FIVE);
    expect(await venice.received()).toBe(FIVE);
  });
});

describe("the stand-in", () => {
  it("answers in the form of Venice's API description", async () => {
    await buyer().ask("?");
    const { $defs, source: _, ...schemas } = JSON.parse(readFileSync(new URL("../fixtures/venice-schemas.json", import.meta.url), "utf8"));
    const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
    const problems = (name: string, body: unknown) => (ajv.validate({ ...schemas[name], $defs }, body) ? null : ajv.errorsText());
    // The real answer has this field too, which Venice's description leaves out.
    const { venice_request_id: _id, ...terms } = venice.state.terms as typeof savedTerms & { venice_request_id?: string };
    expect(problems("topUp402", terms)).toBeNull();
    for (const name of ["topUp200", "balance200", "chat200"]) expect([name, problems(name, venice.state.bodies[name])]).toEqual([name, null]);
  });
});
