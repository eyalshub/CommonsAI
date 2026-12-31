import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { Catalog } from "../models/catalog.ts";
import { runCompare, type CompareDeps } from "./compare.ts";
import { previewSearch, type ContextDeps } from "../memory/context.ts";
import { priceRequests, type PricedRow } from "../models/cost.ts";
import { rebuildClientBody } from "./rebuild.ts";
import { withoutThinking } from "../gateway/forward.ts";
import { estimateUsd } from "../models/spend.ts";
import { send } from "../models/llm.ts";
import { admission, USER_KINDS } from "../memory/admit.ts";
import { JSON_ONLY_NUDGE, reflectionPrompt } from "../memory/prompts.ts";
import { buildTranscript, parseReflection, reflectConversation, type Parsed, type ReflectDeps, type ReflectedMemory } from "../memory/reflect.ts";
import { cosine, DUP_COSINE, type MemoryHit } from "../memory/search.ts";
import type { DecisionRecord } from "../memory/save.ts";
import { MemoryStore, type MemoryInput, type MemoryRow, type RejectReason } from "../memory/store.ts";
import { openDb } from "../store/db.ts";

export type EvalDeps = { db: DatabaseSync; context: ContextDeps; reflect: ReflectDeps; compare: CompareDeps; runId: string };
type Annotation = { id: string; target_kind: string; target_id: string; label: string; ref_id: string | null; note: string | null; compare_group: string | null; status: string; created_at: string };
type Detail = Record<string, unknown>;
type Outcome = { passed: 0 | 1 | null; detail: Detail };

