import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The tests run in workerd against the real Order and Payment Durable Objects.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./test/worker.ts",
      miniflare: {
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          Order: { className: "Order", useSQLite: true },
          Payment: { className: "Payment", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    testTimeout: 60_000,
    // Verbose, so the coverage report printed after the paths shows up.
    reporters: ["verbose"],
    maxConcurrency: 40,
    // The crash tests reset every object in the runtime, so files run one at a time.
    fileParallelism: false,
  },
});
