import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { complete, type OwnCallDeps } from "../models/llm.ts";
import type { TypedError } from "../store/record.ts";
import { redactSecrets } from "../safety/redact.ts";
import { oneOffQuote, USER_KINDS } from "./admit.ts";
import { judgePrompt, readVerdict, type Relationship, type Verdict } from "./prompts.ts";
import { cosine, type EmbedOf } from "./search.ts";
import { isSpaceProject, normalizeText, overlap, wordSet, type AuditSource, type MemoryInput, type MemoryRow, type MemoryStore, type RejectReason } from "./store.ts";

export type { Relationship } from "./prompts.ts";
/** One call per item, with its closest visible rows (maybe none); null = silent (timeout, parse failure, any error). */
export type Judge = (incoming: MemoryInput, neighbours: MemoryRow[], deadline: AbortSignal) => Promise<Verdict | null>;
export type SaveDecision = {
  outcome: "created" | "updated" | "unchanged" | "superseded" | "scheduled" | "rejected";
  memoryId: string;
  /** A rejected item's reason, else how it relates to the row it was compared with. */
  relationship: Relationship | "none" | RejectReason;
  judge: Relationship | "silent" | "not_asked" | "reject" | "one_off";
  judgeMs: number;
  candidates: number;
  best?: { id: string; distance: number | null; overlap: number; sameTitle: boolean };
};
/** One save_decisions row (M6 §9.1): a save's outcome, an invalid reflected item, or a failed save. */
export type DecisionRecord = {
  source: AuditSource; reflectionRunId?: string | null; memoryId?: string | null;
  outcome: SaveDecision["outcome"] | "invalid" | "failed"; relationship?: string | null; judge?: string | null; judgeMs?: number | null;
  candidates?: number | null; best?: SaveDecision["best"] | null; errorCode?: string | null;
};
export type SaveDeps = {
  store: MemoryStore; embedOf: EmbedOf; judge: Judge; today: () => string; log: (line: SaveDecision | TypedError) => void; judgeTimeoutMs?: number;
  /** Passed to every store call and to each decision. */
  source?: AuditSource; reflectionRunId?: string; onDecision?: (d: DecisionRecord) => void;
  /** The conversation's memory project: a user-level item the judge refuses needs_project is saved again there, never sent to the Inbox (spec §5.2). */
  projectHere?: string;
};