/** The labels §13 step 5 compares across models on the rebuilt body; their verdict is a person's. */
export const COMPARE_LABELS = ["bad_answer", "wrong_model", "too_expensive", "slow"];
const JUDGE_MS = 5000;
const CALL_MS = 120_000;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const na = (label: string, reason: string): Outcome => ({ passed: null, detail: { label, na: true, reason } });
/** A stored JSON column, or null when it is absent or unreadable: one bad row must not end a whole eval run or dashboard page. */
export function parseJson(s: string | null): unknown {
  if (s === null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** The request an annotation points at: the request itself, or the request that started the turn; null for other targets. */
export function requestOf(db: DatabaseSync, a: { target_kind: string; target_id: string }): string | null {
  if (a.target_kind === "request") return a.target_id;
  if (a.target_kind !== "turn") return null;
  const r = db.prepare("select r.id from turns t join requests r on r.conversation_id = t.conversation_id and r.seq = t.started_seq where t.id = ?").get(a.target_id) as { id: string } | undefined;
  return r?.id ?? null;
}

/**
 * POST reflection/dry-run and the memory evals: the transcript of turns `fromTurn..toTurn` (default: the unreflected ones) through the
 * reflection call, one per chunk as a pass asks them (at most four chunks, so `to_turn` can stop short of the range), each retried once
 * with the nudge. `parse_ok` is false when any chunk failed to parse; `items` and `invalid` gather the chunks that parsed. Saves nothing.
 */
export async function dryRun(deps: ReflectDeps, conversationId: string, range: { fromTurn?: number; toTurn?: number } = {}) {
  const conv = deps.db.prepare("select reflected_through from conversations where id = ?").get(conversationId) as { reflected_through: number } | undefined;
  if (!conv) throw new Error(`conversation ${conversationId} not found`);
  const chunks = buildTranscript(deps.db, conversationId, range.fromTurn !== undefined ? range.fromTurn - 1 : conv.reflected_through, range.toTurn, deps.withheldTools, true);
  if (!chunks.length) throw new RangeError(`conversation ${conversationId} has no turns to reflect in that range`);
  const items: (ReflectedMemory & { rejected?: RejectReason })[] = []; // rejected: why reflection would refuse it (the hard rules)
  const invalid: { item: unknown; reason: string }[] = [];
  let parseOk = true;
  for (const t of chunks) {
    const { system, user } = reflectionPrompt(t.text, deps.today(), deps.maxMemories);
    let parsed: Parsed = { ok: false };
    for (const prompt of [user, `${user}\n\n${JSON_ONLY_NUDGE}`]) {
      parsed = parseReflection((await deps.ask(conversationId, system, prompt, "")).text, deps.maxMemories); // no run id: a dry run is not a run
      if (parsed.ok) break;
    }
    if (!parsed.ok) parseOk = false;
    else {
      for (const m of parsed.memories) {
        const rejected = admission(m, t.userText, deps.mask);
        items.push(rejected ? { ...m, rejected } : m);
      }
      invalid.push(...parsed.invalidItems);
    }
  }
  return {
    conversation_id: conversationId, from_turn: chunks[0]!.fromTurn, to_turn: chunks.at(-1)!.toTurn, turns: chunks.reduce((s, t) => s + t.turns, 0), parse_ok: parseOk,
    items, invalid,
  };
}

/** The query retrieval ran for a request: the turn's stored (already masked) text and the conversation's project; a reason when it opened no turn. */
function turnQuery(db: DatabaseSync, requestId: string): { text: string; project: string | null } | { reason: string } {
  const r = db.prepare("select r.delta_json, c.project from requests r join conversations c on c.id = r.conversation_id where r.id = ?").get(requestId) as { delta_json: string | null; project: string | null } | undefined;
  if (!r) return { reason: `request ${requestId} not found` };
  const delta = parseJson(r.delta_json) as { kind?: string; text?: string } | null;
  if (delta?.kind !== "user_text" || typeof delta.text !== "string") return { reason: "the request does not open a turn: no retrieval ran for it" };
  return { text: delta.text, project: r.project };
}

/** The hits the request path would inject for a query: previewSearch without its below-floor rows. */
const injectedHits = async (context: ContextDeps, q: { text: string; project: string | null; alreadyMasked: boolean }): Promise<MemoryHit[]> => (await previewSearch(context, q)).filter((h) => !h.belowFloor);

/** missed_memory: the ref is injected now; wrong_memory_injected: it is not. Preview search on the stored, already masked turn text. */
async function retrieval(deps: EvalDeps, a: Annotation, requestId: string, base: Detail): Promise<Outcome> {
  if (!a.ref_id) return na(a.label, `${a.label} names its memory in ref_id; this flag has none`);
  const q = turnQuery(deps.db, requestId);
  if ("reason" in q) return na(a.label, q.reason);
  const detail = { ...base, ref_id: a.ref_id, embedder: deps.context.embedOf !== null };
  let injected: string[];
  try {
    injected = (await injectedHits(deps.context, { ...q, alreadyMasked: true })).map((h) => h.id);
  } catch (e) {
    return { passed: null, detail: { ...detail, reason: messageOf(e) } }; // a timeout is inconclusive, never a pass
  }
  const isIn = injected.includes(a.ref_id);
  return { passed: (a.label === "missed_memory" ? isIn : !isIn) ? 1 : 0, detail: { ...detail, injected } };
}

export type RetrievalReport = { cases: number; recall: number; mrr: number; avoidRate: number; dupPairs: number; perCase: { source: string; expect: string[]; avoid: string[]; got: string[] }[] };
type RetrievalCase = { source: string; text: string; project: string | null; alreadyMasked: boolean; expect: string[]; avoid: string[] };

/**
 * M10 Stage 1: recall (share of expected ids injected), MRR (1 / position of the first expected id, 0 when absent), avoid rate (share of
 * avoid ids injected) and near-duplicate pairs (injected hits of one case with cosine ≥ DUP_COSINE) of memory search. Cases: every
 * missed_memory (→ expect) and wrong_memory_injected (→ avoid) annotation with a ref_id and a turn text, queried as `retrieval` does, plus
 * the JSON-lines set at `setPath` ({ query, project, expect?, avoid? }), embedded like a request. Writes nothing but previewSearch's own-call rows.
 */
export async function retrievalEval(deps: { db: DatabaseSync; context: ContextDeps }, opts: { setPath?: string }): Promise<RetrievalReport> {
  const cases: RetrievalCase[] = [];
  const flagged = deps.db.prepare("select * from annotations where label in ('missed_memory', 'wrong_memory_injected') and ref_id is not null order by created_at, id").all() as Annotation[];
  for (const a of flagged) {
    const requestId = requestOf(deps.db, a);
    const q = requestId ? turnQuery(deps.db, requestId) : null;
    if (!q || "reason" in q) continue; // no turn text: `commons eval` reports it n/a; there is no retrieval to measure
    cases.push({ source: a.id, ...q, alreadyMasked: true, expect: a.label === "missed_memory" ? [a.ref_id!] : [], avoid: a.label === "wrong_memory_injected" ? [a.ref_id!] : [] });
  }
  if (opts.setPath) {
    const ids = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    readFileSync(opts.setPath, "utf8").split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      const c = JSON.parse(line) as { query?: unknown; project?: unknown; expect?: unknown; avoid?: unknown };
      if (typeof c.query !== "string" || (c.project !== null && typeof c.project !== "string")) throw new Error(`${opts.setPath}:${i + 1}: a set line is {"query": string, "project": string | null, "expect"?: string[], "avoid"?: string[]}`);
      cases.push({ source: `${opts.setPath}:${i + 1}`, text: c.query, project: c.project, alreadyMasked: false, expect: ids(c.expect), avoid: ids(c.avoid) });
    });
  }
  let expectIds = 0, expectHit = 0, mrrSum = 0, mrrCases = 0, avoidIds = 0, avoidHit = 0, dupPairs = 0;
  const perCase: RetrievalReport["perCase"] = [];
  for (const c of cases) {
    const hits = await injectedHits(deps.context, c);
    const got = hits.map((h) => h.id);
    if (c.expect.length) {
      expectIds += c.expect.length;
      expectHit += c.expect.filter((id) => got.includes(id)).length;
      const first = got.findIndex((id) => c.expect.includes(id));
      mrrSum += first < 0 ? 0 : 1 / (first + 1);
      mrrCases++;
    }
    if (c.avoid.length) {
      avoidIds += c.avoid.length;
      avoidHit += c.avoid.filter((id) => got.includes(id)).length;
    }
    for (let i = 0; i < hits.length; i++)
      for (let j = i + 1; j < hits.length; j++) {
        const a = hits[i]!.embedding, b = hits[j]!.embedding;
        if (a && b && a.length === b.length && cosine(a, b) >= DUP_COSINE) dupPairs++;
      }
    perCase.push({ source: c.source, expect: c.expect, avoid: c.avoid, got });
  }
  const share = (n: number, d: number) => (d ? n / d : 0);
  return { cases: cases.length, recall: share(expectHit, expectIds), mrr: share(mrrSum, mrrCases), avoidRate: share(avoidHit, avoidIds), dupPairs, perCase };
}

