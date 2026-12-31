import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Config } from "../core/config.ts";
import type { EventInput } from "../store/events.ts";
import { complete, type Completion, type OwnCallDeps } from "../models/llm.ts";
import type { TypedError } from "../store/record.ts";
import { latestDecision } from "../routing/router.ts";
import { JSON_ONLY_NUDGE, reflectionPrompt } from "./prompts.ts";
import { admission, decodeQuote, levelOf } from "./admit.ts";
import { idempotencyKey, rejectMemory, saveMemory, type SaveDecision, type SaveDeps } from "./save.ts";
import { memoryProject } from "./scope.ts";
import type { MemoryInput, MemoryKind } from "./store.ts";
import { namedIn } from "../core/tool-name.ts";

/** `userText`: the chunk's masked USER texts joined by "\n" (what a quote must be found in); never the assistant context line. */
export type Transcript = { text: string; userText: string; fromTurn: number; toTurn: number; turns: number; withheld: { count: number; names: string[] } };

export const WITHHELD_LINE = "[result withheld: web content]";

const CUT = 2000;
const CONTEXT_CUT = 300; // reflection mode: the assistant's previous message, as context only
const HEAD = 4000;
const TAIL = 8000;
const CHUNK_CHARS = HEAD + TAIL; // the pre-chunking head + tail: one chunk costs what one pass cost before M10 Stage 1b
const MAX_CHUNKS = 4; // bounds a pass to four calls; the next pass continues after the last chunk returned

/** Anthropic content[] text blocks joined by "\n", else OpenAI choices[0].message.content; "" when neither or the JSON is unreadable. */
function replyText(responseJson: string): string {
  try {
    const r = JSON.parse(responseJson) as { content?: { type?: string; text?: unknown }[]; choices?: { message?: { content?: unknown } }[] } | null;
    if (Array.isArray(r?.content)) return r.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    const c = r?.choices?.[0]?.message?.content;
    return typeof c === "string" ? c : "";
  } catch {
    return "";
  }
}

/**
 * The turns after `afterTurn` (through `toTurn` when given), from already-masked columns only, cut after masking (spec §10.5 step 2), as
 * turn-aligned chunks of at most CHUNK_CHARS characters, at most MAX_CHUNKS of them (the turns after those are not returned); `[]` when
 * there is no turn. A turn longer than a chunk is its own chunk, cut to head 4,000 + "…" + tail 8,000. A tool named in `withheldTools`
 * keeps its name and loses its result (M7 §5); `withheld` counts per chunk.
 * `reflection` (memory Stage 2, A3): only the user's lines count as evidence, so a turn is `USER: <text>` preceded by one
 * `ASSISTANT (context, not evidence): <text>` line, the last assistant text of the previous turn cut to 300 characters (looked up even when
 * that turn is before `afterTurn`; none for a conversation's first turn); no other ASSISTANT lines, no TOOL lines, so `withheld` stays 0.
 * The default keeps every line: the routing judge (judge.ts) reads the answers.
 */
