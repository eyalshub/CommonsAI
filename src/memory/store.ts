import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RejectReason } from "../store/db.ts";

export { REJECT_REASONS, type RejectReason } from "../store/db.ts";
/** A space's project, `space:<id>` (`spaceProject` in spaces.ts builds it). */
export const isSpaceProject = (p: string | null) => p !== null && p.startsWith("space:");
export const MEMORY_KINDS = ["fact", "preference", "procedure", "contact", "identity", "project", "constraint"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MEMORY_STATES = ["active", "scheduled", "superseded", "rejected"] as const;
export type MemoryState = (typeof MEMORY_STATES)[number];
/** A rejected row stays this long (from updated_at) so the Inbox can restore it; expireSuperseded deletes it after. */
export const REJECTED_KEEP_DAYS = 30;
export type MemoryRow = {
  id: string;
  kind: MemoryKind;
  project: string | null;
  title: string;
  content: string;
  state: MemoryState;
  valid_from: string;
  superseded_by: string | null;
  confidence: number;
  source_conversation_id: string | null;
  recorded_by: string | null;
  embedding: Float32Array | null;
  created_at: string;
  updated_at: string;
  last_reviewed_at: string | null;
  quote: string | null;
  reject_reason: RejectReason | null;
};
export type MemoryInput = {
  kind: MemoryKind;
  title: string;
  content: string;
  project: string | null;
  valid_from?: string;
  recorded_by?: string;
  source_conversation_id?: string;
  confidence?: number;
  quote?: string;
  idempotency_key?: string;
};
export type AuditEntry = { action: string; reason: string | null; before: unknown; after: unknown; at: string };

/** Who took an action; written to memory_audit_meta beside each audit row (M6 §9.1). The audit reason keeps its own values. */
export type AuditSource = "cli" | "dashboard" | "correction" | "reflection" | "maintenance" | "direct";
/** A correction of a row that is not the live value; `liveId` names the row to correct instead. */
export class MemoryConflictError extends Error {
  readonly liveId: string | null;
  constructor(message: string, liveId: string | null) {
    super(message);
    this.name = "MemoryConflictError";
    this.liveId = liveId;
  }
}

export const UNASSIGNED = "_unassigned";
const DEFAULT_CONFIDENCE = 55;
const DAY_MS = 86_400_000;

// Values the supersede / restore swap moves between the live row and its superseded copy.
const VALUE_COLS = ["kind", "title", "content", "confidence", "valid_from", "embedding", "source_conversation_id", "recorded_by", "quote"] as const;
const COLS = "id, kind, project, title, content, state, valid_from, superseded_by, confidence, source_conversation_id, recorded_by, embedding, created_at, updated_at, last_reviewed_at";

type DbRow = Omit<MemoryRow, "embedding"> & { embedding: Uint8Array | null };

const toBlob = (v: Float32Array | null) => (v ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : null);
const fromDb = (r: DbRow): MemoryRow => ({ ...r, embedding: r.embedding ? new Float32Array(r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength)) : null });
// Audit JSON holds the whole row; the vector as a plain array so it can be read back.
const auditJson = (r: MemoryRow | undefined) => (r ? JSON.stringify({ ...r, embedding: r.embedding ? Array.from(r.embedding) : null }) : null);
/** What a space reads of the user level (its `space.yaml` `memory.user`). */
export type SpaceAccess = (spaceId: string) => "preferences" | "off";
/** `project is null` for a global scope; P plus global otherwise. `_unassigned` is scoped as global only. A space project (`space:<id>`) sees its own rows plus, unless its switch is `off`, global rows of kind `preference`. */
const scope = (project: string | null, access: SpaceAccess, col = "project", kindCol = "kind") =>
  project === null || project === UNASSIGNED
    ? { sql: `${col} is null`, args: [] as string[] }
    : isSpaceProject(project)
      ? access(project.slice("space:".length)) === "off"
        ? { sql: `${col} = ?`, args: [project] }
        : { sql: `(${col} = ? or (${col} is null and ${kindCol} = 'preference'))`, args: [project] }
      : { sql: `(${col} is null or ${col} = ?)`, args: [project] };

export function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
export function wordSet(s: string): Set<string> {
  return new Set(normalizeText(s).split(" ").filter((w) => w.length >= 3));
}
export function overlap(a: Set<string>, b: Set<string>): number {
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  const union = a.size + b.size - both;
  return union === 0 ? 0 : both / union;
}