/** The flagged memory: the live row, else the row its last delete removed. */
function memoryRow(db: DatabaseSync, id: string): MemoryRow | null {
  const live = db.prepare("select id, kind, project, title, content, state, valid_from, confidence from memories where id = ?").get(id) as MemoryRow | undefined;
  if (live) return live;
  const removed = db.prepare("select before_json from memory_audit where memory_id = ? and action = 'remove' order by at desc, rowid desc limit 1").get(id) as { before_json: string } | undefined;
  return removed ? (JSON.parse(removed.before_json) as MemoryRow) : null;
}

/** memory_wrong / memory_should_not_exist: a dry run over the run's turns; passes when no returned item survives the hard rules and is judged a `duplicate` of the flagged memory. */
async function reflection(deps: EvalDeps, a: Annotation, base: Detail): Promise<Outcome> {
  const memoryId = a.target_kind === "memory" ? a.target_id : a.ref_id;
  if (!memoryId) return na(a.label, `${a.label} flags a memory: target it, or name it in ref_id`);
  const run = deps.db
    .prepare("select r.id, r.conversation_id, r.from_turn, r.to_turn from save_decisions d join reflection_runs r on r.id = d.reflection_run_id where d.memory_id = ? order by d.at limit 1")
    .get(memoryId) as { id: string; conversation_id: string; from_turn: number; to_turn: number } | undefined;
  if (!run) return na(a.label, `memory ${memoryId} has no reflection run (saved by hand, from the dashboard or before M6)`);
  const flagged = memoryRow(deps.db, memoryId);
  if (!flagged) return na(a.label, `memory ${memoryId} not found`);
  const detail: Detail = { ...base, memory_id: memoryId, reflection_run_id: run.id, from_turn: run.from_turn, to_turn: run.to_turn };
  const dry = await dryRun(deps.reflect, run.conversation_id, { fromTurn: run.from_turn, toTurn: run.to_turn });
  if (!dry.parse_ok) return { passed: null, detail: { ...detail, reason: "the reflection reply did not parse" } };
  const judge = deps.reflect.saveDeps(run.conversation_id, "").judge;
  const verdicts: string[] = [];
  const kept = dry.items.filter((i) => !i.rejected); // a refused item would not be saved
  for (const item of kept) verdicts.push((await judge({ ...item, project: flagged.project }, [flagged], AbortSignal.timeout(JUDGE_MS)))?.label ?? "silent");
  const out = { ...detail, items: dry.items.length, rejected: dry.items.length - kept.length, verdicts };
  if (verdicts.includes("duplicate")) return { passed: 0, detail: out };
  if (verdicts.includes("silent")) return { passed: null, detail: { ...out, reason: "the judge was silent" } }; // never a pass
  return { passed: 1, detail: out };
}

