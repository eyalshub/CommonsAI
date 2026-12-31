// Where does the prompt cache leak, and what would each fix be worth? Replays recorded conversations from a COPY of commons.db. Free: no network,
// no provider call; prints counts only, never message text.
//   node scripts/cache-replay.ts --db <copy.db> [--since YYYY-MM-DD] [--profile openwebui,app] [--ttl-min 60] [--read-ratio 0.2] [--max-rounds 16] [--json]
// 1. Diagnosis: for every request, the first part of the previous request it did not repeat (model, provider, tools, system, a message), and the tokens lost.
// 2. Arms: the same traffic under the rules before 2026-12-31, under the present ones, and with what is still open.
// The cache is a model: the longest prefix shared with an earlier request on the same model and provider within --ttl-min.
// Characters become tokens at each request's own recorded rate. The "no rules" control against what the providers reported shows how far the model is from reality.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { RESEARCH_CAP } from "../src/core/tool-name.ts";
import { guardToolContext } from "../src/gateway/server.ts";
import { rebuildClientBody } from "../src/measure/rebuild.ts";

type Body = Record<string, unknown>;
type Message = Record<string, any>;
export type Piece = { kind: string; hash: string; text: string };
export type Request = { conversation: string; at: number; model: string; provider: string; input: number; cached: number; app: boolean; body: Body };
export type Arm = { name: string; rules?: "none" | "old"; steadyTools?: boolean; steadyProvider?: boolean; steadyModel?: boolean };
export type Total = { requests: number; input: number; cached: number };

export const ARMS: Arm[] = [
  { name: "no rules (control)", rules: "none" },
  { name: "old rules", rules: "old" },
  { name: "present rules" },
  { name: "+ one provider per chat", steadyProvider: true }, // what session_id asks OpenRouter for
  { name: "+ tools never change", steadyProvider: true, steadyTools: true },
  { name: "+ one model per chat", steadyProvider: true, steadyTools: true, steadyModel: true },
];
const MAX_CHARS = 4000; // routing.tool_result_max_chars
const TRIM = { over_chars: 400_000, keep_rounds: 10, keep_chars: 300 }; // routing.tool_trim
const CLOCK = /^(Current date) and time: (\S+ \S+) \d\d:\d\d /m; // chatSystem before 2026-12-31 (src/app/chat-loop.ts)

