// The journal: atomic with the checkpoint, rewindable, and moved over from older versions.
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { JournalEntry, MachineView } from "durable-machines/protocol";
import type { Order, Payment } from "../src/worker/objects";
import { viewOf } from "./driver";
import { ADDRESS, MUG } from "./model";

const post = (orderId: string, body: unknown) =>
  exports.default.fetch(`http://example.com/checkout/api/orders/${orderId}`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json());

const journalRecords = (state: DurableObjectState) =>
  state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM durability_log_records WHERE channel = 'durable-machines.journal'").one().n;

const lastSeq = (view: MachineView) => view.journal.at(-1)?.seq ?? 0;

describe("journal", () => {
  it("rolls the journal back with the checkpoint when the save fails", async () => {
    const orderId = "journal-rollback";
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    const stub = env.Order.getByName(orderId);
    const before = await viewOf(stub);
    await runInDurableObject(stub, async (order: Order, state) => {
      const records = journalRecords(state);
      const { kv } = state.storage;
      const put = kv.put.bind(kv);
      // The head is written after the entries, inside the same transaction: failing it must undo them.
      kv.put = ((key: string, value: unknown) => {
        if (key === "xstate:journal") throw new Error("disk full");
        return put(key, value);
      }) as typeof kv.put;
      try {
        await expect(order.machine.send({ type: "ADD_ITEM", item: MUG })).rejects.toThrow("disk full");
      } finally {
        kv.put = put;
      }
      expect(journalRecords(state)).toBe(records);
    });
    const after = await viewOf(stub);
    expect(lastSeq(after)).toBe(lastSeq(before));
    expect(after.root.context.items).toEqual(before.root.context.items);
    // The next turn picks up from the committed head.
    expect(await post(orderId, { type: "ADD_ITEM", sku: MUG.sku })).toMatchObject({ ok: true });
    const next = await viewOf(stub);
    expect(next.journal.map((e) => e.seq)).toEqual(next.journal.map((_, i) => next.journal[0]!.seq + i));
  });

  it("rebuilds every earlier state the object was in", async () => {
    const orderId = "journal-rewind";
    const stub = env.Order.getByName(orderId);
    const seen = new Map<number, MachineView>();
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    seen.set(lastSeq(await viewOf(stub)), await viewOf(stub));
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    seen.set(lastSeq(await viewOf(stub)), await viewOf(stub));
    await post(orderId, { type: "EMPTY" });
    const live = await viewOf(stub);
    seen.set(lastSeq(live), live);
    await evictDurableObject(stub).catch(() => {});

    await runInDurableObject(stub, async (order: Order) => {
      expect(await order.machine.history.at(0)).toEqual({ seq: 0, root: null, children: [] });
      for (const [seq, view] of seen) {
        const state = await order.machine.history.at(seq);
        expect(state?.root?.value, `at(${seq})`).toEqual(view.root.value);
        expect(state?.root?.context, `at(${seq})`).toEqual(view.root.context);
      }
      const head = (await order.machine.history()).at(-1)!.seq;
      expect(await order.machine.history.at(head + 1)).toBeUndefined();
    });
  });

  it("keeps one order in one trace, through the Payment's invoked charge", async () => {
    const orderId = "journal-trace";
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    const order = env.Order.getByName(orderId);
    for (let end = Date.now() + 20_000; (await viewOf(order)).root.value !== "confirmed" && Date.now() < end; ) await scheduler.wait(100);
    const payment = await viewOf(env.Payment.getByName(orderId));
    const paid = payment.journal.find((e) => e.kind === "sent" && e.event.type === "PAID");
    expect(paid?.traceId).toBe(orderId);
    // The object starts before the message's turn, so its init has no trace.
    const untraced = payment.journal.filter((e) => e.kind !== "restored" && e.event.type !== "xstate.init" && e.traceId !== orderId);
    expect(untraced.map((e) => `${e.seq} ${e.kind} ${e.event.type}`)).toEqual([]);
  });

  it("gives a sent message and its arrival the same message id", async () => {
    const orderId = "journal-message-id";
    const order = env.Order.getByName(orderId);
    const payment = env.Payment.getByName(orderId);
    await runInDurableObject(order, (o: Order) => o.machine.setClock({ playing: true, pace: 0 }));
    await runInDurableObject(payment, (p: Payment) => p.machine.setClock({ playing: true, pace: 0 }));
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    await post(orderId, { type: "CHECKOUT" });
    await post(orderId, { type: "SUBMIT", address: ADDRESS, card: "4242" });
    for (let end = Date.now() + 20_000; (await viewOf(order)).root.value !== "confirmed" && Date.now() < end; ) await scheduler.wait(50);

    const sent = (await viewOf(order)).journal.filter((e) => e.kind === "sent");
    expect(sent.map((e) => e.event.type)).toEqual(["payment.charge"]);
    const received = (await viewOf(payment)).journal;
    for (const e of sent) {
      expect(e.messageId).toBeDefined();
      const arrived = received.filter((r) => r.messageId === e.messageId);
      expect(arrived.map((r) => `${r.kind} ${r.event.type}`)).toEqual([`transition ${e.event.type}`]);
    }

    // The same message again: the Payment journals a duplicate under the same id.
    const [charge] = sent;
    expect(await payment.send(charge!.event as never, { messageId: charge!.messageId!, from: charge!.source })).toMatchObject({ ok: true, duplicate: true });
    const duplicate = (await viewOf(payment)).journal.at(-1);
    expect(duplicate).toMatchObject({ kind: "duplicate", messageId: charge!.messageId });
  });

  it("moves a journal from the old table, then rewinds only what came after", async () => {
    const orderId = "journal-legacy";
    const stub = env.Order.getByName(orderId);
    await post(orderId, { type: "ADD_ITEM", sku: MUG.sku });
    // Make the object look like one an older version wrote: no head, and its entries in `xstate_journal`.
    const legacy = 1_200;
    await runInDurableObject(stub, (_order: Order, state) => {
      const { sql, kv } = state.storage;
      kv.delete("xstate:journal");
      sql.exec("CREATE TABLE xstate_journal (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, entry TEXT NOT NULL)");
      for (let seq = 1; seq <= legacy; seq++) {
        const entry: JournalEntry = { seq, at: seq, kind: "transition", actor: "order", event: { type: "ADD_ITEM" }, from: "cart", to: "cart", source: "external" };
        sql.exec("INSERT INTO xstate_journal (seq, at, entry) VALUES (?, ?, ?)", seq, seq, JSON.stringify(entry));
      }
    });
    await evictDurableObject(stub).catch(() => {});
    await viewOf(stub);

    await runInDurableObject(stub, async (order: Order, state) => {
      const { sql, kv } = state.storage;
      expect(sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'xstate_journal'").one().n).toBe(0);
      expect(kv.get("xstate:journal-migration")).toBeUndefined();
      const moved = await order.machine.history({ before: legacy + 1, limit: 1000 });
      expect(moved.map((e) => e.seq)).toEqual(Array.from({ length: 1000 }, (_, i) => legacy - 999 + i));
      // The old entries have no undo patches; the first state after them can be rebuilt.
      expect(await order.machine.history.at(legacy - 1)).toBeUndefined();
      expect(await order.machine.history.at(legacy)).toBeUndefined();
      expect((await order.machine.history.at(legacy + 1))?.root?.value).toBe("cart");
    });
  });
});
