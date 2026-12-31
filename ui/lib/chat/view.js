// @ts-check
// The chat's pure models: a reply's footer facts, the app-profile warning, a tab's chat id.
import { t } from "../i18n.js";
import { spendText } from "../format.js";
import { link } from "../url.js";
import { emptyReply, reduceReply, withEarlier } from "./reducer.js";
import { pathTo, siblings } from "./tree.js";

/** @typedef {import("./reducer.js").Reply} Reply */
/** A message as the page shows it. `nav` is its versions (`n` of `m`, with the neighbours' ids), `actions` what the page may do with it. */
/** @typedef {{ n: number, m: number, prev: string | null, next: string | null }} Nav */
/** @typedef {{ id: string, role: "user", text: string, images?: string[], docs?: { name: string }[], redact?: number, nav?: Nav, canEdit?: boolean } | { id: string, role: "assistant", reply: Reply, requestId?: string | null, redact?: number, nav?: Nav, canRegen?: string }} Msg */
/** @typedef {{ present: boolean, project: string, openwebui: { present: boolean, project: string | null }, shared: boolean | null }} AppState */

/** A reply's text parts joined (reasoning and errors left out). @param {Reply} r */
export const replyText = (r) => r.parts.map((p) => (p.type === "text" ? p.text : "")).join("");

export const SEARCH_TOOLS = ["search_web", "fetch_url"];
/** Calls that count as having searched. `research_search` is the engine's swap for `search_web`, so the toggle never sends it. */
const SEARCHED = [...SEARCH_TOOLS, "research_search"];

/** The tool names a request turns on: Search means the two web tools, `picked` the rest; each once. @param {{ search: boolean, picked: Iterable<string> }} s @returns {string[]} */
export const toolsFor = ({ search, picked }) => [...new Set([...(search ? SEARCH_TOOLS : []), ...picked])];

/** @typedef {{ id: string, status: string, started_at: string, finished_at: string, events: any[] }} StoredRun a finished coding agent run as GET chat/:id/agent-events gives it */

/**
 * The replies of a reopened agent chat, rebuilt from their runs: each finished run belongs to the first assistant message stored at or after
 * its end (the bridge stores the reply right after it finishes the run). Its events fold as they did live; events from before the adapter
 * sent `at` take the run's start, and its end, outcome and status come from the run row.
 * @param {Stored[]} stored @param {StoredRun[]} runs @returns {Map<string, Reply>}
 */
export function agentReplies(stored, runs) {
  /** @type {Map<string, Reply>} */
  const out = new Map();
  const replies = stored.filter((m) => m.role === "assistant").sort((a, b) => a.created_at.localeCompare(b.created_at));
  for (const run of runs) {
    const m = replies.find((x) => x.created_at >= run.finished_at && !out.has(x.id));
    if (!m) continue;
    const started = Date.parse(run.started_at), ended = Date.parse(run.finished_at);
    const r = run.events.reduce((acc, e) => reduceReply(acc, { event: "commons.agent", data: JSON.stringify(typeof e.at === "number" ? e : { ...e, at: started }) }), emptyReply());
    const outcome = run.status === "done" ? "success" : run.status;
    const agent = { files: 0, ...r.agent, started, at: ended, ended, outcome }; // the row's times: the run began before its first event
    out.set(m.id, { ...r, agent, status: m.status, ask: null, done: r.done ?? { served_model: m.model } });
  }
  return out;
}