const cut = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.75))}\n\n...[truncated ${s.length - max} chars for context efficiency]...\n\n${s.slice(-(max - Math.floor(max * 0.75)))}`);

/** The rules before 2026-12-31: results cut in the active turn only (whole again on the next one), and a trim window that moved on every turn. */
function oldRules(body: Body): Body {
  const names = new Map<string, string>();
  const messages = [...(body.messages as Message[])];
  for (const m of messages) for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) names.set(String(c?.id), String(c?.function?.name));
  const turns = messages.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
  const old = JSON.stringify(messages).length > TRIM.over_chars ? (turns.at(-TRIM.keep_rounds) ?? 0) : 0;
  const active = messages.map((m) => m.role).lastIndexOf("user");
  return { ...body, messages: messages.map((m, i) => {
    if (m.role !== "tool" || typeof m.content !== "string") return m;
    if (i < old && m.content.length > TRIM.keep_chars * 2) return { ...m, content: cut(m.content, TRIM.keep_chars) };
    return i > active ? { ...m, content: cut(m.content, names.get(String(m.tool_call_id)) === "research_search" ? RESEARCH_CAP : MAX_CHARS) } : m;
  }) };
}

/** The body Commons forwards for this request under an arm. `firstTools`: the first tool list the conversation offered. */
export function sent(r: Request, arm: Arm, maxRounds: number, firstTools?: unknown): Body {
  if (arm.rules === "none") return r.body;
  if (arm.rules === "old") return oldRules(r.body);
  const messages = (r.body.messages as Message[]).map((m) => (m.role === "system" && typeof m.content === "string" ? { ...m, content: m.content.replace(CLOCK, "$1: $2 ") } : m));
  const body = { ...r.body, messages, ...(arm.steadyTools && firstTools ? { tools: firstTools } : {}) };
  return guardToolContext(body, "openai", MAX_CHARS, r.app && !arm.steadyTools ? maxRounds : Infinity, TRIM, { research_search: RESEARCH_CAP });
}

/** The request in the order a provider reads it: tools, then each message. A moved `cache_control` marker is not a change. */
export function pieces(body: Body): Piece[] {
  const piece = (kind: string, value: unknown): Piece => {
    const text = JSON.stringify(value, (k, v) => (k === "cache_control" ? undefined : v));
    return { kind, text, hash: createHash("sha256").update(text).digest("base64") };
  };
  const tools = Array.isArray(body.tools) && body.tools.length ? [piece("tools", body.tools)] : [];
  return [...tools, ...(body.messages as Message[]).map((m) => piece(m.role === "developer" ? "system" : String(m.role), m))];
}

const size = (p: Piece[]) => p.reduce((n, x) => n + x.text.length, 0);

/** Characters of `now` that repeat the start of `before`. */
export function shared(before: Piece[], now: Piece[]): number {
  let n = 0;
  for (let i = 0; i < now.length; i++) {
    const [a, b] = [before[i], now[i]!];
    if (!a) break;
    if (a.hash === b.hash) { n += b.text.length; continue; }
    let k = 0;
    while (k < a.text.length && a.text[k] === b.text[k]) k++;
    return n + k;
  }
  return n;
}

/** The kind of the first part of `before` that `now` does not repeat; null when `now` extends it. */
export function divergedAt(before: Piece[], now: Piece[]): string | null {
  const i = before.findIndex((p, j) => p.hash !== now[j]?.hash);
  return i === -1 ? null : now[i] ? before[i]!.kind : "history shorter";
}

const byConversation = (requests: Request[]) => {
  const out = new Map<string, Request[]>();
  for (const r of requests) out.set(r.conversation, [...(out.get(r.conversation) ?? []), r]);
  return out;
};
const toolsOf = (chat: Request[]) => chat.map((r) => r.body.tools).find((t) => Array.isArray(t) && t.length);

/** What an arm would send, and how much of it a prefix cache could serve. Requests of different chats share a cache (the same system text and tools). */
export function replay(requests: Request[], arm: Arm, o: { ttlMs: number; maxRounds: number }): Total {
  const total: Total = { requests: 0, input: 0, cached: 0 };
  const tools = new Map([...byConversation(requests)].map(([id, chat]) => [id, toolsOf(chat)]));
  const chosen = new Map([...byConversation(requests)].map(([id, chat]) => [id, chat[0]!]));
  let seen: { key: string; at: number; pieces: Piece[] }[] = [];
  for (const r of [...requests].sort((a, b) => a.at - b.at)) {
    const perChar = r.input / size(pieces(r.body)); // this request's own tokens per character
    const now = pieces(sent(r, arm, o.maxRounds, tools.get(r.conversation)));
    const first = chosen.get(r.conversation)!;
    const key = `${arm.steadyModel ? first.model : r.model}|${arm.steadyModel ? first.provider : arm.steadyProvider ? "" : r.provider}`;
    seen = seen.filter((s) => r.at - s.at <= o.ttlMs);
    total.requests++;
    total.input += size(now) * perChar;
    total.cached += seen.reduce((best, s) => (s.key === key ? Math.max(best, shared(s.pieces, now)) : best), 0) * perChar;
    seen.push({ key, at: r.at, pieces: now });
  }
  return total;
}

/** Why each request read less than it could have: the first cause that applies, with the tokens the previous request had and this one did not read from cache. */
export function diagnose(requests: Request[], o: { ttlMs: number; maxRounds: number }): Map<string, { requests: number; lost: number }> {
  const out = new Map<string, { requests: number; lost: number }>();
  for (const chat of byConversation(requests).values()) {
    let before: { r: Request; pieces: Piece[] } | undefined;
    for (const r of chat) {
      const now = pieces(r.body); // as recorded: the rules of the day are not stored
      let cause = "first request";
      let lost = 0;
      if (before) {
        const reusable = Math.min(before.r.input, r.input);
        lost = Math.max(0, reusable - r.cached);
        const at = divergedAt(before.pieces, now);
        cause = before.r.model !== r.model ? "model changed"
          : lost <= reusable / 10 ? "warm"
          : before.r.provider !== r.provider ? "provider changed"
          : at ? `changed: ${at}`
          : r.at - before.r.at > o.ttlMs ? "idle past the TTL"
          : "same prefix, provider missed";
      }
      const c = out.get(cause) ?? { requests: 0, lost: 0 };
      out.set(cause, { requests: c.requests + 1, lost: c.lost + lost });
      before = { r, pieces: now };
    }
  }
  return out;
}

/** The recorded requests, and how many were left out because their stored body is missing or cut. */
function load(db: DatabaseSync, since: string, profile: string): { requests: Request[]; skipped: number } {
  const rows = db
    .prepare(
      `select r.id, r.conversation_id, r.at, r.served_model, r.usage_input, coalesce(r.cache_read, 0) cached, json_valid(r.request_json) whole,
         case when json_valid(r.response_json) then coalesce(json_extract(r.response_json, '$.provider'), '') else '' end provider
       from requests r join request_meta m on m.request_id = r.id
       where r.at >= ? and m.profile = ? and m.provider_kind = 'openai' and r.endpoint = 'chat_completions' and r.origin = 'client' and r.purpose is null
         and r.compare_group is null and r.error_json is null and r.usage_input > 0 order by r.conversation_id, r.seq`,
    )
    .all(since, profile) as { id: string; conversation_id: string; at: string; served_model: string; whole: number | null; usage_input: number; cached: number; provider: string }[];
  const requests = rows.flatMap((x) => {
    if (!x.whole) return []; // checked first: a JSON.parse error quotes the text it failed on
    const b = rebuildClientBody(db, x.id);
    if (!b.ok || !Array.isArray(b.body.messages) || !b.body.messages.length) return [];
    return [{ conversation: x.conversation_id, at: Date.parse(x.at), model: x.served_model, provider: x.provider, input: x.usage_input, cached: x.cached, app: profile === "app", body: b.body }];
  });
  return { requests, skipped: rows.length - requests.length };
}

function main(): void {
  const { values: v } = parseArgs({
    options: { db: { type: "string" }, since: { type: "string", default: "1970-01-01" }, profile: { type: "string", default: "openwebui,app" }, "ttl-min": { type: "string", default: "60" }, "read-ratio": { type: "string", default: "0.2" }, "max-rounds": { type: "string", default: "16" }, json: { type: "boolean" } },
  });
  if (!v.db || !existsSync(v.db)) throw new Error("--db <copy.db> is required");
  if (resolve(v.db).endsWith(`${sep}.commons${sep}commons.db`)) throw new Error("this is the live database: copy it first and pass the copy");
  const [ttl, ratio, maxRounds] = [Number(v["ttl-min"]), Number(v["read-ratio"]), Number(v["max-rounds"])];
  if (!(ttl > 0) || !(ratio >= 0 && ratio <= 1) || !(maxRounds > 0)) throw new Error("--ttl-min and --max-rounds must be positive, --read-ratio between 0 and 1");
  const o = { ttlMs: ttl * 60_000, maxRounds };
  const db = new DatabaseSync(v.db, { readOnly: true });
  const report: Record<string, unknown> = {};
  const n = (x: number) => Math.round(x).toLocaleString("en-US");
  for (const profile of v.profile.split(",")) {
    const { requests, skipped } = load(db, v.since, profile);
    if (!requests.length) { console.log(`\n${profile}: no requests with a stored body`); continue; }
    const real = requests.reduce((t, r) => ({ requests: t.requests + 1, input: t.input + r.input, cached: t.cached + r.cached }), { requests: 0, input: 0, cached: 0 });
    const causes = [...diagnose(requests, o)].sort((a, b) => b[1].lost - a[1].lost);
    const arms = ARMS.map((a) => ({ name: a.name, ...replay(requests, a, o) }));
    report[profile] = { skipped, reported: real, causes: Object.fromEntries(causes), arms };
    if (v.json) continue;
    const cost = (t: Total) => t.input - t.cached + t.cached * ratio;
    const line = (name: string, t: Total, base: Total) => console.log(`  ${name.padEnd(24)} input ${n(t.input).padStart(11)}  cached ${((100 * t.cached) / t.input).toFixed(1).padStart(5)}%  uncached ${n(t.input - t.cached).padStart(10)}  input cost ${((100 * cost(t)) / cost(base)).toFixed(0).padStart(4)}`);
    console.log(`\n${profile}: ${requests.length} requests, ${byConversation(requests).size} conversations since ${v.since} (${skipped} left out: no whole stored body)`);
    line("reported by providers", real, arms[1]!);
    console.log(" Simulated (input cost: old rules = 100)");
    for (const a of arms) line(a.name, a, arms[1]!);
    console.log(" Why cache was lost, as reported");
    for (const [cause, c] of causes) console.log(`  ${cause.padEnd(30)} ${String(c.requests).padStart(4)} requests  ${n(c.lost).padStart(10)} tokens`);
  }
  if (v.json) console.log(JSON.stringify(report, null, 2));
  else console.log(`\nA cached token is priced at ${ratio} of an uncached one, a cache lives ${ttl} minutes. Simulated, not billed; output tokens and answer quality are not in it.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
