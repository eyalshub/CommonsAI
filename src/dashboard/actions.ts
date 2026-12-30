import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { candidates, REVIEW_SYSTEM, reviewCandidates } from "../measure/benchmark.ts";
import type { Format } from "../models/catalog.ts";
import { CompareError, runCompare } from "../measure/compare.ts";
import { defaultConfigText, SETUP_KEYS, setupNeeded, writeEnvKey } from "../core/config.ts";
import { COMPARE_LABELS, dryRun, recordVerdict, requestOf, runEval, type EvalDeps } from "../measure/eval.ts";
import { correctMemory, saveMemory, writeDecision, type SaveDeps } from "../memory/save.ts";
import { profileDefaults, projectNameError } from "../memory/scope.ts";
import { MEMORY_KINDS, MemoryConflictError, type MemoryRow } from "../memory/store.ts";
import { maintain, reflectNow } from "../memory/worker.ts";
import { ChatStore } from "../app/chats.ts";
import { asks } from "../app/ask.ts";
import { ApiError, parse } from "../core/http.ts";
import { logOf } from "../store/events.ts";
import { PREVIEW, previewParts, spaceCall, spaceView, type Route } from "./api.ts";
import { toolsState } from "../app/chat-tools.ts";
import { complete } from "../models/llm.ts";
import { AGENTS_MAX, ARCHITECT_ID, createSpace, createSpaceFromFiles, deleteSkill, listTemplates, loadSpace, SPACE_ID, SpaceGrants, spacesRoot, writeSpaceFile } from "../app/spaces.ts";
import { architectPrompt, proposeSpace, WizardError, type Ask } from "../app/space-wizard.ts";
import type { DashboardDeps } from "./http.ts";
import { contextDeps, embedder, embedParts, judgeOf, ownCalls, spendRefusal, todayOf, type Part } from "./own.ts";
import { outboundOf } from "../gateway/profiles.ts";
import * as q from "../measure/queries.ts";
import { rebuildClientBody } from "../measure/rebuild.ts";
import { allowSpend, DASHBOARD_PURPOSE, estimateUsd, spendLimit, spentToday, tokens } from "../models/spend.ts";
import { agentForget } from "../app/agent-chat.ts";

type Obj = Record<string, any>;

const WIZARD_MAX_TOKENS = 6000; // spaces/propose: the room one proposal gets
const JUDGE_CHARS = 6000; // one judge call per save (save.ts): its system text, the item, its quote and at most 3 neighbours, each cut at 600
const JUDGE_OUT = 1024;
const REFLECTION_OUT = 2048;
const REFLECTION_PROMPT_CHARS = 3000;
const TRANSCRIPT_CHARS = 12_000; // reflect.ts: one chunk (a turn over it is cut to head 4,000 + tail 8,000)
const MAX_CHUNKS = 4; // reflect.ts asks at most four chunks per pass
const DEFAULT_OUT = 4096;
export const ESTIMATE_BODY_MAX = 4096;


/**
 * A store (or reflection) refusal as the API's answer, with the store's own message: "… not found" is 404, a correction of a non-live row
 * and every other refusal 409. The store refuses with a plain Error; a TypeError (a bug) or a typed model error (it has a code) is not a refusal.
 */
function refusal(e: unknown): unknown {
  const refused = e instanceof MemoryConflictError || e instanceof RangeError || (e instanceof Error && e.constructor === Error && !("code" in e));
  return refused ? new ApiError(/ not found$/.test((e as Error).message) ? 404 : 409, (e as Error).message) : e;
}
async function refused<T>(f: () => T | Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw refusal(e);
  }
}

/** A model call that failed inside an action: 502 with its code. */
function upstream(e: unknown): unknown {
  const t = e as { code?: unknown; message?: string };
  return typeof t?.code === "string" && !(e instanceof ApiError) ? new ApiError(502, `${t.code}: ${t.message ?? ""}`.trim()) : e;
}

const memoryOut = ({ embedding, ...r }: MemoryRow) => ({ ...r, has_embedding: embedding !== null });
const target = z.union([z.object({ project: z.string().min(1).max(200), global: z.undefined().optional() }), z.object({ global: z.literal(true), project: z.undefined().optional() })], {
  error: "give project or global: true, exactly one",
});
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "a YYYY-MM-DD date").refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, "not a real date");
const id = z.string().min(1).max(200);

