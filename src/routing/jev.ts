import { routeText } from "./classify.ts";
import type { Family, JevConfig, Rung } from "../core/config.ts";
import { jevHash, JEV_UNCLEAR, JEV_VERSIONS } from "../core/route-prompts.ts";
import { personText } from "../store/turns.ts";

/** Jev router §7: what Jev reads. Named fields only; no tool calls or tool results. */
export type JevState = { newest_message: string; has_attached_document: boolean; recent_turns: { role: "user" | "assistant"; text: string }[] };
/** One Jev call, read: `score` is 1–5 (the API's 0-based score + 1), `p` the five level probabilities, `newTask` null on a first message. */
export type JevAnswer = {
  model: string;
  family: Family | "unclear"; // unclear: only from a version that offers it (prompt versions §5.3); smart-route hands that chat to the LADDER classifier
  familyP: Record<Family, number> & { unclear?: number };
  p: [number, number, number, number, number];
  score: number;
  confidence: number;
  opener: number;
  cheapFails: number;
  newTask: number | null;
  unclear?: number; // only when asked (routing.jev.unclear_p)
  inputTokens: number;
  costUsd: number;
};
/** Errors are codes only, never a response body or the key (Review Focus 5). */
export type JevResult = ({ ok: true; answer: JevAnswer } | { ok: false; error: "jev.timeout" | "jev.unreachable" | "jev.unreadable" | `jev.http_${number}` }) & { ms: number; prompt: string }; // prompt: the version hash asked

const FAMILIES: Family[] = ["chat", "code", "deep"]; // order matters: Jev leans to the first option, so any bias goes to the cheapest family (§7)

/** Spec §7 table, version v1 (src/core/route-prompts.ts; frozen, a change is a new version). */
export const jevQuestions = JEV_VERSIONS.v1!;

/** First 8 hex of sha256 over both question sets: stored on every judgment and decision; a test pins the literal. */
export const JEV_PROMPT_VERSION = jevHash("v1");

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** The newest person text and, on a later turn, the last `context_turns` user/assistant texts before it (empty texts dropped). */
export function jevState(body: Record<string, unknown>, cfg: JevConfig, first: boolean): JevState {
  const { text, hasDocument } = routeText(body);
  const msgs = (body.messages as { role?: string; content?: unknown }[] | undefined) ?? [];
  const lastUser = msgs.map((m) => m?.role).lastIndexOf("user");
  const recent =
    first || cfg.context_turns === 0 // slice(-0) would keep everything
    ? []
    : msgs
        .slice(0, Math.max(lastUser, 0))
        .filter((m) => m?.role === "user" || m?.role === "assistant")
        .map((m) => ({ role: m.role as "user" | "assistant", text: personText(m.content) }))
        .filter((t) => t.text !== "")
        .slice(-cfg.context_turns)
        .map((t) => ({ role: t.role, text: cut(t.text, cfg.context_chars) }));
  return { newest_message: cut(text, cfg.max_chars), has_attached_document: hasDocument, recent_turns: recent };
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const noul = (v: unknown): number | null => {
  const a = obj(v);
  return a && a.type === "noul" && num(a.noul) ? a.noul : null;
};

/** The documented response shape → JevAnswer, or null when any asked question is missing or malformed (Review Focus 4). */
export function parseJev(json: unknown, first: boolean, pricePerMtok: number, allowed: string[] = FAMILIES): JevAnswer | null {
  const r = obj(json);
  const answers = obj(r?.answers);
  const usage = obj(r?.usage);
  if (!r || !answers || !usage || typeof r.model !== "string" || !num(usage.input_tokens)) return null;
  const fam = obj(answers.family);
  const famP = obj(fam?.probabilities);
  if (!fam || fam.type !== "choice" || typeof fam.choice !== "string" || !allowed.includes(fam.choice) || !famP || !allowed.every((f) => num(famP[f]))) return null; // allowed: the version's family options
  const cx = obj(answers.complexity);
  const cxP = obj(cx?.probabilities);
  const levels = ["0", "1", "2", "3", "4"];
  if (!cx || cx.type !== "score" || !num(cx.score) || !num(cx.confidence) || !cxP || !levels.every((k) => num(cxP[k]))) return null;
  const opener = noul(answers.opener);
  const cheapFails = noul(answers.cheap_fails);
  const newTask = first ? null : noul(answers.new_task);
  if (opener === null || cheapFails === null || (!first && newTask === null)) return null;
  const unclear = noul(answers.q_unclear); // missing or malformed: the chat routes as without it
  return {
    model: r.model,
    family: fam.choice as JevAnswer["family"],
    familyP: { chat: famP.chat as number, code: famP.code as number, deep: famP.deep as number, ...(num(famP.unclear) ? { unclear: famP.unclear } : {}) },
    p: levels.map((k) => cxP[k]) as JevAnswer["p"],
    score: cx.score + 1,
    confidence: cx.confidence,
    opener,
    cheapFails,
    newTask,
    ...(unclear === null ? {} : { unclear }),
    inputTokens: usage.input_tokens,
    costUsd: (usage.input_tokens * pricePerMtok) / 1e6,
  };
}

export type JevPost =
  | { ok: true; answers: Record<string, unknown>; inputTokens: number; costUsd: number; model: string; ms: number }
  | { ok: false; error: Exclude<JevResult, { ok: true }>["error"]; ms: number };

/** One POST to Jev, for routing and research. Never throws; a late answer is aborted by the timeout signal and never read. */
export async function jevPost(cfg: JevConfig, state: unknown, questions: Record<string, unknown>, o: { timeoutMs?: number; signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<JevPost> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const fail = (error: Exclude<JevPost, { ok: true }>["error"]): JevPost => ({ ok: false, error, ms: ms() });
  try {
    const timeout = AbortSignal.timeout(o.timeoutMs ?? cfg.timeout_ms);
    const res = await (o.fetchImpl ?? fetch)(cfg.url, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: cfg.model, state, questions }),
      signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
    });
    if (!res.ok) return fail(`jev.http_${res.status}`); // the body is never read: it may echo the key
    let json: unknown;
    try {
      json = await res.json();
    } catch (e) {
      return fail(isTimeout(e) ? "jev.timeout" : "jev.unreadable");
    }
    const r = obj(json);
    const answers = obj(r?.answers);
    const tokens = obj(r?.usage)?.input_tokens;
    if (!r || !answers || typeof r.model !== "string" || !num(tokens)) return fail("jev.unreadable");
    return { ok: true, answers, inputTokens: tokens, costUsd: (tokens * cfg.price_in_per_mtok) / 1e6, model: r.model, ms: ms() };
  } catch (e) {
    return fail(isTimeout(e) ? "jev.timeout" : "jev.unreachable");
  }
}