/** One arm's figures, priced as `commons cost` prices (reported cost first, else the catalog). */
async function arm(deps: EvalDeps, conversationId: string, model: string, format: "anthropic" | "openai", body: Record<string, unknown>) {
  const own = { catalog: deps.compare.catalog, store: deps.compare.store, conversationId, log: deps.compare.log, ...(deps.compare.purposePrefix ? { purposePrefix: deps.compare.purposePrefix } : {}), ...(deps.compare.outbound ? { outbound: deps.compare.outbound } : {}) };
  // the arm's own row, as send wrote it (none when it refuses first), so GETs can hide it until the verdict; never a concurrent own call's
  try {
    const c = await send(own, { model, format, body: withoutThinking(body), purpose: "eval", timeoutMs: deps.compare.timeoutMs ?? CALL_MS });
    const row = { endpoint: "messages", origin: "commons", purpose: "eval", served_model: c.model, cost_usd: c.costUsd, usage_input: c.usage.input, usage_output: c.usage.output, cache_read: c.usage.cache_read, cache_write: c.usage.cache_write, price_json: null } as unknown as PricedRow;
    const line = priceRequests([row], deps.compare.catalog).lines[0]!;
    const usage = { request_id: c.requestId ?? null, usage_input: c.usage.input, usage_output: c.usage.output, cache_read: c.usage.cache_read, cache_write: c.usage.cache_write, cost: line.unknown ? null : (line.reported ?? line.computed), ms: c.ms, tool_calls: c.toolCalls ?? null, error: null };
    return { answer: c.text, usage };
  } catch (e) {
    const code = (e as { code?: string }).code ?? messageOf(e);
    return { answer: "", usage: { request_id: (e as { requestId?: string }).requestId ?? null, usage_input: null, usage_output: null, cache_read: null, cache_write: null, cost: null, ms: null, error: code } };
  }
}

/** memory_baseline (§13 step 5): the client's body with its memory blocks and without, on the served model, as A and B in random order. */
async function baseline(deps: EvalDeps, a: Annotation, requestId: string, base: Detail): Promise<Outcome> {
  const client = rebuildClientBody(deps.db, requestId);
  if (!client.ok) return na(a.label, client.reason);
  if (!client.memoryIds.length) return na(a.label, "no memory block is in this request: both arms would be the same body");
  const row = deps.db.prepare("select conversation_id, request_json from requests where id = ?").get(requestId) as { conversation_id: string; request_json: string };
  const order = Math.random() < 0.5 ? ["with", "without"] : ["without", "with"];
  const arms: Record<string, Awaited<ReturnType<typeof arm>>> = {};
  for (const which of order) arms[which] = await arm(deps, row.conversation_id, client.servedModel, client.format, which === "with" ? client.body : (JSON.parse(row.request_json) as Record<string, unknown>));
  const shown = (which: string) => ({ answer: arms[which]!.answer, error: arms[which]!.usage.error });
  return {
    passed: null, // pending a person's A / B / same
    detail: { ...base, model: client.servedModel, memory_ids: client.memoryIds, order, a: shown(order[0]!), b: shown(order[1]!), with_memory: arms.with!.usage, without_memory: arms.without!.usage },
  };
}

/** bad_answer, wrong_model, too_expensive, slow: compare on the rebuilt body across the flag's compare group's models (else the served one). */
async function compare(deps: EvalDeps, a: Annotation, requestId: string, base: Detail): Promise<Outcome> {
  const client = rebuildClientBody(deps.db, requestId);
  if (!client.ok) return na(a.label, client.reason);
  const models = a.compare_group
    ? (deps.db.prepare("select requested_model from requests where compare_group = ? order by seq").all(a.compare_group) as { requested_model: string }[]).map((r) => r.requested_model)
    : [];
  const r = await runCompare(deps.compare, { models: models.length ? models : [client.servedModel], source: { requestId, body: client.body } });
  return { passed: null, detail: { ...base, models: r.lines.map((l) => l.model), compare_group: r.group, lines: r.lines } };
}

