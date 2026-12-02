// Probe: a schema-invalid event reaches the adapter's deadLetter with issues.
// Run from examples/checkout: npx jiti ../../packages/durable-machines/experiments/rejection-probe.ts
import { createDurable } from "xstate/durable";
import { orderMachine } from "../../../examples/checkout/src/machines/order";

const durable = createDurable(
  orderMachine.provide({ actions: { toPayment: () => {} } }),
  {
    executeAction: (a, _m, r) => a.exec(r),
    waitForEvent: () => new Promise(() => {}),
    enqueueRootEvent: () => {},
    scheduleTimer: () => {},
    deadLetter: (_source, target, event, reason, detail) =>
      console.log("deadLetter", target?.address, event.type, reason, detail?.issues?.map((i) => i.message)),
  },
  { captureRootEvents: false },
);
let [state, effects] = durable.initialTransition({ orderId: "o" });
await durable.executeEffects(effects);
const before = state;
[state, effects] = durable.transition(state, { type: "ADD_ITEM" } as never);
console.log("effects", effects.map((e) => e.descriptor.type));
await durable.executeEffects(effects);
console.log("snapshot unchanged:", before === state);