/** Routing's question set, asked and read. Never throws. */
export async function jevJudge(cfg: JevConfig, state: JevState, first: boolean, fetchImpl: typeof fetch = fetch, version = "v1"): Promise<JevResult> {
  const questions = JEV_VERSIONS[version] ? version : "v1"; // an unknown id (a version since removed) asks v1, never throws
  const prompt = jevHash(questions);
  // first messages only: a short follow-up reads as underspecified, and the threshold was measured on first messages
  const asked = { ...JEV_VERSIONS[questions]!(first), ...(first && cfg.unclear_p !== undefined ? { q_unclear: JEV_UNCLEAR } : {}) } as Record<string, unknown>;
  const allowed = Object.keys((asked.family as { criteria?: Record<string, unknown> } | undefined)?.criteria ?? {});
  const post = await jevPost(cfg, state, asked, { fetchImpl });
  if (!post.ok) return { ok: false, error: post.error, ms: post.ms, prompt };
  const answer = parseJev({ model: post.model, answers: post.answers, usage: { input_tokens: post.inputTokens } }, first, cfg.price_in_per_mtok, allowed.length ? allowed : FAMILIES);
  return answer ? { ok: true, answer, ms: post.ms, prompt } : { ok: false, error: "jev.unreadable", ms: post.ms, prompt };
}

const isTimeout = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/** Rung 3 also needs `cheapFails` at least this: Jev's P(level 5) alone escalated too often (Wave 1). */
export const CHEAP_FAILS_GATE = 0.6;

/** Spec §5.1 as amended in Wave 1, pure: small first (sure → 1, unsure → 2); else strong → 3 only when a cheap model would fail (else 2); else middle. The family never moves the rung. */
export function jevRung(a: JevAnswer, cfg: JevConfig): { rung: Rung; why: "unclear" | "strong" | "strong, cheap ok" | "small" | "small, unsure" | "middle" } {
  if (cfg.unclear_p !== undefined && a.family === "code" && (a.unclear ?? -1) >= cfg.unclear_p) return { rung: 3, why: "unclear" };
  if (a.p[0] + a.p[1] >= cfg.small_p) return a.confidence >= cfg.min_confidence ? { rung: 1, why: "small" } : { rung: 2, why: "small, unsure" };
  if (a.p[4] >= cfg.strong_p) return a.cheapFails >= CHEAP_FAILS_GATE ? { rung: 3, why: "strong" } : { rung: 2, why: "strong, cheap ok" };
  return { rung: 2, why: "middle" };
}