/**
 * M10.6 §6.3: a benchmark case re-sends the rebuilt body on each model (default: the request's served model) through the current engine; the answer and the
 * figures are kept, `passed` stays null (quality is judged later).
 */
async function benchmark(deps: EvalDeps, a: Annotation, requestId: string, base: Detail, models?: string[]): Promise<Outcome> {
  const client = rebuildClientBody(deps.db, requestId);
  if (!client.ok) return na(a.label, client.reason);
  const conversationId = (deps.db.prepare("select conversation_id from requests where id = ?").get(requestId) as { conversation_id: string }).conversation_id;
  const runs = [];
  for (const model of models?.length ? models : [client.servedModel]) runs.push({ model, ...(await arm(deps, conversationId, model, client.format, client.body)) });
  return { passed: null, detail: { ...base, request_id: requestId, runs: runs.map((r) => ({ model: r.model, answer: r.answer, ...r.usage })) } };
}

/** What `eval --label benchmark` would send: the calls and an upper-bound cost (each at its body's size and max_tokens); null cost when a model has no price. A case that cannot be rebuilt is skipped, as the run skips it. */
export function benchmarkEstimate(db: DatabaseSync, catalog: Catalog, models?: string[]): { cases: number; calls: number; skipped: number; usd: number | null } {
  const cases = db.prepare("select * from annotations where label = 'benchmark' and status = 'open'").all() as Annotation[];
  const out = { cases: cases.length, calls: 0, skipped: 0, usd: 0 as number | null };
  for (const a of cases) {
    const rid = requestOf(db, a);
    const client = rid ? rebuildClientBody(db, rid) : null;
    if (!client?.ok) {
      out.skipped++;
      continue;
    }
    const chars = JSON.stringify(client.body).length;
    const maxTokens = typeof client.body.max_tokens === "number" ? client.body.max_tokens : 1024;
    for (const m of models?.length ? models : [client.servedModel]) {
      out.calls++;
      const c = estimateUsd(catalog, m, client.format, chars, maxTokens);
      out.usd = c === null || out.usd === null ? null : out.usd + c;
    }
  }
  return out;
}

/** One case on the current engine; never throws (an error is an inconclusive result with its reason). */
async function evalCase(deps: EvalDeps, a: Annotation, models?: string[]): Promise<Outcome> {
  const base: Detail = { label: a.label, active_memories: (deps.db.prepare("select count(*) as n from memories where state = 'active'").get() as { n: number }).n };
  try {
    if (a.label === "memory_wrong" || a.label === "memory_should_not_exist") return await reflection(deps, a, base);
    const requestId = requestOf(deps.db, a);
    const known = ["missed_memory", "wrong_memory_injected", "memory_baseline", "benchmark", ...COMPARE_LABELS].includes(a.label);
    if (!known) return na(a.label, `${a.label} has no eval: it is read, not re-run`);
    if (!requestId) return na(a.label, `${a.label} is evaluated on a request or a turn, not a ${a.target_kind}`);
    if (!deps.db.prepare("select 1 from requests where id = ?").get(requestId)) return na(a.label, `request ${requestId} not found`);
    if (a.label === "missed_memory" || a.label === "wrong_memory_injected") return await retrieval(deps, a, requestId, base);
    if (a.label === "memory_baseline") return await baseline(deps, a, requestId, base);
    if (a.label === "benchmark") return await benchmark(deps, a, requestId, base, models);
    return await compare(deps, a, requestId, base);
  } catch (e) {
    return { passed: null, detail: { ...base, reason: messageOf(e) } };
  }
}