export class MemoryStore {
  readonly db: DatabaseSync;
  readonly mask: (text: string) => string;
  private now: () => string;
  private today: () => string; // the configured zone's date, for a default valid_from (M6 §9.1)
  private source: AuditSource | undefined; // the running public call's source, read by writeAudit

  private spaceAccess: SpaceAccess;

  constructor(db: DatabaseSync, mask: (text: string) => string, now: () => string = () => new Date().toISOString(), today: () => string = () => now().slice(0, 10), spaceAccess: SpaceAccess = () => "preferences") {
    this.db = db;
    this.spaceAccess = spaceAccess;
    this.mask = mask;
    this.now = now;
    this.today = today;
  }

  /** Runs `fn` in one transaction; joins the outer one when already inside (promoteDue → supersede; saveMemory's write + idempotency pair). */
  tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("begin");
    try {
      const out = fn();
      this.db.exec("commit");
      return out;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  /** Runs `fn` with `source` as the audit source of every row it writes. */
  private as<T>(source: AuditSource | undefined, fn: () => T): T {
    const outer = this.source;
    this.source = source;
    try {
      return fn();
    } finally {
      this.source = outer;
    }
  }

  private writeAudit(memoryId: string, action: string, reason: string | null, before: MemoryRow | undefined, after: MemoryRow | undefined, at = this.now()): void {
    const id = `aud_${randomBytes(8).toString("hex")}`;
    this.db
      .prepare("insert into memory_audit(id, memory_id, action, reason, before_json, after_json, at) values (?, ?, ?, ?, ?, ?, ?)")
      .run(id, memoryId, action, reason, auditJson(before), auditJson(after), at);
    if (this.source) this.db.prepare("insert into memory_audit_meta(audit_id, source) values (?, ?)").run(id, this.source);
  }

  private must(id: string, state?: MemoryState): MemoryRow {
    const row = this.get(id);
    if (!row) throw new Error(`memory ${id} not found`);
    if (state && row.state !== state) throw new Error(`memory ${id} is ${row.state}, not ${state}`);
    return row;
  }

  private select(where: string[], args: (string | number | null)[]): MemoryRow[] {
    const sql = `select * from memories ${where.length ? `where ${where.join(" and ")}` : ""} order by updated_at desc, created_at desc, id`;
    return (this.db.prepare(sql).all(...args) as DbRow[]).map(fromDb);
  }

  private insertRow(input: MemoryInput, embedding: Float32Array | null, state: MemoryState, supersededBy: string | null, action: string, reason: string | null, mask = this.mask, rejectReason: RejectReason | null = null): MemoryRow {
    return this.tx(() => {
      const id = `mem_${randomBytes(8).toString("hex")}`;
      const at = this.now();
      this.db
        .prepare(`insert into memories(${COLS}, quote, reject_reason) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?)`)
        .run(
          id, input.kind, input.project, mask(input.title), mask(input.content), state, input.valid_from ?? this.today(), supersededBy,
          input.confidence ?? DEFAULT_CONFIDENCE, input.source_conversation_id ?? null, input.recorded_by ?? null, toBlob(embedding), at, at, input.quote === undefined ? null : mask(input.quote), rejectReason,
        );
      const row = this.must(id);
      this.writeAudit(id, action, reason, undefined, row);
      return row;
    });
  }

  /** Writes the given columns onto row `id` and audits the change. Text here is already masked: stored text is never masked twice. */
  private setValues(id: string, values: Partial<MemoryRow>, at: string, action: string, reason: string | null): MemoryRow {
    const before = this.must(id);
    const given = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
    const next = { ...before, ...given, updated_at: at };
    this.db
      .prepare(
        "update memories set kind = ?, project = ?, title = ?, content = ?, state = ?, valid_from = ?, superseded_by = ?, confidence = ?, source_conversation_id = ?, recorded_by = ?, embedding = ?, updated_at = ?, last_reviewed_at = ?, quote = ?, reject_reason = ? where id = ?",
      )
      .run(
        next.kind, next.project, next.title, next.content, next.state, next.valid_from, next.superseded_by, next.confidence,
        next.source_conversation_id, next.recorded_by, toBlob(next.embedding), next.updated_at, next.last_reviewed_at, next.quote, next.reject_reason, id,
      );
    const after = this.must(id);
    this.writeAudit(id, action, reason, before, after);
    return after;
  }

  private deleteRow(row: MemoryRow, action: string, reason: string | null, at?: string): void {
    this.db.prepare("delete from memories where id = ?").run(row.id);
    this.writeAudit(row.id, action, reason, row, undefined, at);
  }

  insert(input: MemoryInput, embedding: Float32Array | null, state: MemoryState = "active", supersededBy: string | null = null, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.insertRow(input, embedding, state, supersededBy, "insert", null));
  }

