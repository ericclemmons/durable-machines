import { bindings, defineConfig, defineWorker, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const name = "durable-machines";

// The Worker's own classes, so the bindings below are typed from the entrypoint.
const worker = defineWorker({
  name,
  entrypoint,
  compatibilityDate: "2026-11-01",
  exports: {
    BankAccount: exports.durableObject({ storage: "sqlite" }),
    Transfer: exports.durableObject({ storage: "sqlite" }),
    Bank: exports.durableObject({ storage: "sqlite" }),
    Order: exports.durableObject({ storage: "sqlite" }),
    Payment: exports.durableObject({ storage: "sqlite" }),
    // The CI example's classes, retired with their data. Remove these once a deploy lists them as safe to remove.
    Account: exports.durableObject({ state: "deleted" }),
    Project: exports.durableObject({ state: "deleted" }),
    Installation: exports.durableObject({ state: "deleted" }),
    Clock: exports.durableObject({ state: "deleted" }),
  },
});

// Inline, the export name would widen to every class, since the classes' `Env` comes from this file.
const durableObject = <T extends "BankAccount" | "Transfer" | "Bank" | "Order" | "Payment">(exportName: T) =>
  bindings.durableObject<typeof worker, T>({ worker, exportName });

// One Worker: the docs at `/`, the checkout at `/checkout/` and Durable Bank at `/bank/`; see vite.config.ts.
export default defineConfig({
  worker: {
    ...worker,
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    observability: { enabled: true },
    assets: {
      notFoundHandling: "404-page",
      runWorkerFirst: ["/agents/*", "/bank/api/*", "/checkout/api/*"],
    },
    env: {
      BankAccount: durableObject("BankAccount"),
      Transfer: durableObject("Transfer"),
      Bank: durableObject("Bank"),
      Order: durableObject("Order"),
      Payment: durableObject("Payment"),
    },
  },
});
