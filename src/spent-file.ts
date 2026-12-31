import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import type { PreparedExactPayment } from "@pq402xyz/sdk/x402";

export interface SpentEntry {
  at: string;
  /** In millionths of a USDC. */
  amount: string;
  /**
   * "sent" until Venice confirms the credit. It blocks every new top-up. A person can write "not-paid" if the payment can't
   * be on the chain any more, and the amount then stops counting.
   */
  status: "sent" | "credited" | "not-paid";
  transaction?: string;
  payment: PreparedExactPayment;
}

/** A list of top-ups in a JSON file. A file that can't be read stops every payment. */
export function openSpentFile(path: string) {
  function read(): SpentEntry[] {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // the first start
      throw error;
    }
    const entries = JSON.parse(text) as SpentEntry[];
    const isEntry = (entry: SpentEntry) => /^[1-9][0-9]{0,19}$/.test(entry?.amount) && ["sent", "credited", "not-paid"].includes(entry.status);
    if (!Array.isArray(entries) || !entries.every(isEntry)) throw new Error(`${path} is damaged. Nothing is paid`);
    return entries;
  }

  function write(entries: SpentEntry[]): void {
    const next = `${path}.next`;
    const file = openSync(next, "w", 0o600);
    try {
      writeSync(file, JSON.stringify(entries, null, 2));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(next, path);
  }

  return {
    /** In millionths of a USDC, with what is unclear. */
    total: () => read().reduce((sum, { amount, status }) => (status === "not-paid" ? sum : sum + BigInt(amount)), 0n),
    open: () => read().find(({ status }) => status === "sent"),
    add(entry: SpentEntry): SpentEntry {
      write([...read(), entry]);
      return entry;
    },
    update(entry: SpentEntry, change: Partial<SpentEntry>): void {
      write(read().map((item) => (item.payment.header === entry.payment.header ? { ...item, ...change } : item)));
    },
    /** One process at a time. After a crash the lock stays, and a person has to delete it. */
    async locked<T>(run: () => Promise<T>): Promise<T> {
      const lock = `${path}.lock`;
      try {
        closeSync(openSync(lock, "wx", 0o600));
      } catch (cause) {
        throw new Error(`Can't lock ${path}, so nothing is paid. If no other run is active, a person can delete ${lock}`, { cause });
      }
      try {
        return await run();
      } finally {
        rmSync(lock, { force: true });
      }
    },
  };
}
