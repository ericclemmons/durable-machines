// The journal: every entry an object writes, kept in a `durability` DurabilityLog.
//
// Each record is a JournalEntry with `undo`, the JSON Patch from the object's state after
// the entry back to the state before it. Only the newest state is kept in full (the head).
// `at(seq)` starts from the head and applies undo patches, newest first, down to `seq`.
//
// Seqs have no gaps, so a seq's log offset is `base + seq - 1`. `base` is the offset of seq 1,
// set when the journal starts (and again after `clear()`).

import { DurabilityLog, LogTruncatedError, type LogColdStorage, type LogRecord } from "durability";
import type { ActorView, JournalEntry, ObjectState } from "./protocol.ts";
import { applyPatch } from "./json-patch.ts";

/** What `at()` patches: actors keyed by id, so a patch touches only the actor that moved. */
export type JournalDoc = { root: ActorView | null; children: Record<string, ActorView> };

export type JournalHead = {
  /** The newest saved entry. */
  seq: number;
  /** The log offset of seq 1. */
  base: number;
  /**
   * The oldest seq `at()` can rebuild. 0 (before the first entry) for a journal this version started;
   * after entries moved over from an older version, which have no undo patches, the first new one.
   */
  rebuildsFrom: number;
  /** The object's state after `seq`. */
  doc: JournalDoc;
};

const HEAD_KEY = "xstate:journal";
/** How far a move from the older table got, while it runs. */
const MIGRATION_KEY = "xstate:journal-migration";
type Migration = { base: number; moved: number; afterSeq: number };
const LEGACY_TABLE = "xstate_journal";
/** Records per append and per read. */
const BATCH = 500;
/** `at()` walks back at most this many entries. */
const MAX_REWIND = 5_000;
export const DAY_MS = 24 * 3600_000;
/** How long journal entries are kept, unless `journal.maxAgeMs` says otherwise. */
export const JOURNAL_MAX_AGE_MS = 30 * DAY_MS;

export const EMPTY_DOC: JournalDoc = { root: null, children: {} };

/** Cold storage for trimmed entries. With `clear`, `reset()` deletes the segments it wrote too. */
export type JournalColdStorage = LogColdStorage<JournalEntry> & { clear?(): Promise<void> };

export type JournalOptions = {
  /** Entries older than this are trimmed once a day. Defaults to 30 days. */
  maxAgeMs?: number;
  /**
   * Where trimmed entries go instead of being deleted, such as R2 (see `r2JournalStorage`).
   * `history()` and `history.at()` read them back. Without it, trimmed entries are deleted.
   */
  cold?: JournalColdStorage;
};

/**
 * Cold storage for the journal in an R2 bucket: one object per flushed segment, under
 * `prefix/<object id>/`. Segments are never overwritten, so a retried flush is harmless.
 */
export function r2JournalStorage(bucket: R2Bucket, ctx: DurableObjectState, prefix = "durable-machines/journal"): JournalColdStorage {
  return {
    clear: async () => {
      const objectPrefix = `${prefix}/${ctx.id.toString()}/`;
      for (let cursor: string | undefined; ; ) {
        const page = await bucket.list({ prefix: objectPrefix, ...(cursor ? { cursor } : {}) });
        if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
        if (!page.truncated) break;
        cursor = page.cursor;
      }
    },
    write: async ({ channel = "default", records, firstOffset }) => {
      const key = `${prefix}/${ctx.id.toString()}/${encodeURIComponent(channel)}/${firstOffset}`;
      await bucket.put(key, JSON.stringify(records), { onlyIf: { etagDoesNotMatch: "*" } });
      return key;
    },
    read: async (key) => {
      const stored = await bucket.get(key);
      return stored ? await stored.json<LogRecord<JournalEntry>[]>() : undefined;
    },
  };
}

/** Entries as clients get them: without the undo patches, which only the server reads. */
export const forClients = (entries: ReadonlyArray<JournalEntry>): JournalEntry[] => entries.map(({ undo: _, ...entry }) => entry);

/**
 * One journal entry as a structured log line for Workers Logs, which indexes every field.
 * `from` and `to` are objects (`Class/name`): who sent the event and who handled it, or for an
 * outgoing message, this object and the receiver. Search one trace across every object by `traceId`,
 * and one message's two sides by `messageId`. Event payloads stay out: only their type.
 */