/** A duration as "12s" or "4:07". @param {number} ms */
export const durationText = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** A coding agent reply's state in one line: "Running · 4:12 · 9 actions", "Waiting for your approval · …", "Done · 7:40 · 14 actions · 8 files", "Stopped", "Failed (timeout)", or "Connection lost" when the page stopped hearing from a run that never said it ended. Null for any other reply. @param {Reply} r @param {number} now */
export function agentStatus(r, now) {
  const a = r.agent;
  if (!a) return null;
  const live = r.status === "streaming";
  const state = r.ask && live ? "waiting" : live ? "running" : a.outcome === "success" ? "done" : a.outcome === "stopped" ? "stopped" : a.outcome ? "failed" : "lost";
  const time = durationText((a.ended ?? (live ? now : a.at)) - a.started);
  const words = { waiting: t("chat.agent.waiting"), running: t("chat.agent.running"), done: t("chat.agent.done"), stopped: t("chat.agent.stopped"), failed: t("chat.agent.failed", { outcome: a.outcome ?? "" }), lost: t("chat.agent.lost") };
  const items = [words[state], time];
  if (r.tools.length) items.push(t("chat.agent.actions", { n: r.tools.length }));
  if (a.files) items.push(t("chat.agent.files", { n: a.files }));
  return { state, text: items.join(" · ") };
}

/** One line for the calls of a reply: "Searched the web · 3 pages read · Used reach_read, dish_lookup"; a search that only failed is "Web search failed"; empty when none ran. @param {import("./reducer.js").ToolCall[]} tools */
export function toolSummary(tools) {
  const searches = tools.filter((c) => (c.name === "search_web" || c.name === "research_search") && c.status !== "running"); // a running one says so on its own card
  const searched = !searches.length ? "" : searches.some((c) => c.status === "ok") ? t("chat.tool.searched") : t("chat.tool.searchFailed");
  const pages = tools.filter((c) => c.name === "fetch_url" && c.status === "ok").length;
  const others = [...new Set(tools.filter((c) => !SEARCHED.includes(c.name)).map((c) => c.name))];
  return [searched, pages ? (pages === 1 ? t("chat.tool.pageRead") : t("chat.tool.pagesRead", { n: pages })) : "", others.length ? t("chat.tool.used", { names: others.join(", ") }) : ""].filter(Boolean).join(" · ");
}

/** What the reply stands on, as lines under it: how many pages and sites, then what the check did not find. @param {import("./reducer.js").Cites | undefined} c @returns {{ text: string, warn: boolean }[]} */
export function citeNotes(c) {
  if (!c) return [];
  const base = c.pages === 0 ? t("chat.cites.none") : c.sites === 1 ? t("chat.cites.oneSite", { pages: c.pages }) : t("chat.cites.sites", { pages: c.pages, sites: c.sites });
  return [
    { text: base, warn: c.sites < 2 },
    ...(c.unknown?.length ? [{ text: t("chat.cites.unknown", { n: c.unknown.map((n) => `[${n}]`).join(" ") }), warn: true }] : []),
    ...(c.missing ?? []).map((m) => ({ text: m.n.length ? t("chat.cites.missing", { values: m.values.join(" · "), n: m.n.map((n) => `[${n}]`).join(" ") }) : t("chat.cites.unread", { values: m.values.join(" · ") }), warn: true })),
  ];
}