  /** Records a candidate admission refused: a rejected row (no embedding, so never searched or injected) with its reason, audited as `rejected`. Not in candidates, visible, keyword. */
  reject(input: MemoryInput, reason: RejectReason, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.insertRow(input, null, "rejected", null, "rejected", reason, this.mask, reason));
  }

  /** An active memory the user agreed to take out (readmit): `rejected` with its reason, so the Inbox can admit it again for 30 days. */
  withdraw(id: string, reason: RejectReason, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.tx(() => {
      this.must(id, "active");
      return this.setValues(id, { state: "rejected", reject_reason: reason }, this.now(), "rejected", reason);
    }));
  }

  /** The user takes back a refusal (Stage 2 §11): the row is a memory from now on, with no judge; one dated later waits as scheduled. It has no vector until the next maintenance pass. A `needs_project` row goes into `project`; any other keeps its own. */
  admit(id: string, source?: AuditSource, project?: string): MemoryRow {
    return this.as(source, () => this.tx(() => {
      const row = this.must(id, "rejected");
      const needs = row.reject_reason === "needs_project";
      if (needs && !project) throw new Error(`memory ${id} needs a project`);
      return this.setValues(id, { ...(needs ? { project: project! } : {}), state: row.valid_from > this.today() ? "scheduled" : "active", reject_reason: null }, this.now(), "admitted_by_user", row.reject_reason);
    }));
  }

  get(id: string): MemoryRow | undefined {
    const r = this.db.prepare("select * from memories where id = ?").get(id) as DbRow | undefined;
    return r && fromDb(r);
  }

  /** `project` undefined = every project; null = global only. `unassigned: true` = the `_unassigned` rows. */
  list(filter: { project?: string | null; unassigned?: boolean; state?: MemoryState }): MemoryRow[] {
    const where: string[] = [];
    const args: (string | null)[] = [];
    const project = filter.unassigned ? UNASSIGNED : filter.project;
    if (project === null) where.push("project is null");
    else if (project !== undefined) {
      where.push("project = ?");
      args.push(project);
    }
    if (filter.state) {
      where.push("state = ?");
      args.push(filter.state);
    }
    return this.select(where, args);
  }

  /** Active rows of the project plus global; never `_unassigned`. Most recently updated first. */
  candidates(project: string | null): MemoryRow[] {
    const s = scope(project, this.spaceAccess);
    return this.select(["state = 'active'", s.sql], s.args);
  }

  /** Active and scheduled rows of the project plus global: what search sees. */
  visible(project: string | null): MemoryRow[] {
    const s = scope(project, this.spaceAccess);
    return this.select(["state in ('active', 'scheduled')", s.sql], s.args);
  }

  /** FTS5 match of any query word on title or content over visible rows, best bm25 first. */
  keyword(query: string, project: string | null, limit: number): { id: string; rank: number }[] {
    const words = normalizeText(query).split(" ").filter(Boolean);
    if (words.length === 0) return [];
    const s = scope(project, this.spaceAccess, "m.project", "m.kind");
    return this.db
      .prepare(
        `select m.id, bm25(memories_fts) as rank from memories_fts f join memories m on m.rowid = f.rowid
         where memories_fts match ? and m.state in ('active', 'scheduled') and ${s.sql} order by rank, m.id limit ?`,
      )
      .all(words.map((w) => `"${w}"`).join(" OR "), ...s.args, limit) as { id: string; rank: number }[];
  }

  /** The active row takes the incoming value under its own id; its old value becomes a new superseded row linked back to it. Confidence resets to 55 (spec §10.3). */
  supersede(activeId: string, incoming: MemoryInput, embedding: Float32Array | null, reason: string, source?: AuditSource): { live: MemoryRow; superseded: MemoryRow } {
    return this.as(source, () => this.replace(
      activeId,
      {
        kind: incoming.kind, title: this.mask(incoming.title), content: this.mask(incoming.content), valid_from: incoming.valid_from ?? this.today(),
        confidence: DEFAULT_CONFIDENCE, source_conversation_id: incoming.source_conversation_id ?? null, recorded_by: incoming.recorded_by ?? null, embedding,
        quote: incoming.quote === undefined ? null : this.mask(incoming.quote),
      },
      reason,
    ));
  }

  /** `supersede` with already-masked values (incoming text, or a scheduled row's stored text). */
  private replace(activeId: string, values: Partial<MemoryRow>, reason: string): { live: MemoryRow; superseded: MemoryRow } {
    return this.tx(() => {
      this.must(activeId, "active");
      const at = this.now();
      const supersededId = `mem_${randomBytes(8).toString("hex")}`;
      this.db
        .prepare(`insert into memories(${COLS}, quote) select ?, kind, project, title, content, 'superseded', valid_from, ?, confidence, source_conversation_id, recorded_by, embedding, created_at, ?, last_reviewed_at, quote from memories where id = ?`)
        .run(supersededId, activeId, at, activeId);
      const superseded = this.must(supersededId);
      this.writeAudit(supersededId, "superseded", reason, undefined, superseded);
      return { live: this.setValues(activeId, values, at, "supersede", reason), superseded };
    });
  }

  /** A future value: a scheduled row pointing at the active one, which is untouched until `promoteDue`. */
  schedule(activeId: string, incoming: MemoryInput, embedding: Float32Array | null, reason: string, source?: AuditSource): MemoryRow {
    return this.as(source, () =>
      this.tx(() => {
        this.must(activeId, "active");
        return this.insertRow(incoming, embedding, "scheduled", activeId, "schedule", reason);
      }),
    );
  }

  /**
   * A user's corrected value, without the judge: superseded now as a `conflict` save does, or scheduled when `valid_from` is after `today`.
   * Kind, project, confidence and source conversation stay the row's; the title defaults to its own; the old quote never stays (it supported the old value). Only an active row: else MemoryConflictError naming the live row.
   */
  correct(
    id: string, input: { title?: string; content: string; valid_from?: string }, embedding: Float32Array | null, today: string, source: AuditSource = "correction",
  ): { live: MemoryRow; superseded: MemoryRow } | { scheduled: MemoryRow } {
    return this.as(source, () =>
      this.tx(() => {
        const row = this.must(id);
        if (row.state !== "active")
          throw new MemoryConflictError(`memory ${id} is ${row.state}; ${row.superseded_by ? `correct its live memory ${row.superseded_by}` : "it has no live memory to correct"}`, row.superseded_by);
        // the stored title is masked already: masking it again degrades it
        const title = input.title === undefined ? row.title : this.mask(input.title);
        const content = this.mask(input.content);
        const validFrom = input.valid_from ?? today;
        if (validFrom > today) {
          const incoming: MemoryInput = { kind: row.kind, project: row.project, title, content, valid_from: validFrom, confidence: row.confidence };
          if (row.source_conversation_id !== null) incoming.source_conversation_id = row.source_conversation_id;
          if (row.recorded_by !== null) incoming.recorded_by = row.recorded_by;
          return { scheduled: this.insertRow(incoming, embedding, "scheduled", id, "schedule", "correction", (t) => t) };
        }
        return this.replace(id, { title, content, valid_from: validFrom, embedding, quote: null }, "correction");
      }),
    );
  }

  /** A `same` outcome: optional new text, vector and quote (absent = the row's own stays), confidence moved and clamped to 0..100; `material` decides whether `updated_at` moves. */
  merge(id: string, patch: { title?: string; content?: string; embedding?: Float32Array | null; quote?: string | null; confidenceDelta: number; material: boolean }, reason: string, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.tx(() => {
      const before = this.must(id);
      const at = this.now();
      return this.setValues(
        id,
        {
          title: patch.title === undefined ? undefined : this.mask(patch.title), content: patch.content === undefined ? undefined : this.mask(patch.content),
          embedding: patch.embedding === undefined ? before.embedding : patch.embedding,
          quote: patch.quote == null ? patch.quote : this.mask(patch.quote),
          confidence: Math.max(0, Math.min(100, before.confidence + patch.confidenceDelta)), last_reviewed_at: at,
        },
        patch.material ? at : before.updated_at, "merge", reason,
      );
    }));
  }

  /** Writes only `embedding` on row `id` while it still has none (no `updated_at`) and one audit row `embed`: maintenance's re-embed of a row saved without a vector (memory Stage 1b). False, with no write and no audit, when the row is gone or got a vector meanwhile. */
  setEmbedding(id: string, vector: Float32Array, source?: AuditSource): boolean {
    return this.as(source, () => this.tx(() => {
      const before = this.get(id);
      if (!before) return false;
      const { changes } = this.db.prepare("update memories set embedding = ? where id = ? and embedding is null").run(toBlob(vector), id);
      if (changes === 0) return false;
      this.writeAudit(id, "embed", null, before, this.must(id));
      return true;
    }));
  }

  /** Swaps the value columns between a superseded row and its live row; the live id stays live. */
  restore(supersededId: string, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.tx(() => {
      const sup = this.must(supersededId, "superseded");
      if (!sup.superseded_by) throw new Error(`memory ${supersededId} has no live row`);
      const live = this.must(sup.superseded_by);
      const at = this.now();
      const pick = (r: MemoryRow) => Object.fromEntries(VALUE_COLS.map((c) => [c, r[c]])) as Partial<MemoryRow>;
      this.setValues(supersededId, pick(live), at, "restore", null);
      return this.setValues(live.id, pick(sup), at, "restore", null);
    }));
  }

  /** Deletes the row and every row that points at it (superseded copies, scheduled values), children first. */
  remove(id: string, reason: string, source?: AuditSource): string[] {
    return this.as(source, () => this.tx(() => {
      const rows = (
        this.db
          .prepare(
            `with recursive chain(id, depth) as (select id, 0 from memories where id = ? union all select m.id, c.depth + 1 from memories m join chain c on m.superseded_by = c.id)
             select m.* from chain c join memories m on m.id = c.id order by c.depth desc`,
          )
          .all(id) as DbRow[]
      ).map(fromDb);
      const at = this.now(); // one time for the whole chain: `undelete` finds the call by it
      for (const row of rows) this.deleteRow(row, "remove", reason, at);
      return rows.map((r) => r.id);
    }));
  }

  /** Undoes the last `remove` that took `id`: re-inserts that call's chain (the rows linked to `id` by `superseded_by`) from before_json, parents first, values as they were. Expired rows are not restorable. */
  undelete(id: string, source?: AuditSource): MemoryRow[] {
    return this.as(source, () => this.tx(() => {
      if (this.get(id)) throw new Error(`memory ${id} is not deleted`);
      const latest = this.db.prepare("select action, at from memory_audit where memory_id = ? order by at desc, rowid desc limit 1");
      const last = latest.get(id) as { action: string; at: string } | undefined;
      if (!last) throw new Error(`memory ${id} not found, and no delete of it to undo`);
      // Only the latest change is undone: a row expired or promoted after its delete was undone stays gone.
      if (last.action !== "remove") throw new Error(`memory ${id} not found; its last change was ${last.action}, not a delete`);
      const stillRemoved = (rowId: string) => {
        const l = latest.get(rowId) as { action: string; at: string } | undefined;
        return l?.action === "remove" && l.at === last.at;
      };
      const removed = new Map<string, MemoryRow & { embedding: number[] | null }>();
      for (const r of this.db.prepare("select before_json from memory_audit where action = 'remove' and at = ? order by rowid").all(last.at) as { before_json: string }[]) {
        const row = JSON.parse(r.before_json);
        removed.set(row.id, row);
      }
      // A remove at the same instant may hold other chains: keep only the one `id` belongs to.
      let root = removed.get(id)!;
      while (root.superseded_by && removed.has(root.superseded_by)) root = removed.get(root.superseded_by)!;
      const chain = [root];
      for (let i = 0; i < chain.length; i++) for (const r of removed.values()) if (r.superseded_by === chain[i]!.id && !chain.includes(r)) chain.push(r);
      const insert = this.db.prepare(`insert into memories(${COLS}, quote, reject_reason) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      return chain.filter((r) => stillRemoved(r.id) && !this.get(r.id)).map((r) => {
        insert.run(
          r.id, r.kind, r.project, r.title, r.content, r.state, r.valid_from, r.superseded_by, r.confidence, r.source_conversation_id, r.recorded_by,
          toBlob(r.embedding ? new Float32Array(r.embedding) : null), r.created_at, r.updated_at, r.last_reviewed_at,
          r.quote ?? null, r.reject_reason ?? null, // absent in audit JSON from before schema 14
        );
        const row = this.must(r.id);
        this.writeAudit(r.id, "restore", "undelete", undefined, row);
        return row;
      });
    }));
  }

  /** Moves an active row and its chain to another project (or global, `null`); each moved row is audited. */
  move(id: string, project: string | null, source?: AuditSource): MemoryRow {
    return this.as(source, () => this.tx(() => {
      const row = this.must(id);
      // A moved history row would leave its chain split across scopes, and a scheduled one with a live row would lose the move at promotion (one with none is saved under its own project).
      if (row.state !== "active" && !(row.state === "scheduled" && row.superseded_by === null)) throw new Error(`memory ${id} is ${row.state}; move the live row, its history follows`);
      // A history row keeps its updated_at: for a superseded row it is the supersede time expireSuperseded counts from.
      for (const child of this.select(["superseded_by = ?"], [id])) this.setValues(child.id, { project }, child.updated_at, "move", null);
      return this.setValues(id, { project }, this.now(), "move", null);
    }));
  }

  private due(today: string, linked: boolean): MemoryRow[] {
    return this.select(["state = 'scheduled'", "valid_from <= ?", `superseded_by is ${linked ? "not " : ""}null`], [today]).sort((a, b) => a.valid_from.localeCompare(b.valid_from) || a.id.localeCompare(b.id));
  }

  /** Scheduled rows dated `today` or earlier that point at an active row supersede it; each promoted row is deleted. Parentless ones are left for the worker (`dueUnlinked`). Returns the live rows. */
  promoteDue(today: string, source?: AuditSource): MemoryRow[] {
    return this.as(source, () => this.tx(() =>
      this.due(today, true).map((row) => {
        const { live } = this.replace(
          row.superseded_by!,
          { kind: row.kind, title: row.title, content: row.content, valid_from: row.valid_from, confidence: row.confidence, recorded_by: row.recorded_by, source_conversation_id: row.source_conversation_id, embedding: row.embedding, quote: row.quote },
          "scheduled",
        );
        this.deleteRow(row, "promote", null);
        return live;
      }),
    ));
  }

  /** Parentless scheduled rows dated `today` or earlier, `valid_from` then id order: the worker promotes each through `saveMemory`, then `dropPromoted`. */
  dueUnlinked(today: string): MemoryRow[] {
    return this.due(today, false);
  }

  /** Deletes one scheduled row whose value a save has taken (audit `promote`, reason `saved`). Throws when the row is not scheduled. */
  dropPromoted(id: string, source?: AuditSource): void {
    this.as(source, () => this.tx(() => this.deleteRow(this.must(id, "scheduled"), "promote", "saved")));
  }

  /** Deletes superseded rows whose supersede (`updated_at`) is more than `days` before `today`, and rejected rows older than REJECTED_KEEP_DAYS; returns the total. */
  expireSuperseded(today: string, days = 90, source?: AuditSource): number {
    return this.as(source, () => this.tx(() => {
      const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
      const rejectedCutoff = new Date(Date.parse(`${today}T00:00:00Z`) - REJECTED_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
      const rows = [
        ...this.select(["state = 'superseded'", "substr(updated_at, 1, 10) < ?"], [cutoff]),
        ...this.select(["state = 'rejected'", "substr(updated_at, 1, 10) < ?"], [rejectedCutoff]),
      ];
      for (const row of rows) this.deleteRow(row, "expire", null);
      return rows.length;
    }));
  }

  audit(memoryId: string): AuditEntry[] {
    return (
      this.db.prepare("select action, reason, before_json, after_json, at from memory_audit where memory_id = ? order by at, rowid").all(memoryId) as {
        action: string; reason: string | null; before_json: string | null; after_json: string | null; at: string;
      }[]
    ).map((r) => ({ action: r.action, reason: r.reason, before: r.before_json === null ? null : JSON.parse(r.before_json), after: r.after_json === null ? null : JSON.parse(r.after_json), at: r.at }));
  }
}