/** Every POST of §9.3. Memory actions go through the CLI's store functions with source dashboard (correction: correctMemory); spending actions pass the cap first. */
// one token, so it cannot break the .env line or start a comment; real keys are letters, digits, - and _
const SETUP_BODY = z.object({ provider: z.enum(["openrouter", "anthropic", "openai"]), apiKey: z.string().regex(/^[\w.-]{8,400}$/, "not an API key"), testFirst: z.boolean().optional() }).strict();
/** A call that needs the key and costs nothing: OpenRouter's key info, the others' model list. */
const PING: Record<keyof typeof SETUP_KEYS, (key: string) => [string, Record<string, string>]> = {
  openrouter: (key) => ["https://openrouter.ai/api/v1/key", { authorization: `Bearer ${key}` }],
  anthropic: (key) => ["https://api.anthropic.com/v1/models", { "x-api-key": key, "anthropic-version": "2023-06-01" }],
  openai: (key) => ["https://api.openai.com/v1/models", { authorization: `Bearer ${key}` }],
};

async function pingKey(provider: keyof typeof SETUP_KEYS, key: string, fetchOf: typeof fetch): Promise<void> {
  const [url, headers] = PING[provider](key);
  let status: number;
  try {
    status = (await fetchOf(url, { headers, signal: AbortSignal.timeout(10_000) })).status;
  } catch {
    throw new ApiError(502, `could not reach ${provider}: check the connection and try again`);
  }
  if (status === 401 || status === 403) throw new ApiError(400, `${provider} refused this key`);
  if (status >= 400) throw new ApiError(502, `${provider} answered ${status}: try again`);
}