export function buildTranscript(db: DatabaseSync, conversationId: string, afterTurn: number, toTurn?: number, withheldTools: string[] = [], reflection = false): Transcript[] {
  const upTo = toTurn === undefined ? "" : " and idx <= ?";
  const turns = db.prepare(`select id, idx, prompt_text from turns where conversation_id = ? and idx > ?${upTo} order by idx`).all(conversationId, afterTurn, ...(toTurn === undefined ? [] : [toTurn])) as {
    id: string; idx: number; prompt_text: string | null;
  }[];
  const requests = db.prepare("select id, response_json from requests where turn_id = ? and origin = 'client' order by seq");
  const tools = db.prepare("select name, result_text from tool_calls where request_id = ? order by rowid");
  const previous = db.prepare(
    "select r.response_json from requests r join turns p on p.id = r.turn_id where p.conversation_id = ? and p.idx = (select max(idx) from turns where conversation_id = ? and idx < ?) and r.origin = 'client' and r.response_json is not null order by r.seq desc",
  );
  const chunks: Transcript[] = [];
  let chunk: Transcript | null = null;
  for (const t of turns) {
    const user = (t.prompt_text ?? "").slice(0, CUT);
    const lines = [`USER: ${user}`];
    const withheld = { count: 0, names: [] as string[] };
    if (reflection) {
      const context = (previous.all(conversationId, conversationId, t.idx) as { response_json: string }[]).map((r) => replyText(r.response_json)).find(Boolean);
      if (context) lines.unshift(`ASSISTANT (context, not evidence): ${context.slice(0, CONTEXT_CUT)}`);
    }
    for (const r of reflection ? [] : (requests.all(t.id) as { id: string; response_json: string | null }[])) {
      const text = r.response_json === null ? "" : replyText(r.response_json);
      if (text) lines.push(`ASSISTANT: ${text.slice(0, CUT)}`);
      for (const c of tools.all(r.id) as { name: string; result_text: string | null }[]) {
        if (!namedIn(withheldTools, c.name)) lines.push(`TOOL ${c.name}: ${c.result_text ?? ""}`);
        else {
          lines.push(`TOOL ${c.name}: ${WITHHELD_LINE}`);
          withheld.count++;
          if (!withheld.names.includes(c.name)) withheld.names.push(c.name);
        }
      }
    }
    const whole = lines.join("\n");
    const text = whole.length > CHUNK_CHARS ? `${whole.slice(0, HEAD)}\n…\n${whole.slice(-TAIL)}` : whole; // a cut turn is still over CHUNK_CHARS, so it never shares a chunk
    if (chunk && chunk.text.length + 1 + text.length > CHUNK_CHARS) {
      chunks.push(chunk);
      chunk = null;
      if (chunks.length === MAX_CHUNKS) return chunks;
    }
    if (!chunk) chunk = { text, userText: user, fromTurn: t.idx, toTurn: t.idx, turns: 1, withheld };
    else {
      chunk.text += `\n${text}`;
      chunk.userText += `\n${user}`;
      chunk.toTurn = t.idx;
      chunk.turns++;
      chunk.withheld.count += withheld.count;
      for (const name of withheld.names) if (!chunk.withheld.names.includes(name)) chunk.withheld.names.push(name);
    }
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

/** sha256 hex of the reflection system prompt: which prompt a run used (reflection_run_meta). */
export function promptHash(system: string): string {
  return createHash("sha256").update(system).digest("hex");
}

/** `level`: user = true of the person in every project; here = this conversation's project (spec §5.2). */
export type ReflectedMemory = { kind: MemoryKind; title: string; content: string; about: "user" | "other_person" | "world" | "task"; quote: string; once: boolean; level: "user" | "here"; valid_from?: string };
/** `invalidItems` is non-enumerable, so M3's `toEqual` on the whole result still holds; `invalid` is its length. */
export type Parsed = { ok: true; memories: ReflectedMemory[]; invalid: number; invalidItems: { item: unknown; reason: string }[] } | { ok: false };

const realDate = (s: string) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const oneLine = z.string().transform((s) => s.trim().replace(/\s*[\r\n]+\s*/g, " "));
const Item = z.object({
  kind: z.enum(["fact", "preference", "procedure", "contact", "identity", "project", "constraint"]),
  about: z.enum(["user", "other_person", "world", "task"]),
  quote: z.string().min(1).max(300), // kept as written: the quote check (admit.ts) normalizes, parsing does not touch the user's words
  once: z.boolean().default(false),
  level: z.enum(["user", "here"]).catch("here"), // a reply without it, or with any other word, must never leak to the user level
  title: oneLine.pipe(z.string().min(1).max(200)),
  content: oneLine.pipe(z.string().min(1).max(1000)),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate).nullish(),
});

/** The object from `start` to its matching "}", braces inside strings skipped; null when it never closes. */
function objectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** A JSON object text, trailing commas outside strings removed; undefined when it does not parse. */
function looseJson(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    return JSON.parse(json.replace(/("(?:[^"\\]|\\.)*")|,\s*(?=[}\]])/g, (_, s: string | undefined) => s ?? ""));
  } catch {
    return undefined;
  }
}

/** The `memories` value of a JSON object text; undefined when it does not parse. */
const memoriesOf = (json: string | null): unknown => (looseJson(json) as { memories?: unknown } | null | undefined)?.memories;

/** Tolerant reading of a reflection reply (spec §10.5 step 4): ok:false only when no `memories` array can be read at all. */
export function parseReflection(text: string, max: number): Parsed {
  // The object around each "memories" in turn, so other braces in the prose do not matter; first "{" to last "}" as the fallback.
  let items: unknown;
  for (let key = text.indexOf('"memories"'); key >= 0 && !Array.isArray(items); key = text.indexOf('"memories"', key + 1)) {
    const open = text.lastIndexOf("{", key);
    if (open >= 0) items = memoriesOf(objectAt(text, open));
  }
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (!Array.isArray(items) && first >= 0 && last > first) items = memoriesOf(text.slice(first, last + 1));
  if (!Array.isArray(items)) return { ok: false };
  const memories: ReflectedMemory[] = [];
  const invalidItems: { item: unknown; reason: string }[] = [];
  for (const item of items) {
    const noQuote = typeof item !== "object" || item === null || typeof (item as { quote?: unknown }).quote !== "string" || (item as { quote: string }).quote === "";
    const r = Item.safeParse(item);
    if (noQuote) invalidItems.push({ item, reason: "quote_missing" });
    else if (!r.success) invalidItems.push({ item, reason: r.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ") });
    else if (memories.length < max) {
      const m: ReflectedMemory = { kind: r.data.kind, title: r.data.title, content: r.data.content, about: r.data.about, quote: r.data.quote, once: r.data.once, level: r.data.level };
      if (r.data.valid_from) m.valid_from = r.data.valid_from;
      memories.push(m);
    }
  }
  return Object.defineProperty({ ok: true as const, memories, invalid: invalidItems.length }, "invalidItems", { value: invalidItems }) as Parsed;
}

export type Outcome = { task: "done" | "partial" | "failed" | "unclear"; labelOk: 0 | 1 | null; note: string };
const OutcomeShape = z.object({ task: z.enum(["done", "partial", "failed", "unclear"]), label_ok: z.unknown(), note: z.unknown() });

/**
 * Routing ladder §6.4: the reply's `outcome` object, read on its own so it never touches the memories. null when there is none or its task
 * is not one of the four; a label_ok that is not a boolean is null, a note that is not a string is "", a note is cut at 200 characters (as the classifier's reason).
 */
export function parseOutcome(text: string): Outcome | null {
  for (const m of text.matchAll(/"outcome"\s*:\s*\{/g)) {
    const r = OutcomeShape.safeParse(looseJson(objectAt(text, m.index + m[0].length - 1)));
    if (r.success) return { task: r.data.task, labelOk: typeof r.data.label_ok === "boolean" ? (r.data.label_ok ? 1 : 0) : null, note: typeof r.data.note === "string" ? r.data.note.trim().slice(0, 200) : "" };
  }
  return null;
}

export type ReflectionRun = {
  id: string; conversation_id: string; at: string; from_turn: number; to_turn: number; turns: number;
  memories_returned: number; saved: number; unchanged: number; failed: number; rejected: number;
  parse_ok: boolean; attempts: number; failure: "parse" | "save" | "call" | null;
  model: string; usage_input: number | null; usage_output: number | null; ms: number;
};
/** One reflection call. Reasoning off, as the classifier: on 2026-12-16 a reasoning model spent the 2,048-token cap thinking and answered nothing (56 of 208 calls). A model where reasoning is mandatory answers 400 to that; ask it once more as before. */
export function askReflection(own: OwnCallDeps, model: string, system: string, user: string): Promise<Completion> {
  const req = { model, system, user, maxTokens: 2048, temperature: 0, purpose: "reflection" as const, timeoutMs: 60_000 };
  return complete(own, { ...req, reasoning: "off" }).catch((e) => (e?.code === "upstream.http_400" ? complete(own, req) : Promise.reject(e)));
}

export type ReflectDeps = {
  db: DatabaseSync;
  /** complete() with memory.reflection_model, purpose "reflection", maxTokens 2048, timeoutMs 60_000, bound to that conversation; its row carries the run id. */
  ask: (conversationId: string, system: string, user: string, runId: string) => Promise<Completion>;
  /** judge and embedOf bound to that conversation and run; store is the server's MemoryStore; source "reflection", reflectionRunId and onDecision set. */
  saveDeps: (conversationId: string, runId: string) => SaveDeps;
  model: string;
  maxMemories: number;
  today: () => string;
  now: () => string;
  mask: (text: string) => string;
  failuresDir: string;
  log: (line: TypedError | ReflectionRun | SaveDecision) => void;
  /** memory.withheld_tools: tool names whose results never reach the model. */
  withheldTools: string[];
  /** config.clients: whose profiles are agents (`recordedByOf`); absent = none. */
  clients?: Config["clients"];
  /** `profileDefaults(config)`: a conversation in one of these projects reflects as one with no project; absent = none. */
  profileDefaults?: string[];
  /** eventSink().event: one reflection.results_withheld per run that withheld anything. */
  event?: (e: EventInput) => void;
};

/** Stage 2 §10: the agent profile whose token opened the conversation (its first client request), else null: a chat profile, or none, is the user. */
export function recordedByOf(db: DatabaseSync, conversationId: string, clients: Config["clients"] = {}): string | null {
  const first = db.prepare("select m.profile from requests r left join request_meta m on m.request_id = r.id where r.conversation_id = ? and r.origin = 'client' order by r.seq limit 1").get(conversationId) as { profile: string | null } | undefined;
  return first?.profile && Object.hasOwn(clients, first.profile) && clients[first.profile]!.mode === "agent" ? first.profile : null;
}

export const PARK_AFTER = 3;

const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
const retryable = (e: unknown) => (e as { retry?: unknown } | null)?.retry === "backoff" || /database is locked|SQLITE_BUSY/.test(e instanceof Error ? e.message : String(e));
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One pass over a conversation's unreflected turns (spec §10.5 steps 2–6), one ask per chunk (M10 Stage 1b); the caller holds the claim. null when there is nothing to reflect. */
export async function reflectConversation(deps: ReflectDeps, conversationId: string): Promise<ReflectionRun | null> {
  const { db } = deps;
  const conv = db.prepare("select project, reflected_through from conversations where id = ?").get(conversationId) as { project: string | null; reflected_through: number } | undefined;
  if (!conv) return null;
  const chunks = buildTranscript(db, conversationId, conv.reflected_through, undefined, deps.withheldTools, true);
  if (!chunks.length) return null;
  const recordedBy = recordedByOf(db, conversationId, deps.clients);
  const project = memoryProject(conv.project, deps.profileDefaults ?? []); // null: no project, so only the user level (spec §5.2)
  const t0 = Date.now();
  const run: ReflectionRun = {
    id: `ref_${randomBytes(8).toString("hex")}`, conversation_id: conversationId, at: deps.now(),
    from_turn: chunks[0]!.fromTurn, to_turn: chunks[0]!.toTurn, turns: 0,
    memories_returned: 0, saved: 0, unchanged: 0, failed: 0, rejected: 0, parse_ok: false, attempts: 0, failure: null,
    model: deps.model, usage_input: null, usage_output: null, ms: 0,
  };
  let system = "";
  let rawReplyPath: string | null = null;
  let saveDeps: SaveDeps | undefined;
  const withheld = { count: 0, names: [] as string[] };
  let parsedChunks = 0;
  let parseFailed = false;
  let saveFailed = false;
  // the last chunk handled (parsed, or parse failed) with every save so far good: where a call failure on a later chunk may leave the watermark
  let safeThrough: number | null = null;
  // routing ladder §6.4: a conversation whose latest decision has a rung is graded, one outcome per parsed chunk
  const decision = latestDecision(db, conversationId);
  const ladder = decision?.rung !== undefined && decision.family ? { family: decision.family, rung: decision.rung, score: decision.score ?? null } : undefined;
  const graded: (Outcome & { model: string })[] = [];
  let outcomeMissing = false;
  const lastServed = db.prepare(
    "select r.served_model from requests r join turns t on t.id = r.turn_id where t.conversation_id = ? and t.idx between ? and ? and r.origin = 'client' and r.served_model is not null order by t.idx desc, r.seq desc limit 1",
  );

  for (const [n, chunk] of chunks.entries()) {
    run.to_turn = chunk.toTurn;
    run.turns += chunk.turns;
    withheld.count += chunk.withheld.count;
    for (const name of chunk.withheld.names) if (!withheld.names.includes(name)) withheld.names.push(name);
    const prompt = reflectionPrompt(chunk.text, deps.today(), deps.maxMemories, ladder);
    system = prompt.system;
    let parsed: Parsed = { ok: false };
    let out: Completion | null = null;
    for (const user of [prompt.user, `${prompt.user}\n\n${JSON_ONLY_NUDGE}`]) {
      run.attempts++;
      try {
        out = await deps.ask(conversationId, system, user, run.id);
      } catch (e) {
        const t = e as Partial<TypedError>;
        deps.log({ code: "reflection.call_failed", owner: t.owner ?? "commons", retry: t.retry ?? "unknown", message: messageOf(e) });
        run.failure = "call";
        break;
      }
      run.usage_input = run.attempts === 1 ? out.usage.input : sum(run.usage_input, out.usage.input);
      run.usage_output = run.attempts === 1 ? out.usage.output : sum(run.usage_output, out.usage.output);
      parsed = parseReflection(out.text, deps.maxMemories);
      if (parsed.ok) break;
      deps.log({ code: "reflection.parse_failed", owner: "provider", retry: "input_change", length: out.text.length } as TypedError);
    }
    if (run.failure === "call") break; // the chunks before this one are saved and idempotent; this one and the rest wait for the next pass
    if (!parsed.ok) {
      // the dump is evidence, not the pass: a disk error is logged, never thrown, or no run row and no watermark would be written and the next poll would pay for the same chunk again
      try {
        mkdirSync(deps.failuresDir, { recursive: true });
        // the first failure of a from_turn keeps M3's name (a later chunk adds -c<n>); a repeat adds the run id instead of overwriting it
        const text = deps.mask(out!.text);
        const base = `${conversationId}-${run.from_turn}${n ? `-c${n + 1}` : ""}`;
        let name = `${base}.txt`;
        try {
          writeFileSync(join(deps.failuresDir, name), text, { flag: "wx" });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          name = `${base}-${run.id}.txt`;
          writeFileSync(join(deps.failuresDir, name), text);
        }
        rawReplyPath ??= `${basename(deps.failuresDir)}/${name}`; // relative to data_dir; the first failed chunk's file
      } catch (e) {
        deps.log({ code: "reflection.dump_failed", owner: "commons", retry: "never", message: messageOf(e) });
      }
      parseFailed = true;
      if (run.failure === null) run.failure = "parse"; // a save failure outranks it: the watermark must not move past the lost save
      continue; // safeThrough stays before this chunk: a first parse failure is tried again (B8)
    }
    parsedChunks++;
    if (ladder) {
      const o = parseOutcome(out!.text);
      const model = (lastServed.get(conversationId, chunk.fromTurn, chunk.toTurn) as { served_model: string } | undefined)?.served_model;
      if (o && model) graded.push({ ...o, model });
      else outcomeMissing = true; // no readable outcome (or no served model to grade): the memories below save as always
    }
    run.memories_returned += parsed.memories.length + parsed.invalid;
    run.failed += parsed.invalid;
    saveDeps ??= deps.saveDeps(conversationId, run.id);
    for (const _ of parsed.invalidItems) saveDeps.onDecision?.({ source: "reflection", reflectionRunId: run.id, outcome: "invalid", errorCode: "reflection.invalid_item" });
    for (const m of parsed.memories) {
      const target = levelOf(m, project);
      const input: MemoryInput = {
        kind: m.kind, title: m.title, content: m.content, project: "refuse" in target ? project : target.project,
        source_conversation_id: conversationId, confidence: 55, idempotency_key: idempotencyKey(m), quote: decodeQuote(m.quote),
        ...(recordedBy ? { recorded_by: recordedBy } : {}),
      };
      if (m.valid_from) input.valid_from = m.valid_from;
      try {
        const refused = admission(m, chunk.userText, deps.mask) ?? ("refuse" in target ? target.refuse : null);
        const d = refused ? await rejectMemory(saveDeps, input, refused) : await saveMemory(input.project === null && project !== null ? { ...saveDeps, projectHere: project } : saveDeps, input);
        if (d.outcome === "unchanged") run.unchanged++;
        else if (d.outcome === "rejected") run.rejected++;
        else run.saved++;
      } catch (e) {
        const again = retryable(e);
        deps.log({ code: "reflection.save_failed", owner: "commons", retry: again ? "backoff" : "never", message: messageOf(e) });
        run.failed++;
        if (again) {
          run.failure = "save";
          saveFailed = true;
        }
      }
    }
    if (!saveFailed && !parseFailed) safeThrough = chunk.toTurn;
  }
  run.parse_ok = parsedChunks > 0 && !parseFailed;
  run.ms = Date.now() - t0;

  db.exec("begin");
  try {
    db.prepare(
      `insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, failure, model, usage_input, usage_output, ms, rejected, outcome_missing)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(run.id, run.conversation_id, run.at, run.from_turn, run.to_turn, run.turns, run.memories_returned, run.saved, run.unchanged, run.failed, run.parse_ok ? 1 : 0, run.attempts, run.failure, run.model, run.usage_input, run.usage_output, run.ms, run.rejected,
      ladder && parsedChunks ? (outcomeMissing ? 1 : 0) : null); // null: not a ladder chat, or no chunk parsed (nothing to grade)
    const outcome = db.prepare("insert into route_outcomes(id, conversation_id, decision_id, at, source, model_graded, task, label_ok, note, grader_model, reflection_run_id) values (?, ?, ?, ?, 'reflection', ?, ?, ?, ?, ?, ?)");
    for (const o of graded) outcome.run(`ro_${randomBytes(8).toString("hex")}`, conversationId, decision!.id, run.at, o.model, o.task, o.labelOk, o.note, deps.model, run.id);
    db.prepare("insert into reflection_run_meta(reflection_run_id, prompt_hash, raw_reply_path) values (?, ?, ?)").run(run.id, promptHash(system), rawReplyPath);
    if (run.failure === null) {
      db.prepare("update conversations set reflected_through = ?, last_failure = null where id = ?").run(run.to_turn, conversationId);
    } else if (run.failure === "parse") {
      // B8: the chunk is given up only on its second parse failure (an earlier run of this conversation with the same from_turn); the first leaves
      // the watermark after the chunks that went through, and pickConversation (it parks on 'save' only) picks the conversation again on a later poll
      const again = db.prepare("select 1 from reflection_runs where conversation_id = ? and from_turn = ? and failure = 'parse' and id != ?").get(conversationId, run.from_turn, run.id);
      db.prepare("update conversations set reflected_through = ?, last_failure = 'parse' where id = ?").run(again ? run.to_turn : (safeThrough ?? conv.reflected_through), conversationId);
    } else if (run.failure === "save") {
      // Parks at every PARK_AFTER-th save failure in a row on this from_turn, so after an un-park (`reflect --now`) the count starts over.
      // A `call` failure never parks (§10.5 step 5; the picker backs it off) and neither counts nor breaks the streak.
      const recent = db.prepare("select failure from reflection_runs where conversation_id = ? and from_turn = ? and coalesce(failure, '') != 'call' order by rowid desc").all(conversationId, run.from_turn) as { failure: string | null }[];
      const streak = recent.findIndex((r) => r.failure !== "save");
      if ((streak < 0 ? recent.length : streak) % PARK_AFTER === 0)
        db.prepare("update conversations set last_failure = ? where id = ?").run(run.failure, conversationId);
    } else if (safeThrough !== null) {
      // a call failure after at least one chunk went through: those chunks' memories are saved, so the next pass starts after them
      db.prepare("update conversations set reflected_through = ? where id = ?").run(safeThrough, conversationId);
    }
    db.exec("commit");
  } catch (e) {
    db.exec("rollback");
    throw e;
  }
  if (withheld.count > 0) deps.event?.({ kind: "reflection", code: "reflection.results_withheld", refId: run.id, conversationId, json: withheld });
  deps.log(run);
  return run;
}