export function wideEvent(owner: string, entry: JournalEntry) {
  const outgoing = entry.target !== undefined;
  return {
    message: `${owner} ${entry.kind} ${entry.event.type}`,
    logger: "durable-machines",
    traceId: entry.traceId,
    messageId: entry.messageId,
    owner,
    from: outgoing ? owner : entry.source,
    to: outgoing ? entry.target : owner,
    actor: entry.actor,
    kind: entry.kind,
    event: entry.event.type,
    seq: entry.seq,
    at: entry.at,
    ...(entry.cause !== undefined ? { cause: entry.cause } : {}),
    ...(entry.kind === "transition" || entry.kind === "restored" ? { stateFrom: entry.from, stateTo: entry.to } : {}),
    // A rejected event's detail can quote the event's payload, which stays out of the logs.
    ...(entry.detail && entry.kind !== "rejected" ? { detail: entry.detail } : {}),
  };
}

export class Journal {
  readonly #ctx: DurableObjectState;
  readonly #log: DurabilityLog<JournalEntry>;
  readonly #cold: JournalColdStorage | undefined;
  #head: JournalHead | undefined;

  constructor(ctx: DurableObjectState, options: JournalOptions = {}) {
    this.#ctx = ctx;
    this.#cold = options.cold;
    this.#log = new DurabilityLog<JournalEntry>({
      context: ctx,
      channel: "durable-machines.journal",
      retention: { maxAgeMs: options.maxAgeMs ?? JOURNAL_MAX_AGE_MS },
      ...(options.cold ? { cold: options.cold } : {}),
      maxBatchSize: BATCH,
    });
  }

  get head(): Readonly<JournalHead> {
    if (!this.#head) throw new Error("Journal is not open");
    return this.#head;
  }

  /**
   * Load the head. A new journal starts at the log's next offset. Entries in the table older
   * versions wrote (or inline in the checkpoint) move into the log, renumbered without gaps,
   * `BATCH` rows per transaction. A progress marker lets a start that was cut off carry on;
   * the table is dropped at the end. `existing`: the object already has a checkpoint, so
   * nothing before the first entry this version writes can be rebuilt.
   */
  async open(inline: ReadonlyArray<JournalEntry> = [], existing = false): Promise<Readonly<JournalHead>> {
    const { kv, sql } = this.#ctx.storage;
    const saved = kv.get<JournalHead>(HEAD_KEY);
    if (saved) return (this.#head = saved);
    const hasTable = sql.exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", LEGACY_TABLE).one().n > 0;
    let progress = kv.get<Migration>(MIGRATION_KEY);
    if (!progress) {
      const { nextOffset } = await this.#log.bounds();
      progress = { base: nextOffset, moved: 0, afterSeq: 0 };
    }
    if (hasTable) {
      // Inline entries from before the table: the table version copied them in the same way.
      for (const e of inline) sql.exec(`INSERT OR IGNORE INTO ${LEGACY_TABLE} (seq, at, entry) VALUES (?, ?, ?)`, e.seq, e.at, JSON.stringify(e));
      for (;;) {
        const rows = sql.exec<{ seq: number; entry: string }>(`SELECT seq, entry FROM ${LEGACY_TABLE} WHERE seq > ? ORDER BY seq LIMIT ?`, progress.afterSeq, BATCH).toArray();
        const [last] = rows.slice(-1);
        if (!last) break;
        const from = progress;
        const moved = rows.map((row, i) => ({ ...(JSON.parse(row.entry) as JournalEntry), seq: from.moved + i + 1 }));
        const next: Migration = { base: from.base, moved: from.moved + moved.length, afterSeq: last.seq };
        await this.#ctx.storage.transaction(async () => {
          await this.#write(moved, from.base);
          kv.put(MIGRATION_KEY, next);
        });
        progress = next;
      }
    } else if (inline.length && progress.moved === 0) {
      const moved = inline.map((entry, i) => ({ ...entry, seq: i + 1 }));
      const base = progress.base;
      await this.#ctx.storage.transaction(() => this.#write(moved, base));
      progress = { ...progress, moved: moved.length };
    }
    const { base, moved } = progress;
    const head: JournalHead = { seq: moved, base, rebuildsFrom: moved || existing ? moved + 1 : 0, doc: EMPTY_DOC };
    this.#ctx.storage.transactionSync(() => {
      kv.put(HEAD_KEY, head);
      kv.delete(MIGRATION_KEY);
      if (hasTable) sql.exec(`DROP TABLE ${LEGACY_TABLE}`);
    });
    this.#head = head;
    return head;
  }

  /**
   * Write saved entries and the head that follows them, and return that head. Call it inside the
   * turn's `storage.transaction` and await it there, so the entries commit with the checkpoint or
   * not at all. The journal keeps its current head until `adopt()`, after the transaction commits.
   */
  async append(entries: ReadonlyArray<JournalEntry>, doc: JournalDoc): Promise<JournalHead> {
    const head = this.head;
    const last = entries.at(-1);
    if (last && last.seq !== head.seq + entries.length) throw new Error(`Journal entries must follow seq ${head.seq}, got ${entries[0]?.seq}..${last.seq}`);
    await this.#write(entries, head.base);
    const next = { ...head, seq: last?.seq ?? head.seq, doc };
    this.#ctx.storage.kv.put(HEAD_KEY, next);
    return next;
  }

  /** Use `head` from an `append()` whose transaction committed. */
  adopt(head: JournalHead): void {
    this.#head = head;
  }

  /** Go back to the stored head, after a transaction that called `append()` rolled back. */
  reload(): void {
    this.#head = this.#ctx.storage.kv.get<JournalHead>(HEAD_KEY) ?? this.#head;
  }

  /** Append, and fail unless every entry landed at its own offset: `base + seq - 1`. */
  async #write(entries: ReadonlyArray<JournalEntry>, base: number) {
    for (let i = 0; i < entries.length; i += BATCH) {
      const batch = entries.slice(i, i + BATCH);
      // Keyed by base too: seqs start over after `clear()` or a move from the old table.
      const result = await this.#log.append(batch.map((body) => ({ body, deduplicationKey: `${base}:${body.seq}` })));
      if (!result.success) throw new Error(`Journal append failed: ${result.error.message}`);
      result.value.forEach((offset, j) => {
        const { seq } = batch[j]!;
        if (offset !== base + seq - 1) throw new Error(`Journal entry ${seq} landed at offset ${offset}, not ${base + seq - 1}`);
      });
    }
  }

  /** Entries `from` (a seq) onward, oldest first, at most `limit`. Trimmed entries are skipped. */
  async read(from: number, limit: number): Promise<JournalEntry[]> {
    const head = this.head;
    const { oldestOffset } = await this.#log.bounds();
    const start = Math.max(head.base + Math.max(1, from) - 1, oldestOffset);
    const end = head.base + head.seq;
    const out: JournalEntry[] = [];
    for (let offset = start; offset < end && out.length < limit; ) {
      const page = await this.#read(offset, Math.min(BATCH, limit - out.length));
      if (!page.length) break;
      // Only records where they belong: anything else isn't this journal's entry for that seq.
      out.push(...page.filter((r) => r.body.seq === r.offset - head.base + 1 && r.body.seq <= head.seq).map((r) => r.body));
      offset = page.at(-1)!.offset + 1;
    }
    return out;
  }

  async #read(from: number, limit: number) {
    try {
      return (await this.#log.read({ from, limit })).records;
    } catch (error) {
      // Trimmed between `bounds()` and the read.
      if (error instanceof LogTruncatedError) return [];
      throw error;
    }
  }

  /** The newest `limit` entries, oldest first. */
  recent(limit: number): Promise<JournalEntry[]> {
    return this.read(this.head.seq - limit + 1, limit);
  }

  /** Entries before `before` (a seq), oldest first, at most `limit`. */
  page(before: number, limit: number): Promise<JournalEntry[]> {
    const end = Math.min(before, this.head.seq + 1);
    const from = Math.max(1, end - limit);
    return this.read(from, end - from);
  }

  /**
   * The object right after entry `seq`: the head with every newer entry's undo applied,
   * newest first. `cached` are recent entries already in memory, to skip reading them.
   * Undefined when an entry it needs was trimmed or has no undo patch, or when it is more
   * than `MAX_REWIND` entries back.
   */
  async at(seq: number, cached: ReadonlyArray<JournalEntry> = []): Promise<ObjectState | undefined> {
    const head = this.head;
    if (!Number.isInteger(seq) || seq < 0 || seq > head.seq) return undefined;
    if (seq < head.rebuildsFrom || head.seq - seq > MAX_REWIND) return undefined;
    const [first] = cached;
    const newer = first && first.seq <= seq + 1 ? cached.filter((e) => e.seq > seq && e.seq <= head.seq) : await this.read(seq + 1, head.seq - seq);
    if (newer.length !== head.seq - seq || newer.some((e, i) => e.seq !== seq + 1 + i)) return undefined;
    let doc = head.doc;
    for (const entry of newer.toReversed()) {
      if (!entry.undo) return undefined;
      doc = applyPatch(doc, entry.undo);
    }
    return { seq, root: doc.root, children: Object.values(doc.children) };
  }

  /** Apply retention: entries older than `maxAgeMs` go to cold storage, or are deleted. */
  trim(): Promise<number> {
    return this.#log.trim();
  }

  /** Delete every entry, cold segments included, so the next one is seq 1 again. */
  async clear(): Promise<void> {
    const { nextOffset } = await this.#log.bounds();
    while ((await this.#log.discardBefore(nextOffset, BATCH)) > 0) {}
    await this.#log.forgetColdBefore(nextOffset);
    await this.#cold?.clear?.();
    this.#head = { seq: 0, base: nextOffset, rebuildsFrom: 0, doc: EMPTY_DOC };
    this.#ctx.storage.kv.put(HEAD_KEY, this.#head);
  }
}