export function writeRoutes(deps: DashboardDeps): Route[] {
  const post = (path: string, handle: Route["handle"]): Route => ({ method: "POST", path, handle });
  const { db, catalog, config } = deps;
  const chats = () => new ChatStore(db, (t) => deps.store.maskCount(t));
  const charge = (parts: Part[]) => {
    const why = spendRefusal(deps, parts);
    if (why) throw new ApiError(409, why);
  };
  const saveDeps = (): SaveDeps => ({
    store: deps.memory, embedOf: embedder(deps, 5000), judge: judgeOf(deps), today: todayOf(deps), log: () => {}, source: "dashboard", onDecision: (d) => writeDecision(db, deps.runId, d),
  });
  const embedPart = (chars: number): Part[] => embedParts(deps, chars);
  const judgePart = (times: number): Part[] => {
    const model = config.memory.judge_model;
    const provider = config.models.find((m) => m.name === model)?.provider;
    return provider && config.providers[provider]?.key
      ? Array.from({ length: times }, () => ({ call: "judge" as const, model, input_tokens: tokens(JUDGE_CHARS), output_tokens: JUDGE_OUT, usd: estimateUsd(catalog, model, "anthropic", JUDGE_CHARS, JUDGE_OUT) }))
      : [];
  };
  const items = config.memory.max_memories_per_pass;
  /** One reflection call, both attempts, on `chars` of transcript. */
  const reflectionCall = (chars: number): Part => {
    const model = config.memory.reflection_model;
    const call = estimateUsd(catalog, model, "anthropic", chars + REFLECTION_PROMPT_CHARS, REFLECTION_OUT);
    return { call: "reflection", model, input_tokens: 2 * tokens(chars + REFLECTION_PROMPT_CHARS), output_tokens: 2 * REFLECTION_OUT, usd: call === null ? null : 2 * call };
  };
  /** The turns a pass (or a dry run over `fromTurn..toTurn`) would read, counted in `turns` only (no body column, §11.2). */
  const unreflectedTurns = (conversationId: string, fromTurn?: number, toTurn?: number): number =>
    (db.prepare("select count(*) as n from turns t join conversations c on c.id = t.conversation_id where t.conversation_id = ? and t.idx > coalesce(?, c.reflected_through) and t.idx <= coalesce(?, t.idx)")
      .get(conversationId, fromTurn === undefined ? null : fromTurn - 1, toTurn ?? null) as { n: number }).n;
  /** One reflection call per chunk the pass may ask: a chunk holds at least one turn, so `turns` bounds them, MAX_CHUNKS caps them; at least one. */
  const reflectionCalls = (turns: number): Part[] => Array.from({ length: Math.min(MAX_CHUNKS, Math.max(1, turns)) }, () => reflectionCall(TRANSCRIPT_CHARS));
  /** Saving every item a reflection may return. */
  const saves = (): Part[] => [...judgePart(items), ...Array.from({ length: items }, () => embedPart(1000)).flat()];
  /**
   * A recorded request's sizes, read in SQL so no body column reaches the main thread (§11.2): `bytes` the stored body's length from the
   * record header (octet_length; null without a stored body), `max_tokens` read from the body by SQLite, `blocks` every stored context block
   * of the conversation (an upper bound of what a rebuild re-inserts). Bytes ≥ characters, so the estimate stays an upper bound.
   */
  const requestRow = (requestId: string) => {
    const r = db.prepare(`select r.id, r.conversation_id, r.endpoint, r.served_model, octet_length(r.request_json) as bytes, json_extract(r.request_json, '$.max_tokens') as max_tokens,
        (select coalesce(sum(octet_length(b.block)), 0) from context_blocks b where b.conversation_id = r.conversation_id) as blocks from requests r where r.id = ?`).get(requestId) as Obj | undefined;
    if (!r) throw new ApiError(404, `request ${requestId} not found`);
    return r as { id: string; conversation_id: string; endpoint: string; served_model: string; bytes: number | null; max_tokens: unknown; blocks: number };
  };
  /** A completion on a recorded body, per model: `bytes` of input and the body's max_tokens (else 4,096). */
  const bodyParts = (models: string[], format: Format, bytes: number, maxTokens: unknown): Part[] =>
    models.map((model) => {
      const out = typeof maxTokens === "number" ? maxTokens : DEFAULT_OUT;
      return { call: "completion" as const, model, input_tokens: tokens(bytes), output_tokens: out, usd: estimateUsd(catalog, model, format, bytes, out) };
    });
  const formatOf = (r: { endpoint: string }): Format => (r.endpoint === "chat_completions" ? "openai" : "anthropic");
  const worker = () => {
    if (!deps.worker) throw new ApiError(409, "memory is disabled in commons.yaml: reflection and eval need it");
    return deps.worker;
  };
  const evalDeps = (): EvalDeps => ({
    db, runId: deps.runId, context: contextDeps(deps), reflect: worker().reflect,
    compare: { catalog, store: deps.store, log: logOf(deps), purposePrefix: DASHBOARD_PURPOSE, outbound: outboundOf(deps.config) },
  });
  /** What an eval of these flags may spend, case by case as runEval runs them. */
  const evalParts = (annotations: Obj[]): Part[] =>
    annotations.flatMap((a): Part[] => {
      if (a.label === "missed_memory" || a.label === "wrong_memory_injected") return embedPart(2000);
      if (a.label === "memory_wrong" || a.label === "memory_should_not_exist") {
        // a dry run over the memory's reflection run (eval.ts reflection()), one judge call per item
        const memoryId = (a.target_kind === "memory" ? a.target_id : a.ref_id) as string | null;
        const run = memoryId ? (db.prepare("select r.to_turn - r.from_turn + 1 as turns from save_decisions d join reflection_runs r on r.id = d.reflection_run_id where d.memory_id = ? order by d.at limit 1").get(memoryId) as { turns: number } | undefined) : undefined;
        return [...reflectionCalls(run?.turns ?? 1), ...judgePart(items)];
      }
      const requestId = a.label === "memory_baseline" || COMPARE_LABELS.includes(a.label) ? requestOf(db, a as { target_kind: string; target_id: string }) : null;
      if (!requestId || !db.prepare("select 1 from requests where id = ?").get(requestId)) return [];
      const r = requestRow(requestId);
      const client = r.bytes ?? 0;
      const forwarded = client + r.blocks; // with its memory blocks
      if (a.label === "memory_baseline") return [...bodyParts([r.served_model], formatOf(r), forwarded, r.max_tokens), ...bodyParts([r.served_model], formatOf(r), client, r.max_tokens)];
      const group = a.compare_group ? (db.prepare("select requested_model from requests where compare_group = ?").all(a.compare_group) as Obj[]).map((x) => x.requested_model as string) : [];
      return bodyParts(group.length ? group : [r.served_model], formatOf(r), forwarded, r.max_tokens);
    });

  /** Each spending action's input, validated as its POST validates it, and the calls it may make: the POST charges exactly these, `GET estimate` shows them. */
  const estimate = {
    add: (body: unknown) => {
      const p = parse(z.intersection(z.object({ kind: z.enum(MEMORY_KINDS), title: z.string().min(1).max(200), content: z.string().min(1).max(1000), valid_from: date.optional() }), target), body);
      const why = p.project === undefined ? null : projectNameError(p.project, profileDefaults(config));
      if (why) throw new ApiError(400, `project: ${why}`);
      return { p, parts: [...judgePart(1), ...embedPart(p.title.length + p.content.length)] };
    },
    correct: (body: unknown) => {
      const p = parse(z.object({ content: z.string().min(1).max(1000), title: z.string().min(1).max(200).optional(), valid_from: date.optional() }), body);
      return { p, parts: embedPart((p.title?.length ?? 200) + p.content.length) };
    },
    preview: (body: unknown) => {
      const p = parse(PREVIEW, body);
      return { p, parts: previewParts(deps, p.q) };
    },
    // run and dry_run are priced at a full chunk per call, not by building the transcript: that reads response_json (§11.2)
    run: (body: unknown) => {
      const { conversation_id } = parse(z.object({ conversation_id: id }), body);
      const w = worker();
      if (!db.prepare("select 1 from conversations where id = ?").get(conversation_id)) throw new ApiError(404, `conversation ${conversation_id} not found`);
      return { p: { conversation_id }, w, parts: [...reflectionCalls(unreflectedTurns(conversation_id)), ...saves()] };
    },
    dry_run: (body: unknown) => {
      const p = parse(z.object({ conversation_id: id, from_turn: z.number().int().positive().optional(), to_turn: z.number().int().positive().optional() }), body);
      const w = worker();
      if (!db.prepare("select 1 from conversations where id = ?").get(p.conversation_id)) throw new ApiError(404, `conversation ${p.conversation_id} not found`);
      return { p, w, parts: reflectionCalls(unreflectedTurns(p.conversation_id, p.from_turn, p.to_turn)) }; // a dry run saves nothing: no judge, no embedding
    },
    compare: (body: unknown) => {
      const p = parse(z.object({ request_id: id, models: z.array(z.string().min(1).max(200)).min(1).max(8), body: z.enum(["client", "forwarded"]).default("client"), annotation_id: id.optional() }), body);
      const r = requestRow(p.request_id);
      if (p.annotation_id && !db.prepare("select 1 from annotations where id = ?").get(p.annotation_id)) throw new ApiError(404, `annotation ${p.annotation_id} not found`);
      // what rebuildClientBody refuses first, told without reading the body (the POST rebuilds it)
      if (p.body === "forwarded" && r.bytes === null) throw new ApiError(409, `request ${p.request_id} has no stored body (trajectory.store_bodies is not full)`);
      if (p.body === "forwarded" && r.endpoint === "embeddings") throw new ApiError(409, `request ${p.request_id} is an embedding: Commons built it, nothing was forwarded`);
      const format = formatOf(r);
      const models = [...new Set(p.models)];
      // M5's format rule first, so a mismatch is reported as such even when the cap would refuse too (runCompare checks it again)
      const mismatched = models.filter((m) => {
        try {
          return format === "openai" && catalog.resolve(m, format).provider.kind === "anthropic";
        } catch {
          return false; // an unresolvable name is runCompare's refusal
        }
      });
      if (mismatched.length) throw new ApiError(409, `commons.format_mismatch: ${mismatched.join(", ")}: served by an anthropic provider; OpenAI bodies are not translated`);
      // the size of the body that will be sent (none stored: runCompare refuses before any call)
      return { p, models, parts: bodyParts(models, format, (r.bytes ?? 0) + (p.body === "forwarded" ? r.blocks : 0), r.max_tokens) };
    },
    // M10.6 §6.2: the top candidates of the range, each priced at the longest input the review can send (no body is read to estimate)
    benchmark_review: (body: unknown) => {
      const p = parse(z.object({ model: z.string().min(1).optional(), range: z.enum(["1d", "7d", "30d"]).default("30d"), tz: z.string().default("UTC"), top: z.number().int().min(1).max(20).default(10) }), body);
      const model = p.model ?? config.measure.review_model;
      if (!model) throw new ApiError(400, "model: give one, or set measure.review_model in commons.yaml (no default that spends)");
      if (!config.models.some((m) => m.name === model)) throw new ApiError(400, `model: ${model} is not a catalog model`);
      const w = q.rangeWindow(p.range, p.tz);
      const ids = candidates(db, { from: w.from, to: w.to, tz: p.tz }, p.top, config.measure).map((c) => c.conversation_id);
      const chars = REVIEW_SYSTEM.length + config.measure.review_max_chars;
      return { p: { ...p, model }, ids, parts: ids.map(() => ({ call: "completion" as const, model, input_tokens: tokens(chars), output_tokens: 200, usd: estimateUsd(catalog, model, "anthropic", chars, 200) })) };
    },
    eval: (body: unknown) => {
      const p = parse(z.union([z.object({ annotation_ids: z.array(id).min(1).max(200), status: z.undefined().optional() }), z.object({ status: z.enum(["open", "resolved", "wont_fix"]), annotation_ids: z.undefined().optional() })], {
        error: "give annotation_ids or status, exactly one",
      }), body);
      const annotations = p.annotation_ids
        ? p.annotation_ids.map((a) => (db.prepare("select * from annotations where id = ?").get(a) as Obj | undefined) ?? (() => { throw new ApiError(404, `annotation ${a} not found`); })())
        : (db.prepare("select * from annotations where status = ? and label != 'benchmark'").all(p.status!) as Obj[]);
      return { p, parts: evalParts(annotations) };
    },
  };

  return [
    // D5, §10.7: what an action would call and cost, priced as its POST prices it, with today's spend, the cap and the POST's refusal (or null)
    { method: "GET", path: "/estimate", handle: (_, query) => {
      const action = query.get("action") ?? "";
      if (!Object.hasOwn(estimate, action)) throw new ApiError(400, `action: one of ${Object.keys(estimate).join(", ")}`);
      const text = query.get("body") ?? "{}";
      // its own cap, under Node's 16 KiB header limit for what the forms send (past that limit Node answers a bare 431)
      if (text.length > ESTIMATE_BODY_MAX) throw new ApiError(400, `body: at most ${ESTIMATE_BODY_MAX} characters (keep the form small)`);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new ApiError(400, "body: not JSON (the action's POST body, or memories/preview's {q, project})");
      }
      const { parts } = estimate[action as keyof typeof estimate](body);
      const total = parts.some((x) => x.usd === null) ? null : parts.reduce((t, x) => t + x.usd!, 0);
      return { action, parts, total_usd: total, spent_today: spentToday(db, config.timezone), cap: config.dashboard.daily_spend_cap_usd, refusal: spendRefusal(deps, parts) };
    } },
    post("/memories", async (_, __, body) => {
      const { p, parts } = estimate.add(body);
      charge(parts);
      return saveMemory(saveDeps(), { kind: p.kind, title: p.title, content: p.content, project: p.project ?? null, ...(p.valid_from ? { valid_from: p.valid_from } : {}) });
    }),
    post("/memories/:id/correct", async ({ id: memoryId }, __, body) => {
      const { p, parts } = estimate.correct(body);
      charge(parts);
      const out = await refused(() => correctMemory(saveDeps(), memoryId!, p));
      return "live" in out ? { live: memoryOut(out.live), superseded: memoryOut(out.superseded) } : { scheduled: memoryOut(out.scheduled) };
    }),
    post("/memories/:id/move", ({ id: memoryId }, __, body) => {
      const p = parse(target, body);
      const why = p.project === undefined ? null : projectNameError(p.project, profileDefaults(config));
      if (why) throw new ApiError(400, `project: ${why}`);
      return refused(() => memoryOut(deps.memory.move(memoryId!, p.project ?? null, "dashboard")));
    }),
    // Commons App Stage 2 (G3): a deleted chat is soft-deleted and can be neither renamed nor deleted again
    post("/chats/:id/rename", ({ id: chatId }, __, body) => {
      const p = parse(z.object({ title: z.string().trim().min(1).max(200) }), body);
      if (!chats().rename(chatId!, p.title)) throw new ApiError(404, `chat ${chatId} not found`);
      return { renamed: true };
    }),
    post("/chats/:id/delete", ({ id: chatId }) => {
      if (!chats().remove(chatId!, new Date().toISOString())) throw new ApiError(404, `chat ${chatId} not found`);
      void agentForget({ config, db, mask: (t) => deps.store.maskCount(t).text, maskCount: (t) => deps.store.maskCount(t) }, chatId!); // its coding-agent worktree goes, the branch stays
      return { deleted: true };
    }),
    // Agent Spaces Stage 1: create from a template, save one file (optimistic), approve or revoke a tool
    post("/spaces", (_, __, body) => {
      const p = parse(
        z.union([
          z.object({ id: z.string().regex(SPACE_ID), name: z.string().trim().min(1).max(80), description: z.string().max(500), template: z.string().min(1).max(40) }).strict(),
          // the wizard's path: the files the user approved; name and description come from the yaml
          z.object({ id: z.string().regex(SPACE_ID), files: z.object({ space_yaml: z.string().max(200_000), agents: z.array(z.object({ name: z.string().max(100), content: z.string().max(200_000) }).strict()).min(1).max(AGENTS_MAX), skills: z.array(z.object({ name: z.string().max(100), content: z.string().max(200_000) }).strict()).max(20).optional() }).strict() }).strict(),
        ]),
        body,
      );
      const space = spaceCall(() => ("files" in p ? createSpaceFromFiles(spacesRoot(config), p.id, { spaceYaml: p.files.space_yaml, agents: p.files.agents, ...(p.files.skills ? { skills: p.files.skills } : {}) }) : createSpace(spacesRoot(config), p)));
      new SpaceGrants(db).clear(p.id); // a folder deleted by hand leaves its grants behind: a new space starts with none
      return spaceView(deps, space);
    }),
    // Builder Chat: the Space Architect as a live space, made from its template the first time; a folder already there is never touched
    post("/spaces/builder", (_, __, body) => {
      parse(z.object({}).strict(), body);
      const root = spacesRoot(config);
      const have = loadSpace(root, ARCHITECT_ID);
      if (have && "broken" in have) throw new ApiError(409, `space.broken: ${have.broken}`);
      if (!have) {
        const t = listTemplates().find((x) => x.id === ARCHITECT_ID);
        spaceCall(() => createSpace(root, { id: ARCHITECT_ID, name: t?.name ?? "Space Architect", description: t?.description ?? "", template: ARCHITECT_ID }));
        new SpaceGrants(db).clear(ARCHITECT_ID);
      }
      return { id: ARCHITECT_ID };
    }),
    // the wizard: the architect agent proposes a space from a description; nothing is written, no tool is granted
    post("/spaces/propose", async (_, __, body) => {
      const p = parse(z.object({ description: z.string().trim().min(1).max(4000), model: z.string().min(1).max(100), id: z.string().regex(SPACE_ID) }).strict(), body);
      if (existsSync(join(spacesRoot(config), p.id))) throw new ApiError(409, "space.exists");
      if (!catalog.has(p.model)) throw new ApiError(400, `model: ${p.model} is not a catalog model`);
      const chars = architectPrompt().length + 1500 + p.description.length;
      const call = { call: "completion" as const, model: p.model, input_tokens: tokens(chars), output_tokens: WIZARD_MAX_TOKENS, usd: estimateUsd(catalog, p.model, "anthropic", chars, WIZARD_MAX_TOKENS) };
      charge([call, call]); // the retry is a second call
      const known = (await toolsState({ config, chats: chats(), ...(deps.tools ? { tools: deps.tools } : {}) })).tools.map((t) => t.name); // what the app offers now: the architect may ask for these only
      const ask: Ask = async (system, user) => {
        const r = await complete(ownCalls(deps), { model: p.model, system, user, maxTokens: WIZARD_MAX_TOKENS, purpose: "wizard.propose", timeoutMs: 120_000, reasoning: "off" }); // JSON out, no thinking: reasoning tokens ate the 6000 and cut the reply
        return { text: r.text, model: r.model, costUsd: r.costUsd, stopReason: r.stopReason };
      };
      try {
        return await proposeSpace(ask, { description: p.description, id: p.id }, { knownTools: known });
      } catch (e) {
        throw e instanceof WizardError ? new ApiError(e.status, e.code) : upstream(e);
      }
    }),
    post("/spaces/:id/file", ({ id }, __, body) => {
      const p = parse(z.object({ path: z.string().min(1).max(100), text: z.string().max(200_000), expect: z.object({ mtime: z.number(), hash: z.string().max(64) }).strict().nullable() }).strict(), body);
      return spaceCall(() => writeSpaceFile(spacesRoot(config), id!, p.path, p.text, p.expect));
    }),
    post("/spaces/:id/skills/:name/delete", ({ id, name }, __, body) => {
      parse(z.object({}).strict(), body);
      spaceCall(() => deleteSkill(spacesRoot(config), id!, name!));
      return { ok: true };
    }),
    post("/spaces/:id/grants", ({ id }, __, body) => {
      const p = parse(z.object({ tool: z.string().min(1).max(40), granted: z.boolean() }).strict(), body);
      const space = SPACE_ID.test(id!) ? loadSpace(spacesRoot(config), id!) : null;
      if (!space) throw new ApiError(404, `space ${id} not found`);
      if ("broken" in space) throw new ApiError(409, "space.broken");
      if (!space.def.tools.some((t) => t === p.tool && space.lead.tools.includes(t))) throw new ApiError(400, `tool: ${p.tool} is not requested by this space`);
      const g = new SpaceGrants(db);
      if (p.granted) g.grant(space.id, p.tool, new Date().toISOString());
      else g.revoke(space.id, p.tool);
      return { granted: g.granted(space.id) };
    }),
    // ask_user: the page answers the question the open reply is waiting on (Commons App parity 1, Task 4)
    post("/chat/answer", (_, __, body) => {
      const p = parse(z.object({ chat_id: z.string().min(1).max(64), ask_id: z.string().min(1).max(64), text: z.string().min(1).max(4000) }).strict(), body);
      if (!asks.answer(p.chat_id, p.ask_id, p.text)) throw new ApiError(404, "no open question with that id");
      return { ok: true };
    }),
    post("/memories/:id/delete", ({ id: memoryId }) =>
      refused(() => {
        if (!deps.memory.get(memoryId!)) throw new Error(`memory ${memoryId} not found`);
        return { deleted: deps.memory.remove(memoryId!, "dashboard", "dashboard") };
      })),
    post("/memories/:id/admit", ({ id: memoryId }, __, body) => {
      const { project } = parse(z.object({ project: z.string().trim().max(200).nullable().optional() }), body);
      const row = deps.memory.get(memoryId!);
      const defaults = profileDefaults(config);
      const needs = row?.reject_reason === "needs_project";
      // a rejected row still under a profile default would come back stranded there: it takes a project, or null for the user level
      const stranded = row?.state === "rejected" && !needs && row.project !== null && defaults.includes(row.project);
      // any other row keeps its own project
      if (needs || stranded) {
        const why = project === undefined || (project === null && needs)
          ? (needs ? "admitting this memory needs a project" : `${row!.project} is a profile default: name a project, or null for the user level`)
          : project === null ? null : projectNameError(project, defaults);
        if (why) throw new ApiError(400, `project: ${why}`);
      }
      return refused(() => memoryOut(deps.memory.tx(() => {
        const admitted = deps.memory.admit(memoryId!, "dashboard", needs ? project! : undefined);
        return stranded ? deps.memory.move(admitted.id, project!, "dashboard") : admitted;
      })));
    }),
    // as the CLI dispatches: a row still here is a superseded value to swap back; a missing one is a delete to undo
    post("/memories/:id/restore", ({ id: memoryId }) =>
      refused(() => (deps.memory.get(memoryId!) ? { restored: memoryOut(deps.memory.restore(memoryId!, "dashboard")) } : { undeleted: deps.memory.undelete(memoryId!, "dashboard").map(memoryOut) }))),

    // M10.5 §2.3: the user's approval to spend more today, past spend.hard_usd; at most $100 per click
    post("/spend/allow", (_, __, body) => {
      const p = parse(z.object({ usd: z.number().positive().max(100) }), body);
      allowSpend(config, p.usd, deps.event);
      return spendLimit(db, config);
    }),

    post("/annotations", (_, __, body) => {
      const p = parse(
        z.object({
          target_kind: z.enum(["request", "turn", "conversation", "memory", "reflection_run"]), target_id: id,
          label: z.enum(["bad_answer", "wrong_memory_injected", "missed_memory", "memory_wrong", "memory_should_not_exist", "slow", "too_expensive", "wrong_model", "good_example", "memory_baseline", "benchmark", "other"]),
          ref_id: id.optional(), note: z.string().max(2000).optional(),
        }),
        body,
      );
      const exists: Record<string, string> = {
        request: "select 1 from requests where id = ?", turn: "select 1 from turns where id = ?", conversation: "select 1 from conversations where id = ?",
        memory: "select 1 from memories where id = ? union all select 1 from memory_audit where memory_id = ?1", reflection_run: "select 1 from reflection_runs where id = ?",
      };
      if (!db.prepare(exists[p.target_kind]!).get(p.target_id)) throw new ApiError(404, `${p.target_kind} ${p.target_id} not found`);
      if (p.label === "benchmark") {
        // M10.6 §6.1: a case is marked once; adding it again returns the open mark, and a removed one (wont_fix) can be marked anew
        const marked = db.prepare("select * from annotations where target_kind = ? and target_id = ? and label = 'benchmark' and status = 'open'").get(p.target_kind, p.target_id);
        if (marked) return marked;
      }
      const annotationId = `an_${randomBytes(8).toString("hex")}`;
      db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, note, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(
        annotationId, p.target_kind, p.target_id, p.label, p.ref_id ?? null, p.note ?? null, new Date().toISOString(),
      );
      return db.prepare("select * from annotations where id = ?").get(annotationId);
    }),
    post("/annotations/:id/resolve", ({ id: annotationId }, __, body) => {
      const p = parse(z.object({ status: z.enum(["open", "resolved", "wont_fix"]), resolution: z.string().max(2000).optional() }), body);
      const done = db.prepare("update annotations set status = ?, resolution = ?, resolved_at = ? where id = ?").run(p.status, p.resolution ?? null, p.status === "open" ? null : new Date().toISOString(), annotationId!);
      if (!done.changes) throw new ApiError(404, `annotation ${annotationId} not found`);
      return db.prepare("select * from annotations where id = ?").get(annotationId!);
    }),

    // exactly `commons reflect --now`: reflectNow (un-parks, refuses a claimed conversation), then maintenance
    post("/reflection/run", async (_, __, body) => {
      const { p: { conversation_id }, w, parts } = estimate.run(body);
      charge(parts);
      const run = await refused(() => reflectNow(w, conversation_id).catch((e) => Promise.reject(upstream(e))));
      const maintenance = await maintain(db, w.save, w.reflect.today(), w.log, w.event);
      w.event?.({ kind: "maintenance", code: "maintenance.done", json: maintenance });
      return { run, maintenance };
    }),
    post("/reflection/dry-run", async (_, __, body) => {
      const { p, w, parts } = estimate.dry_run(body);
      charge(parts);
      const out = await refused(() => dryRun(w.reflect, p.conversation_id, { ...(p.from_turn ? { fromTurn: p.from_turn } : {}), ...(p.to_turn ? { toTurn: p.to_turn } : {}) }).catch((e) => Promise.reject(upstream(e))));
      return { ...out, invalid: out.invalid.map((i) => ({ item: i.item, reason: i.reason })) };
    }),

    post("/compare", async (_, __, body) => {
      const { p, models, parts } = estimate.compare(body);
      charge(parts);
      let forwarded: Obj | undefined;
      if (p.body === "forwarded") {
        const client = rebuildClientBody(db, p.request_id);
        if (!client.ok) throw new ApiError(409, client.reason);
        forwarded = client.body;
      }
      let out;
      try {
        out = await runCompare({ catalog, store: deps.store, log: logOf(deps), purposePrefix: DASHBOARD_PURPOSE, outbound: outboundOf(deps.config) }, { models, source: { requestId: p.request_id, ...(forwarded ? { body: forwarded } : {}) } });
      } catch (e) {
        if (!(e instanceof CompareError)) throw e;
        // M5's format rule, shown on the page with its reason; nothing was called and no row written
        throw new ApiError(/not translated/.test(e.message) ? 409 : 400, /not translated/.test(e.message) ? `commons.format_mismatch: ${e.message}` : e.message);
      }
      if (p.annotation_id) db.prepare("update annotations set compare_group = ? where id = ?").run(out.group, p.annotation_id);
      return out;
    }),

    post("/benchmark/review", async (_, __, body) => {
      const { p, ids, parts } = estimate.benchmark_review(body);
      charge(parts);
      const r = await reviewCandidates({ own: ownCalls(deps), db, cfg: config.measure, event: deps.event, mask: (t) => deps.store.mask(t) }, ids, p.model);
      return { model: p.model, candidates: ids.length, ...r };
    }),
    post("/eval", async (_, __, body) => {
      const { p, parts } = estimate.eval(body);
      const ed = evalDeps();
      charge(parts);
      return runEval(ed, p.annotation_ids ? { annotationIds: p.annotation_ids } : { status: p.status! }, "dashboard");
    }),
    // first run: test the key, save it in .env (never echoed or logged), turn the provider on in an untouched default yaml, reload without a restart
    post("/setup", async (_, __, body) => {
      const { provider, apiKey, testFirst } = parse(SETUP_BODY, body);
      const setup = deps.setup;
      if (!setup) throw new ApiError(503, "setup is not wired");
      if (testFirst) await pingKey(provider, apiKey, setup.fetch ?? fetch);
      const name = SETUP_KEYS[provider];
      const untouched = readFileSync(setup.configPath, "utf8") === defaultConfigText(process.env); // a yaml the user edited is never rewritten
      writeEnvKey(setup.envPath, name, apiKey);
      process.env[name] = apiKey;
      if (untouched) writeFileSync(setup.configPath, defaultConfigText(process.env));
      setup.reload();
      if (!Object.values(config.providers).some((p) => p.key === apiKey)) throw new ApiError(409, `${name} is saved in .env, but no provider in commons.yaml reads $${name}: add one and restart serve`);
      return { setupNeeded: setupNeeded(config) };
    }),
    post("/eval/results/:eval_run_id/:annotation_id", ({ eval_run_id, annotation_id }, __, body) => {
      const p = parse(z.object({ passed: z.union([z.literal(0), z.literal(1), z.null()]).optional(), verdict: z.enum(["a", "b", "same"]).optional(), note: z.string().max(2000).optional() }), body);
      try {
        return recordVerdict(db, eval_run_id!, annotation_id!, p);
      } catch (e) {
        if (e instanceof RangeError) throw new ApiError(400, e.message);
        throw refusal(e);
      }
    }),
  ];
}