/** Never throws: a lost decision must not turn a committed save into a failed one (one stderr line instead). */
export function writeDecision(db: DatabaseSync, runId: string, d: DecisionRecord): void {
  try {
    db.prepare(
      `insert into save_decisions(id, at, run_id, source, reflection_run_id, memory_id, outcome, relationship, judge, judge_ms, candidates, best_json, error_code)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `sd_${randomBytes(8).toString("hex")}`, new Date().toISOString(), runId, d.source, d.reflectionRunId ?? null, d.memoryId ?? null, d.outcome, d.relationship ?? null,
      d.judge ?? null, d.judgeMs ?? null, d.candidates ?? null, d.best ? redactSecrets(JSON.stringify(d.best)) : null, d.errorCode ?? null,
    );
  } catch (e) {
    console.error(JSON.stringify({ code: "decision.write_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) }));
  }
}

const JUDGE_TIMEOUT_MS = 5000;
const SAME_TITLE_LIMIT = 20;
const NEAREST = 8;
const RECENT = 200;
export const KEEP = 3;
const ASK_OVERLAP = 0.2;
const ASK_DISTANCE = 0.45;
const SILENT_DISTANCE = 0.12;
const SILENT_TITLE_DISTANCE = 0.3;
// The deadline signal is the judge's clock; this only bounds a call made with an already-long deadline.
const JUDGE_CALL_TIMEOUT_MS = 60_000;

type Candidate = { row: MemoryRow; exact: boolean; sameTitle: boolean; distance: number | null; overlap: number };

const textOf = (r: { title: string; content: string }) => `${r.title}\n${r.content}`;
const byDistance = (a: Candidate, b: Candidate) => (a.distance ?? Infinity) < (b.distance ?? Infinity) ? -1 : (a.distance ?? Infinity) > (b.distance ?? Infinity) ? 1 : 0;

/** Spec §10.3 step 2: same-title rows plus the nearest (or most recent) ones, ranked exact → same title → distance → overlap. */
export function rank(rows: MemoryRow[], masked: Pick<MemoryInput, "title" | "content">, vector: Float32Array | null): Candidate[] {
  const text = textOf(masked);
  const nTitle = normalizeText(masked.title);
  const nText = normalizeText(text);
  const words = wordSet(text);
  const scored = rows.map((row): Candidate => {
    const d = vector && row.embedding?.length === vector.length ? 1 - cosine(vector, row.embedding) : NaN;
    return { row, exact: normalizeText(textOf(row)) === nText, sameTitle: normalizeText(row.title) === nTitle, distance: Number.isNaN(d) ? null : d, overlap: overlap(words, wordSet(textOf(row))) };
  });
  const pool = new Set([...scored.filter((c) => c.sameTitle).slice(0, SAME_TITLE_LIMIT), ...(vector ? [...scored].sort(byDistance).slice(0, NEAREST) : scored.slice(0, RECENT))]);
  return [...pool].sort((a, b) => Number(b.exact) - Number(a.exact) || Number(b.sameTitle) - Number(a.sameTitle) || byDistance(a, b) || b.overlap - a.overlap);
}

const askable = (c: Candidate) => c.sameTitle || c.overlap >= ASK_OVERLAP || (c.distance !== null && c.distance < ASK_DISTANCE);
/** Rule 4: a silent judge may say `same`, never `conflict`. */
const silentVerdict = (c: Candidate): Relationship => (c.distance !== null && (c.distance < SILENT_DISTANCE || (c.sameTitle && c.distance < SILENT_TITLE_DISTANCE)) ? "same" : "distinct");

/** Spec §10.3 step 6: a content hash, so the same memory from the same transcript gets the same key. */
export function idempotencyKey(m: { kind: string; title: string; content: string }): string {
  return createHash("sha256").update(`${m.kind}\x1f${m.title}\x1f${m.content}`).digest("hex");
}

/** `save` with one decision per call. */
export const saveMemory = (deps: SaveDeps, input: MemoryInput): Promise<SaveDecision> => decided(deps, () => save(deps, input));

/** Records a candidate the hard rules refused (Stage 2 §6), with one decision: no embedding, no judge. */
export const rejectMemory = (deps: SaveDeps, input: MemoryInput, reason: RejectReason): Promise<SaveDecision> =>
  decided(deps, async () => refuse(deps, input, reason, { judge: "not_asked", judgeMs: 0, candidates: 0 }));

/**
 * The rejected row and its idempotency pair in one transaction. The key is prefixed: a second refusal of the same item writes nothing, and a refusal never
 * blocks the same memory when a later pass of that conversation returns it valid.
 */
function refuse(deps: SaveDeps, input: MemoryInput, reason: RejectReason, base: Pick<SaveDecision, "judge" | "judgeMs" | "candidates" | "best">): SaveDecision {
  const { store } = deps;
  const conversation = input.source_conversation_id;
  const key = input.idempotency_key === undefined || conversation === undefined ? null : `rejected:${input.idempotency_key}`;
  const decision = store.tx((): SaveDecision => {
    const seen = key && (store.db.prepare("select memory_id from memory_saves where source_conversation_id = ? and idempotency_key = ?").get(conversation!, key) as { memory_id: string } | undefined);
    if (seen) return { outcome: "unchanged", memoryId: seen.memory_id, ...base, relationship: reason };
    const row = store.reject(input, reason, deps.source);
    if (key) store.db.prepare("insert into memory_saves(source_conversation_id, idempotency_key, memory_id, outcome, at) values (?, ?, ?, 'rejected', ?)").run(conversation!, key, row.id, new Date().toISOString());
    return { outcome: "rejected", memoryId: row.id, ...base, relationship: reason };
  });
  deps.log(decision);
  return decision;
}

/** Runs one save and records its decision: the outcome, or `failed` (then the error is rethrown). */
async function decided(deps: SaveDeps, run: () => Promise<SaveDecision>): Promise<SaveDecision> {
  // shortcut: a caller with onDecision and no source is recorded as cli; every M6 caller passes its source
  const decide = (d: Omit<DecisionRecord, "source" | "reflectionRunId">) => deps.onDecision?.({ source: deps.source ?? "cli", reflectionRunId: deps.reflectionRunId ?? null, ...d });
  let decision: SaveDecision;
  try {
    decision = await run();
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    decide({ outcome: "failed", memoryId: null, errorCode: typeof code === "string" ? code : "save.failed" });
    throw e;
  }
  const { outcome, memoryId, relationship, judge, judgeMs, candidates, best } = decision;
  decide({ outcome, memoryId, relationship, judge, judgeMs, candidates, best: best ?? null, errorCode: null });
  return decision;
}

async function save(deps: SaveDeps, input: MemoryInput): Promise<SaveDecision> {
  const { store, source } = deps;
  // Rule 0: a key already saved from this conversation (a retried reflection pass) writes nothing.
  const scoped = input.idempotency_key !== undefined && input.source_conversation_id !== undefined;
  if (scoped) {
    const seen = store.db.prepare("select memory_id from memory_saves where source_conversation_id = ? and idempotency_key = ?").get(input.source_conversation_id!, input.idempotency_key!) as { memory_id: string } | undefined;
    if (seen) {
      const decision: SaveDecision = { outcome: "unchanged", memoryId: seen.memory_id, relationship: "none", judge: "not_asked", judgeMs: 0, candidates: 0 };
      deps.log(decision);
      return decision;
    }
  }
  const today = deps.today();
  const incoming: MemoryInput = { ...input, valid_from: input.valid_from ?? today };
  // The store masks what it writes; the judge, the embedding and every comparison see the same masked text.
  const masked: MemoryInput = { ...incoming, title: store.mask(incoming.title), content: store.mask(incoming.content) };
  const vector = deps.embedOf ? await deps.embedOf(textOf(masked)).catch(() => null) : null;

  const ranked = rank(store.candidates(incoming.project), masked, vector);
  const top = ranked.slice(0, KEEP);
  const exact = top.find((c) => c.exact);
  // Rows of the item's own project first: a global (or other-scope) row is never rewritten from here, so its own match must win.
  const own = (c: Candidate) => Number(c.row.project === incoming.project);
  // Only reflection may be refused, and it asks with no neighbour too: what the user typed, or what was admitted before, is never refused here.
  const mayRefuse = source === "reflection";
  const always = mayRefuse || source === "direct"; // direct: the judge also names the kind
  // A judge that is asked anyway sees the nearest rows however far: "very short" and "several paragraphs" are 0.65 apart (eval-admission, 2026-12-27).
  const asked = exact ? [] : top.filter((c) => always || askable(c)).sort((a, b) => own(b) - own(a));
  const ask = !exact && (always || asked.length > 0);
  let judgeMs = 0;
  let verdict: Verdict | null = null;
  if (ask) {
    const deadline = AbortSignal.timeout(deps.judgeTimeoutMs ?? JUDGE_TIMEOUT_MS);
    const t0 = Date.now();
    // The deadline is enforced here, so a judge that ignores its signal or throws synchronously is silent, never a hang.
    verdict = await new Promise<Verdict | null>((resolve) => {
      deadline.addEventListener("abort", () => resolve(null), { once: true });
      Promise.resolve().then(() => deps.judge(masked, asked.map((c) => c.row), deadline)).then(resolve, () => resolve(null));
    });
    judgeMs = Date.now() - t0;
    // spec §5.2: needs_project refuses only an item headed for the user level; one headed for a project already is in one
    if (verdict?.label === "reject" && verdict.reason === "needs_project" && incoming.project !== null) verdict = { label: "distinct" };
    if (verdict?.label === "reject" && verdict.reason === "needs_project" && deps.projectHere) return save({ ...deps, projectHere: undefined }, { ...input, project: deps.projectHere });
  }
  if (source === "direct" && verdict?.kind) incoming.kind = verdict.kind;
  const silent = ask && verdict === null;
  // A silent judge may find a duplicate by distance; it never supersedes and never refuses. A target that is not a neighbour is no hit.
  const hit = silent ? asked.find((c) => silentVerdict(c) === "same") : asked.find((c) => c.row.id === verdict?.target);
  const relation: Relationship = !hit ? "distinct" : silent || verdict!.label === "duplicate" ? "same" : verdict!.label === "update" ? "conflict" : "distinct";
  // spec §5.2 direct path: in a real project, who the person is and how they work goes to the user level (a space keeps its own), unless it matches a row of the project, which it updates there
  if (source === "direct" && incoming.project !== null && !isSpaceProject(incoming.project) && USER_KINDS.includes(incoming.kind) && hit?.row.project !== incoming.project) incoming.project = null;

  const best = top[0];
  const base = {
    relationship: exact ? "same" : asked.length ? relation : "none",
    judge: !ask ? "not_asked" : silent ? "silent" : relation,
    judgeMs,
    candidates: ranked.length,
    ...(best ? { best: { id: best.row.id, distance: best.distance, overlap: best.overlap, sameTitle: best.sameTitle } } : {}),
  } satisfies Partial<SaveDecision>;
  if (mayRefuse && verdict?.label === "reject") return refuse(deps, incoming, verdict.reason ?? "other", { ...base, judge: "reject" });
  if (mayRefuse && verdict?.label === "one_off") return refuse(deps, incoming, "one_off", { ...base, judge: "one_off" });
  // The one-off guard (§7) runs before the scope check below: against a global rule the exception would otherwise be stored as a row of its own.
  if (mayRefuse && relation === "conflict" && (hit!.row.kind === "preference" || hit!.row.kind === "constraint") && oneOffQuote(incoming.quote ?? "")) return refuse(deps, incoming, "one_off", base);
  // Reflection never changes a standing protection, also of another level: the change waits in the Inbox as unsafe, for the person to admit (2026-12-31, eval-admission case 21).
  if (mayRefuse && relation === "conflict" && hit!.row.kind === "constraint") return refuse(deps, incoming, "unsafe", base);
  const done = (outcome: SaveDecision["outcome"], memoryId: string) => {
    const decision: SaveDecision = { outcome, memoryId, ...base };
    // `or ignore`: another process may have saved the same pair while this one waited on the judge.
    if (scoped)
      store.db.prepare("insert or ignore into memory_saves(source_conversation_id, idempotency_key, memory_id, outcome, at) values (?, ?, ?, ?, ?)").run(input.source_conversation_id!, input.idempotency_key!, memoryId, outcome, new Date().toISOString());
    return decision;
  };

  // The store write and the idempotency pair commit together: a failed pair insert undoes the write, so a retry saves once.
  const decision = store.tx((): SaveDecision => {
    if (exact) return done("unchanged", exact.row.id);
    // A global row (or any row of another scope) is never rewritten by a save from a project: spec §10.1, only a move can change it.
    const foreign = hit !== undefined && hit.row.project !== incoming.project;
    // A global (or other-scope) row is not touched at all, not even its confidence: spec §10.1, only a move changes it.
    if (hit && relation === "same" && foreign) return done("unchanged", hit.row.id);
    if (hit && relation === "same") {
      const have = wordSet(hit.row.content);
      const want = wordSet(masked.content);
      const added = [...want].filter((w) => !have.has(w)).length;
      const dropped = [...have].filter((w) => !want.has(w)).length;
      const changed = added > dropped;
      store.merge(hit.row.id, { ...(changed ? { title: incoming.title, content: incoming.content, embedding: vector, quote: incoming.quote ?? null } : {}), confidenceDelta: 5, material: changed }, "same", source);
      return done(changed ? "updated" : "unchanged", hit.row.id);
    }
    // An update across kinds keeps both rows: a project rule never replaces the fact beside it (2026-12-31); the one-off guard above still saw the conflict.
    if (hit && relation === "conflict" && !foreign && hit.row.kind === incoming.kind) {
      if (incoming.valid_from! <= today) return done("superseded", store.supersede(hit.row.id, incoming, vector, "conflict", source).live.id);
      return done("scheduled", store.schedule(hit.row.id, incoming, vector, "conflict", source).id);
    }
    // A new value dated later waits as scheduled (spec §10.2); with no active row to point at, the worker promotes it through a save (dueUnlinked).
    const future = incoming.valid_from! > today;
    return done(future ? "scheduled" : "created", store.insert(incoming, vector, future ? "scheduled" : "active", null, source).id);
  });
  deps.log(decision);
  return decision;
}

/** A user's correction (M6 §9.1): the new text embedded, then `store.correct` with source `correction`; the judge is never asked. */
export async function correctMemory(deps: SaveDeps, id: string, input: { title?: string; content: string; valid_from?: string }): Promise<ReturnType<MemoryStore["correct"]>> {
  const { store } = deps;
  const row = store.get(id);
  // not found or not active: the store's refusal, before any embedding is paid for
  if (row?.state !== "active") return store.correct(id, input, null, deps.today(), "correction");
  const title = input.title === undefined ? row.title : store.mask(input.title);
  const vector = deps.embedOf ? await deps.embedOf(`${title}\n${store.mask(input.content)}`).catch(() => null) : null;
  const out = store.correct(id, input, vector, deps.today(), "correction");
  const memoryId = "live" in out ? out.live.id : out.scheduled.id;
  deps.onDecision?.({ source: "correction", outcome: "live" in out ? "superseded" : "scheduled", relationship: "conflict", judge: "not_asked", memoryId });
  return out;
}

/** The configured judge model (`direct`: with the direct path's prompt) through `complete`; null on any throw (timeout, abort, bad response) or unreadable answer. */
export function makeJudge(own: OwnCallDeps, judgeModel: string, today: () => string, direct = false): Judge {
  return async (incoming, neighbours, deadline) => {
    try {
      const prompt = judgePrompt(incoming, neighbours, today(), direct);
      const req = { model: judgeModel, ...prompt, maxTokens: 1024, temperature: 0, purpose: "judge" as const, timeoutMs: JUDGE_CALL_TIMEOUT_MS, signal: deadline };
      // reasoning off, as reflection and the classifier; a model where reasoning is mandatory answers 400 to that, so ask once more as before.
      const out = await complete(own, { ...req, reasoning: "off" }).catch((e) => (e?.code === "upstream.http_400" ? complete(own, req) : Promise.reject(e)));
      return readVerdict(out.text);
    } catch {
      return null;
    }
  };
}