/** A source link for the page: http(s) only. @param {string} raw @returns {string | null} */
export function httpHref(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** The warning above the composer when Search is on and a web service is down; null otherwise. @param {boolean} search @param {{ searxng: boolean, extract: boolean } | null | undefined} web */
export function searchWarning(search, web) {
  if (!search || !web || (web.searxng && web.extract)) return null;
  return t("chat.searchDown", { what: !web.searxng && !web.extract ? t("chat.searchDownBoth") : !web.searxng ? t("chat.searchDownSearx") : t("chat.searchDownExtract") });
}

/** @typedef {{ id: string, parent_id: string | null, status: "running" | "done" | "failed", started_at: string, error: string | null }} Run */

/**
 * The line under the thread for an @read run (§10a): "Agent working… (started 2 min ago)" and keep polling while it runs, or why it failed.
 * Only for the run that answers the message the thread ends on; a finished run's reply is a message of its own.
 * @param {Run | null | undefined} run @param {string | null} leaf the last message shown @param {number} now ms @returns {{ text: string, poll: boolean, failed: boolean } | null}
 */
export function runView(run, leaf, now) {
  if (!run || run.status === "done" || run.parent_id !== leaf) return null;
  if (run.status === "failed") return { text: t("chat.agentFailed", { message: run.error ?? "—" }), poll: false, failed: true };
  const min = Math.max(0, Math.floor((now - Date.parse(run.started_at)) / 60000));
  const ago = min < 1 ? t("chat.agentJust") : min < 60 ? t("chat.agentMinutes", { n: min }) : t("chat.agentHours", { n: Math.floor(min / 60) });
  return { text: t("chat.agentWorking", { ago }), poll: true, failed: false };
}

/** The model that answered: the served one, else the routed one. @param {Reply} r @returns {string | null} */
export const servedModel = (r) => r.done?.served_model ?? r.route?.model ?? null;

/** The footer under a reply: model, route, cost, memories, duration, a Search left unused, fallback; and the record link once the reply is done. @param {Reply} r */
export function footerModel(r) {
  const { route, memory, done } = r;
  /** @type {string[]} */
  const items = [];
  const model = servedModel(r);
  if (model) items.push(model);
  if (route) {
    const where = route.family && route.rung !== null && route.rung !== undefined ? t("chat.rung", { family: route.family, rung: route.rung }) : route.tier;
    const how = [where, route.decided_by].filter(Boolean).join(" · ");
    if (how) items.push(how);
    if (route.reason) items.push(String(route.reason)); // visible text: a title is out of reach for keyboard and touch
  }
  if (done && done.cost_usd !== undefined) items.push(done.cost_usd === null ? t("chat.costUnknown") : spendText(done.cost_usd, 0)); // undefined: a reply read back from the store, which keeps no cost
  const n = memory?.items?.length ?? 0;
  if (n) items.push(n === 1 ? t("chat.memory") : t("chat.memories", { n }));
  if (typeof done?.duration_ms === "number") items.push(t("chat.seconds", { s: (done.duration_ms / 1000).toFixed(1) }));
  if (r.searchOn && r.status === "done" && !r.tools.some((c) => SEARCHED.includes(c.name))) items.push(t("chat.searchUnused"));
  if (done?.budget) items.push(done.budget.reason === "unknown_cost" ? t("chat.budgetUnknown", { model: done.budget.model }) : t("chat.budget"));
  if (done?.fallback) items.push(t("chat.fallback", { from: done.fallback.from }));
  return { items, recordHref: done?.conversation_id ? link("conversations", done.conversation_id) : null };
}

/** Esc stops the reply, except while an input method composes (there Esc cancels the composition). @param {{ key: string, isComposing: boolean, keyCode: number }} e */
export const stopKey = (e) => e.key === "Escape" && !e.isComposing && e.keyCode !== 229;

/**
 * Which money limit stopped a reply: Commons's day, this client's own, or the provider's credit; null for any other error.
 * Providers name an empty account differently (402, OpenAI's `insufficient_quota`, Anthropic's 400 text).
 * @param {string} code @param {string} message
 */
export const stopKind = (code, message) =>
  code === "spend_cap" ? "daily"
  : code === "client_spend_cap" ? "client"
  : code === "402" || code === "upstream.http_402" || /credit balance|insufficient_quota|insufficient credits/i.test(`${code} ${message}`) ? "credit"
  : null;

/** The `lang` for a message: "he" when it holds Hebrew letters (so a screen reader switches voice), else none (the page's "en"). @param {string} text */
export const langOf = (text) => (/[\u0590-\u05FF]/.test(text) ? "he" : undefined);

/** The line above the thread when the chat would run without Open WebUI's memories (§10a); null when fine or not known yet. @param {AppState | null} s */
export function appWarning(s) {
  if (!s) return null;
  if (!s.present) return t("chat.app_missing");
  if (s.shared === false) return t("chat.app_not_shared");
  return null;
}

const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"; // 64: a byte & 63 is unbiased

/** A new chat id for this tab, fitting the engine's `chat_id` (`/^[A-Za-z0-9_-]{8,64}$/`). */
export const newChatId = () => "tab_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => URL_SAFE[b & 63]).join("");

/** @typedef {{ id: string, parent_id: string | null, role: "user" | "assistant", parts: ({ type: "text", text: string } | { type: "image", data_url: string } | { type: "doc", file_id: string } | { type: "tool", id: string, name: string, args: string, ok: boolean, summary: string, ms: number, sources?: import("./reducer.js").Source[], leads?: { url: string, title: string }[] } | ({ type: "cites" } & import("./reducer.js").Cites))[], model: string | null, status: "done" | "stopped" | "error", redact_count: number, request_id: string | null, created_at: string }} Stored */

/** The tool calls and sources of a stored reply, as the reducer would have built them from `commons.tool` events. @param {Stored["parts"]} parts @returns {{ tools: import("./reducer.js").ToolCall[], sources: import("./reducer.js").Source[], cites?: import("./reducer.js").Cites }} */
export function storedTools(parts) {
  const calls = parts.flatMap((p) => (p.type === "tool" ? [p] : []));
  const cites = parts.find((p) => p.type === "cites");
  return {
    tools: calls.map((p) => ({ id: p.id, name: p.name, status: p.ok ? "ok" : "error", args: p.args, summary: p.summary, ms: p.ms, ...(p.sources?.length ? { sources: p.sources } : {}), ...(p.leads?.length ? { leads: p.leads } : {}) })),
    sources: withEarlier(calls.flatMap((p) => p.sources ?? []), cites?.earlier),
    ...(cites ? { cites } : {}),
  };
}

/**
 * The branch ending at `leaf` as page messages. A reply streamed in this tab keeps its footer facts (`facts` by message id); one read back
 * from the store shows its model and the record link only. The last reply offers Regenerate, from the user message before it.
 * @param {Stored[]} stored @param {string | null} leaf @param {string} conversationId @param {Map<string, Reply>} facts @param {Map<string, string>} [names] file names by file id @returns {Msg[]}
 */
export function displayPath(stored, leaf, conversationId, facts, names = new Map()) {
  const path = pathTo(stored, leaf);
  return path.map((m, i) => {
    const sibs = siblings(stored, m);
    const at = sibs.findIndex((x) => x.id === m.id);
    const nav = sibs.length > 1 ? { n: at + 1, m: sibs.length, prev: sibs[at - 1]?.id ?? null, next: sibs[at + 1]?.id ?? null } : undefined;
    const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    const redact = m.redact_count || undefined; // the badge counts what the store masked in this message
    if (m.role === "user") return { id: m.id, role: "user", text, images: m.parts.flatMap((p) => (p.type === "image" ? [p.data_url] : [])), docs: m.parts.flatMap((p) => (p.type === "doc" ? [{ name: names.get(p.file_id) ?? p.file_id }] : [])), redact, canEdit: true, ...(nav ? { nav } : {}) };
    /** @type {Reply} */
    const reply = facts.get(m.id) ?? {
      status: m.status,
      parts: [...(text ? [{ type: /** @type {const} */ ("text"), text }] : []), ...(m.status === "error" ? [{ type: /** @type {const} */ ("error"), code: "error", message: t("chat.storedError") }] : [])],
      route: null,
      memory: null,
      ask: null,
      done: { served_model: m.model, conversation_id: conversationId },
      ...storedTools(m.parts),
    };
    const before = path[i - 1];
    return { id: m.id, role: "assistant", reply, requestId: m.request_id, redact, ...(nav ? { nav } : {}), ...(i === path.length - 1 && before?.role === "user" ? { canRegen: before.id } : {}) };
  });
}
