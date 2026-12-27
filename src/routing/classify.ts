import {
  CLASSIFIER_DEFAULTS,
  type Family,
  type RoutingConfig,
} from "../core/config.ts";
import { complete, type OwnCallDeps } from "../models/llm.ts";
import type { RouteTier } from "./route-rules.ts";
import { ladderHash, LADDER_VERSIONS } from "../core/route-prompts.ts";
import { personText } from "../store/turns.ts";

/** M11 §5.2: the classifier's instructions. Asks for one JSON object; Amendment A §10.1 adds `confidence`. */
export const CLASSIFIER_SYSTEM = `You size a chat request so a gateway can pick a model. Read the user's message and answer with exactly one JSON object, nothing else:
{"tier": "fast" | "balanced" | "code" | "deep", "confidence": <0.0-1.0>, "reason": "<one short sentence>"}
- fast: greetings, short facts, small talk, translation or rewording of a short text, simple arithmetic.
- balanced: ordinary questions and explanations, advice, summaries of short text, most everyday chat.
- code: writing, fixing, reviewing or explaining code, scripts, queries, stack traces, configuration.
- deep: multi-step reasoning, analysis, comparison of several options, planning, design, research, long or attached documents, anything where a weak answer would be costly.
confidence is how sure you are of the tier. When unsure between two tiers, pick the stronger one. The message may be in Hebrew or English.
Output ONLY the raw JSON object. Do not include markdown fences, explanations, or <think> tags.`;

/** Routing ladder §5.3.1: the ladder classifier's instructions, version v1 (src/core/route-prompts.ts; frozen, a change is a new version). */
export const LADDER_SYSTEM = LADDER_VERSIONS.v1!;

/** The first 8 hex chars of sha256(LADDER_SYSTEM): stored on each ladder decision so the dashboard tells prompt versions apart. */
export const LADDER_PROMPT_VERSION = ladderHash("v1");

const TIERS = new Set<string>(["fast", "balanced", "code", "deep"]);
const FAMILIES = new Set<string>(["chat", "code", "deep"]);
export type Classified = {
  tier: RouteTier;
  confidence: number | null;
  reason: string;
};
export type Laddered = {
  family: Family;
  score: 1 | 2 | 3 | 4 | 5;
  confidence: number | null;
  reason: string;
};

type Answer = {
  tier?: unknown;
  family?: unknown;
  complexity?: unknown;
  confidence?: unknown;
  reason?: unknown;
};
/** The first flat JSON object in a classifier answer (bare, fenced or with text around it), or null. */
function answerOf(text: string): Answer | null {
  const m = /\{[^{}]*\}/.exec(text);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}
const confidenceOf = (c: unknown) =>
  typeof c === "number" && c >= 0 && c <= 1 ? c : null;
const reasonOf = (r: unknown) =>
  typeof r === "string" ? r.trim().slice(0, 200) : "";

/** The classifier's answer: the object bare, in a code fence, or with text around it. Null for anything else or an unknown tier. Confidence null when missing or out of [0, 1]. */
export function parseTier(text: string): Classified | null {
  const o = answerOf(text);
  if (!o || typeof o.tier !== "string" || !TIERS.has(o.tier)) return null;
  return {
    tier: o.tier as RouteTier,
    confidence: confidenceOf(o.confidence),
    reason: reasonOf(o.reason),
  };
}

/** The ladder classifier's answer, as tolerant as parseTier. Null for an unknown family or a complexity that is not an integer 1–5 (M11's `{"tier"}` shape included). */
export function parseLadder(text: string): Laddered | null {
  const o = answerOf(text);
  if (!o || typeof o.family !== "string" || !FAMILIES.has(o.family))
    return null;
  const s = o.complexity;
  if (typeof s !== "number" || !Number.isInteger(s) || s < 1 || s > 5)
    return null;
  return {
    family: o.family as Family,
    score: s as Laddered["score"],
    confidence: confidenceOf(o.confidence),
    reason: reasonOf(o.reason),
  };
}

type Msg = { role?: string; content?: unknown };
const DOC = /<source\b|<context>|\[document\]|<file\b|<attached_files\b/i; // shortcut: Open WebUI file/RAG markers seen in its prompts; pin with a capture if it misses files

