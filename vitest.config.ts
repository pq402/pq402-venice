import { defineConfig } from "vitest/config";

// The first start of the offline chain can take a few seconds.
export default defineConfig({ test: { include: ["test/*.test.ts"], testTimeout: 30_000 } });