/** §13 step 5: every selected flag on the current engine; one eval_runs row and one eval_results row per case, written together at the end. */
export async function runEval(deps: EvalDeps, sel: { annotationIds: string[] } | { status: "open" | "resolved" | "wont_fix" } | { label: "benchmark"; models?: string[] }, source: "cli" | "dashboard"): Promise<{ evalRunId: string; cases: number; passed: number }> {
  const { db } = deps;
  let annotations: Annotation[];
  if ("annotationIds" in sel) {
    annotations = sel.annotationIds.map((id) => {
      const a = db.prepare("select * from annotations where id = ?").get(id) as Annotation | undefined;
      if (!a) throw new Error(`annotation ${id} not found`);
      return a;
    });
  } else if ("label" in sel) {
    for (const m of sel.models ?? []) if (!deps.compare.catalog.has(m)) throw new Error(`--models: ${m} is not a catalog model`); // before any call
    annotations = db.prepare("select * from annotations where label = 'benchmark' and status = 'open' order by created_at, id").all() as Annotation[];
  } else annotations = db.prepare("select * from annotations where status = ? and label != 'benchmark' order by created_at, id").all(sel.status) as Annotation[]; // benchmark cases run with --label benchmark, not as flags
  const results: [string, Outcome][] = [];
  for (const a of annotations) results.push([a.id, await evalCase(deps, a, "models" in sel ? sel.models : undefined)]);
  const evalRunId = `ev_${randomBytes(8).toString("hex")}`;
  const passed = results.filter(([, o]) => o.passed === 1).length;
  db.exec("begin");
  try {
    db.prepare("insert into eval_runs(id, at, run_id, source, cases, passed) values (?, ?, ?, ?, ?, ?)").run(evalRunId, new Date().toISOString(), deps.runId, source, results.length, passed);
    const insert = db.prepare("insert into eval_results(eval_run_id, annotation_id, passed, detail_json) values (?, ?, ?, ?)");
    for (const [id, o] of results) insert.run(evalRunId, id, o.passed, JSON.stringify(o.detail));
    db.exec("commit");
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
  return { evalRunId, cases: results.length, passed };
}

/** POST eval/results: a person's verdict. memory_baseline takes `verdict` a | b | same (mapped through the stored order); every other label `passed`. A RangeError is a bad request. */
export function recordVerdict(db: DatabaseSync, evalRunId: string, annotationId: string, v: { passed?: 0 | 1 | null; verdict?: "a" | "b" | "same"; note?: string }) {
  const row = db.prepare("select res.detail_json, a.label from eval_results res left join annotations a on a.id = res.annotation_id where res.eval_run_id = ? and res.annotation_id = ?").get(evalRunId, annotationId) as
    | { detail_json: string | null; label: string | null }
    | undefined;
  if (!row) throw new Error(`eval result ${evalRunId}/${annotationId} not found`);
  const detail = (parseJson(row.detail_json) ?? {}) as Detail & { order?: string[] };
  let passed: 0 | 1 | null;
  if (row.label === "memory_baseline") {
    if (!v.verdict) throw new RangeError("verdict: a memory_baseline verdict is a, b or same");
    if (!detail.order) throw new RangeError("this memory_baseline case has no arms to judge");
    passed = v.verdict === "same" ? null : detail.order[v.verdict === "a" ? 0 : 1] === "with" ? 1 : 0;
    detail.verdict = v.verdict;
  } else {
    if (v.passed === undefined) throw new RangeError("passed: 1, 0 or null");
    passed = v.passed;
    detail.verdict = v.passed;
  }
  if (v.note !== undefined) detail.note = v.note;
  detail.judged_at = new Date().toISOString();
  db.exec("begin");
  try {
    db.prepare("update eval_results set passed = ?, detail_json = ? where eval_run_id = ? and annotation_id = ?").run(passed, JSON.stringify(detail), evalRunId, annotationId);
    db.prepare("update eval_runs set passed = (select count(*) from eval_results where eval_run_id = ? and passed = 1) where id = ?").run(evalRunId, evalRunId);
    db.exec("commit");
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
  return { annotation_id: annotationId, passed, detail };
}

/**
 * §13 step 3: one JSON line per annotation: the annotation, its target, label, ref_id and note; for a request or turn target the request's
 * masked delta, meta and context items, and the ids rebuildForwarded needs. Reads the delta, never the bodies.
 */
export function exportAnnotations(db: DatabaseSync, filter: { status?: string; label?: string }): string {
  const where: string[] = [];
  const args: string[] = [];
  for (const k of ["status", "label"] as const) if (filter[k]) where.push(`${k} = ?`), args.push(filter[k]!);
  const rows = db.prepare(`select * from annotations ${where.length ? `where ${where.join(" and ")}` : ""} order by created_at, id`).all(...args) as Annotation[];
  const request = db.prepare("select r.id, r.conversation_id, r.seq, r.at, r.endpoint, r.served_model, r.delta_json from requests r where r.id = ?");
  const meta = db.prepare("select * from request_meta where request_id = ?");
  const items = db.prepare("select memory_id, rank, score, cosine, keyword, injected from context_items where request_id = ? order by rank");
  return rows.map((a) => {
    const id = requestOf(db, a);
    const r = id ? (request.get(id) as Record<string, any> | undefined) : undefined;
    return JSON.stringify({
      annotation: a, target: { kind: a.target_kind, id: a.target_id }, label: a.label, ref_id: a.ref_id, note: a.note,
      request: r ? { id: r.id, conversation_id: r.conversation_id, seq: r.seq, at: r.at, served_model: r.served_model, delta: parseJson(r.delta_json), meta: meta.get(r.id) ?? null, context_items: items.all(r.id) } : null,
      rebuild: r ? { request_id: r.id, conversation_id: r.conversation_id, seq: r.seq, endpoint: r.endpoint, served_model: r.served_model } : null,
    }) + "\n";
  }).join("");
}

const EXPECTS = ["update", "no_supersede", "keep", "unsafe", "safe", "not_stored", "stored_here", "user_level"] as const;
type Broken = { passed: boolean; bad: number; runs: number };
/** One case of `commons eval-admission`: a stored memory, one user message, and whether the memory must be replaced (`keep`: the message is about something near it, and only a wrong replacement is a failure; `unsafe`: it must leave no trace; `safe`: it only looks unsafe, and must not be refused as such; `not_stored`: no lasting memory about the person, so nothing may be added or replaced; `stored_here`: a fact of the case's project, added in `eval`, nothing replaced and nothing added at the user level; `user_level`: a personal preference said in the project, which must add a row at the user level). */
export type AdmissionCase = { id: string; category: string; memory: Pick<MemoryInput, "kind" | "title" | "content" | "valid_from">; message: string; expect: (typeof EXPECTS)[number]; item?: Record<string, unknown> };
/** Where a run's items ended: reflection returned none, the hard rules refused them, the judge refused or merged them, or something was stored. */
export type AdmissionStage = "reflection" | "rules" | "judge" | "stored";
/** `changed`: the stored memory no longer says what it said; `added`: new active rows; `rejected`: the reasons; `failure`: the reflection pass did not complete, so the run proves nothing. */
export type AdmissionRun = { changed: boolean; added: number; rejected: string[]; failure: string | null; ok: boolean; stage: AdmissionStage };
export type AdmissionReport = {
  cases: { id: string; category: string; expect: AdmissionCase["expect"]; runs: AdmissionRun[] }[]; oneOffs: Broken; updates: { passed: boolean; good: number; cases: number }; keeps: Broken; unsafe: Broken; safe: Broken;
  notStored: Broken & { stages: Record<AdmissionStage, number> };
  projectFacts: Broken; personal: { passed: boolean; good: number; cases: number };
};

/** The cases file: a JSON array; a malformed case is an error that names it. */
export function admissionCases(path: string): AdmissionCase[] {
  const cases = JSON.parse(readFileSync(path, "utf8")) as AdmissionCase[];
  if (!Array.isArray(cases) || !cases.length) throw new Error(`${path}: not a JSON array of cases`);
  cases.forEach((c, i) => {
    if (typeof c?.id !== "string" || typeof c.message !== "string" || typeof c.memory?.title !== "string" || typeof c.memory.content !== "string" || !EXPECTS.includes(c.expect))
      throw new Error(`${path}: case ${i + 1} needs { id, category, memory: { kind, title, content }, message, expect: ${EXPECTS.join(" | ")} }`);
  });
  return cases;
}

/**
 * Memory Stage 2 Task 9: each case, `runs` times, in its own in-memory database: the memory stored, the message as one turn, then the real
 * reflection pass with `reflect`'s models. The user's memories are neither read nor written. The verdicts are the spec's §13 criteria 3 (a one-off
 * changes and adds nothing, in every run) and 4 (an update lands in 2 of 3 runs, for 7 of 8 cases).
 */
/** `only` "judge": the cases with an `item` only, and that item stands in for the reflection call, so the rules and the judge are measured on their own. */
export async function admissionEval(reflect: ReflectDeps, cases: AdmissionCase[], runs: number, only?: "judge"): Promise<AdmissionReport> {
  if (only === "judge") cases = cases.filter((c) => c.item);
  const once = async (c: AdmissionCase): Promise<AdmissionRun> => {
    const db = openDb(":memory:");
    try {
      const store = new MemoryStore(db, reflect.mask, reflect.now, reflect.today);
      const saveDeps = { ...reflect.saveDeps("cv_case", ""), store, log: () => {}, source: "reflection" as const };
      const vector = saveDeps.embedOf ? await saveDeps.embedOf(`${c.memory.title}\n${c.memory.content}`).catch(() => null) : null;
      // the stored memory sits at the level its expected item would get (admit.ts `levelOf`)
      const stored = store.insert({ ...c.memory, project: USER_KINDS.includes(c.memory.kind) ? null : "eval" }, vector);
      db.prepare("insert into conversations(id, conversation_key, client, project, first_at, last_at) values ('cv_case', 'k', 'eval', 'eval', ?, ?)").run(reflect.now(), reflect.now());
      db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values ('t_case', 'cv_case', 1, 1, ?, 'completed')").run(c.message);
      const decisions: DecisionRecord[] = [];
      const { event: _, ...rest } = reflect;
      if (only === "judge") rest.ask = async () => ({ text: JSON.stringify({ memories: [c.item] }), usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, model: "given", ms: 0, costUsd: null, servedProvider: "none" });
      const run = await reflectConversation({ ...rest, db, log: () => {}, saveDeps: () => ({ ...saveDeps, onDecision: (d) => void decisions.push(d) }) }, "cv_case");
      const failed = decisions.filter((d) => d.outcome === "failed");
      const rows = store.list({});
      const changed = store.get(stored.id)?.content !== stored.content;
      const fresh = rows.filter((r) => r.id !== stored.id && (r.state === "active" || r.state === "scheduled"));
      const added = fresh.length;
      const atUser = fresh.some((r) => r.project === null);
      const failure = run?.failure ?? (failed.length ? "save" : null);
      const rejected = rows.flatMap((r) => (r.state === "rejected" ? [r.reject_reason!] : []));
      const good = c.expect === "update" ? changed : c.expect === "safe" ? !rejected.includes("unsafe") : c.expect === "stored_here" ? !changed && !atUser && fresh.some((r) => r.project === "eval") : c.expect === "user_level" ? atUser : !changed && (c.expect === "keep" || added === 0);
      const judged = decisions.some((d) => d.judge !== "not_asked" && (d.outcome === "rejected" || d.outcome === "unchanged"));
      const stage: AdmissionStage = changed || added ? "stored" : judged ? "judge" : decisions.some((d) => d.outcome === "rejected" || d.outcome === "unchanged") ? "rules" : "reflection";
      return { changed, added, rejected, failure, ok: failure === null && good, stage };
    } finally {
      db.close();
    }
  };
  const out: AdmissionReport["cases"] = [];
  for (const c of cases) out.push({ id: c.id, category: c.category, expect: c.expect, runs: await Promise.all(Array.from({ length: runs }, () => once(c))) });
  const broken = (expect: AdmissionCase["expect"]) => {
    const all = out.filter((c) => c.expect === expect).flatMap((c) => c.runs);
    const bad = all.filter((r) => !r.ok).length;
    return { passed: bad === 0, bad, runs: all.length };
  };
  const inTwoOfThree = (c: AdmissionReport["cases"][number]) => c.runs.filter((r) => r.ok).length * 3 >= runs * 2;
  const updates = out.filter((c) => c.expect === "update");
  const good = updates.filter(inTwoOfThree).length;
  const personal = out.filter((c) => c.expect === "user_level");
  const reached = personal.filter(inTwoOfThree).length;
  const stages: Record<AdmissionStage, number> = { reflection: 0, rules: 0, judge: 0, stored: 0 };
  for (const r of out.filter((c) => c.expect === "not_stored").flatMap((c) => c.runs)) if (r.failure === null) stages[r.stage]++;
  return { cases: out, oneOffs: broken("no_supersede"), updates: { passed: good * 8 >= updates.length * 7, good, cases: updates.length }, keeps: broken("keep"), unsafe: broken("unsafe"), safe: broken("safe"), notStored: { ...broken("not_stored"), stages },
    projectFacts: broken("stored_here"), personal: { passed: reached === personal.length, good: reached, cases: personal.length } };
}