/** The newest person text of a request (text parts only, scaffolding removed) and whether a document rides with it. */
export function routeText(body: Record<string, unknown>): {
  text: string;
  hasDocument: boolean;
} {
  const msgs = (body.messages as Msg[] | undefined) ?? [];
  const last = [...msgs].reverse().find((m) => m?.role === "user");
  const text = personText(last?.content);
  const parts = Array.isArray(last?.content)
    ? (last.content as { type?: string }[])
    : [];
  const hasDocument =
    DOC.test(text) ||
    parts.some((p) => p?.type === "document" || p?.type === "file");
  return { text, hasDocument };
}

/** Any message carries an image part (OpenAI `image_url`, Anthropic `image`): a chat UI resends the history, so the whole request needs image input. */
export function hasImage(body: Record<string, unknown>): boolean {
  const msgs = (body.messages as Msg[] | undefined) ?? [];
  return msgs.some(
    (m) =>
      Array.isArray(m?.content) &&
      (m.content as { type?: string }[]).some(
        (p) => p?.type === "image_url" || p?.type === "image",
      ),
  );
}

/** The previous person text (the user message before the newest one), for the regenerate check. */
export function previousText(
  body: Record<string, unknown>,
): string | undefined {
  const users = ((body.messages as Msg[] | undefined) ?? []).filter(
    (m) => m?.role === "user",
  );
  return users.length >= 2
    ? personText(users[users.length - 2]!.content)
    : undefined;
}

/** One classifier call; null on timeout, error or an unreadable answer (never throws). The call is recorded as an own call, purpose `route`. */
export async function classify(
  own: OwnCallDeps,
  routing: RoutingConfig,
  text: string,
): Promise<(Classified & { requestId?: string }) | null> {
  return ask(own, routing, CLASSIFIER_SYSTEM, text, parseTier);
}

/** Routing ladder: one classifier call with a LADDER version (default `routing.ladder_prompt`, else v1); null on timeout, error or an unreadable answer (never throws). Own call, purpose `route`. */
export async function classifyLadder(own: OwnCallDeps, routing: RoutingConfig, text: string, version = routing.ladder_prompt ?? "v1"): Promise<(Laddered & { requestId?: string; prompt: string }) | null> {
  const r = await ask(own, routing, LADDER_VERSIONS[version] ?? LADDER_SYSTEM, text, parseLadder);
  return r && { ...r, prompt: LADDER_VERSIONS[version] === undefined ? LADDER_PROMPT_VERSION : ladderHash(version) }; // prompt versions §4.1: the hash of the version asked
}

async function ask<T>(
  own: OwnCallDeps,
  routing: RoutingConfig,
  system: string,
  text: string,
  parse: (t: string) => T | null,
): Promise<(T & { requestId?: string }) | null> {
  const model = routing.classifier;
  if (!model) return null; // no fast catalog model to default to: the caller falls back to rules
  const req = {
    model,
    system,
    user: text.slice(
      0,
      routing.classifier_max_chars ?? CLASSIFIER_DEFAULTS.max_chars,
    ),
    maxTokens: 300, // room left for a model that reasons anyway; the answer itself is ~30 tokens
    purpose: "route" as const,
    timeoutMs:
      routing.classifier_timeout_ms ?? CLASSIFIER_DEFAULTS.timeout_ms,
  };
  try {
    // reasoning off: a reasoning classifier spends the token cap thinking and answers nothing.
    // A model where reasoning is mandatory answers 400 to that; ask it once more as before.
    const out = await complete(own, { ...req, reasoning: "off" }).catch((e) =>
      e?.code === "upstream.http_400" ? complete(own, req) : Promise.reject(e),
    );
    const parsed = parse(out.text);
    if (!parsed && (out.stopReason === "length" || out.stopReason === "max_tokens"))
      own.log({ code: "route.classifier_truncated", owner: "provider", retry: "never", message: `classifier ${model} hit the token cap before answering` });
    return (
      parsed && {
        ...parsed,
        ...(out.requestId ? { requestId: out.requestId } : {}),
      }
    );
  } catch {
    return null;
  }
}
