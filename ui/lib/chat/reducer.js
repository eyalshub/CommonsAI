// @ts-check
// The chat reply as a pure fold over SSE events: nothing here touches the DOM or mutates its input.

/** @typedef {{ type: "text", text: string } | { type: "reasoning", text: string } | { type: "error", code: string, message: string }} Part */
/** @typedef {{ n: number, url: string, title: string }} Source */
/** @typedef {{ id: string, name: string, status: "running" | "ok" | "error", args?: string, summary?: string, ms?: number, sources?: Source[], leads?: { url: string, title: string }[], label?: string, started?: number }} ToolCall leads: pages a search pointed at, not opened; label: a coding agent's command, file or pattern in one line; started: when it began (ms) */
/** @typedef {{ started: number, at: number, ended?: number, outcome?: string, files: number }} AgentRun a coding agent run as the reply follows it: first and latest event time (ms), its end and outcome, files changed */
/** @typedef {{ pages: number, sites: number, earlier: Source[], unknown: number[], missing: { n: number[], values: string[] }[] }} Cites what the engine found when it checked the reply's citations */
/** @typedef {{ id: string, question: string, options: string[], kind?: "url" }} Ask a question the reply is waiting on: ask_user, or (kind url) may this address be opened */
/** @typedef {{ status: "streaming" | "done" | "error" | "stopped", parts: Part[], route: any, memory: any, done: any, tools: ToolCall[], sources: Source[], ask: Ask | null, cites?: Cites, searchOn?: boolean, agent?: AgentRun }} Reply searchOn: the web search was offered to the model (this tab's replies only); agent: set by `commons.agent` events */

/** @returns {Reply} */
export const emptyReply = () => ({ status: "streaming", parts: [], route: null, memory: null, done: null, tools: [], sources: [], ask: null });

/** `commons.tool` events by call id; every source of every call, by its number. @param {Reply} r @param {any} d @returns {Reply} */
function withTool(r, d) {
  if (typeof d.id !== "string" || typeof d.name !== "string") return r;
  /** @type {ToolCall} */
  const call = { id: d.id, name: d.name, status: d.status === "ok" || d.status === "error" ? d.status : "running", ...(typeof d.args === "string" ? { args: d.args } : {}), ...(typeof d.summary === "string" ? { summary: d.summary } : {}), ...(typeof d.ms === "number" ? { ms: d.ms } : {}), ...(typeof d.label === "string" && d.label ? { label: d.label } : {}), ...(typeof d.started === "number" ? { started: d.started } : {}) };
  const sources = Array.isArray(d.sources) ? d.sources.filter((/** @type {any} */ s) => s && Number.isInteger(s.n) && typeof s.url === "string").map((/** @type {any} */ s) => ({ n: s.n, url: s.url, title: String(s.title ?? s.url) })) : [];
  if (sources.length) call.sources = sources;
  if (Array.isArray(d.leads) && d.leads.length) call.leads = d.leads.filter((/** @type {any} */ s) => typeof s?.url === "string").map((/** @type {any} */ s) => ({ url: s.url, title: String(s.title ?? s.url) }));
  const at = r.tools.findIndex((x) => x.id === call.id);
  const tools = at < 0 ? [...r.tools, call] : r.tools.map((x, i) => (i === at ? call : x));
  const known = new Set(r.sources.map((s) => s.n));
  return { ...r, tools, sources: [...r.sources, ...sources.filter((/** @type {Source} */ s) => !known.has(s.n))].sort((a, b) => a.n - b.n) };
}

/** The reply's own sources and the cited pages of earlier replies, by number. @param {Source[]} own @param {Source[] | undefined} earlier @returns {Source[]} */
export const withEarlier = (own, earlier) => [...own, ...(earlier ?? []).filter((s) => !own.some((x) => x.n === s.n))].sort((a, b) => a.n - b.n);

/** @param {Part[]} parts @param {"text" | "reasoning"} type @param {string} text @returns {Part[]} */
function append(parts, type, text) {
  const last = parts[parts.length - 1];
  if (last?.type === type) return [...parts.slice(0, -1), { type, text: last.text + text }];
  return [...parts, { type, text }];
}

/** @param {Reply} r @param {{ event?: string, data: string }} ev @returns {Reply} */
export function reduceReply(r, ev) {
  if (ev.data === "[DONE]") return r;
  let d;
  try { d = JSON.parse(ev.data); } catch { return r; }
  if (!d || typeof d !== "object") return r;
  if (ev.event === "commons.route") return { ...r, route: d };
  if (ev.event === "commons.memory") return { ...r, memory: d };
  if (ev.event === "commons.tool") return d.status === "ok" || d.status === "error" ? { ...withTool(r, d), ask: null } : withTool(r, d); // a tool that finished ends its question
  if (ev.event === "commons.cites") return { ...r, cites: d, sources: withEarlier(r.sources, d.earlier) };
  if (ev.event === "commons.ask") return typeof d.id === "string" && typeof d.question === "string" ? { ...r, ask: { id: d.id, question: d.question, options: Array.isArray(d.options) ? d.options.filter((/** @type {any} */ o) => typeof o === "string") : [], ...(d.kind === "url" ? { kind: "url" } : {}) } } : r;
  if (ev.event === "commons.agent") return reduceAgent(r, d);
  if (ev.event === "commons.agent.ask") return typeof d.ask_id === "string" && typeof d.tool === "string" ? { ...r, ask: { id: d.ask_id, question: `${d.tool}: ${JSON.stringify(d.input ?? {})}`, options: ["allow", "deny"] } } : r;
  if (ev.event === "commons.done") {
    if (!d.error) return { ...r, ask: null, done: d, status: "done" };
    const e = d.error; // an object { code?, message? } or a bare string
    const code = String((typeof e === "object" ? e.code : null) ?? "error");
    const message = typeof e === "string" ? e : String(e.message ?? e.code ?? "error");
    return { ...r, ask: null, done: d, status: "error", parts: [...r.parts, { type: "error", code, message }] };
  }
  if (ev.event) return r;
  const delta = d.choices?.[0]?.delta;
  if (!delta) return r;
  let parts = r.parts;
  const reasoning = delta.reasoning ?? delta.reasoning_content;
  if (typeof reasoning === "string" && reasoning) parts = append(parts, "reasoning", reasoning);
  if (typeof delta.content === "string" && delta.content) parts = append(parts, "text", delta.content);
  return parts === r.parts ? r : { ...r, parts };
}

/** A coding agent's tool call in one line: the command, the file (last two path parts) or the pattern; "" when none. @param {string} name @param {any} input */
export function agentLabel(name, input) {
  if (!input || typeof input !== "object") return "";
  const one = (/** @type {unknown} */ s) => (typeof s === "string" ? s.trim().split("\n")[0].slice(0, 100) : "");
  if (name === "Bash" || name === "PowerShell") return one(input.command);
  const file = input.file_path ?? input.notebook_path ?? input.path;
  if (typeof file === "string") return one(file.split(/[\\/]/).slice(-2).join("/"));
  return one(input.pattern);
}

/** One event of a coding agent run (contract C6, spec §5) folded into the reply. Its time is the adapter's `at`, else when the page got it. @param {Reply} r0 @param {any} d @returns {Reply} */
function reduceAgent(r0, d) {
  const now = typeof d.at === "number" ? d.at : Date.now();
  /** @type {AgentRun} */
  const run = { ...(r0.agent ?? { started: now, files: 0 }), at: now };
  /** @type {Reply} */
  const r = { ...r0, agent: run };
  const line = (/** @type {string} */ text) => ({ ...r, parts: append(r.parts, "text", (r.parts.length ? "\n\n" : "") + text) });
  switch (d.type) {
    case "started": return typeof d.branch === "string" ? line(`\`${d.branch}\``) : r;
    case "step": case "text": return typeof d.text === "string" && d.text ? line(d.text) : r;
    case "tool": {
      const prev = r.tools.find((x) => x.id === d.id); // the end event has no input: keep what the start had
      const started = prev?.started ?? now;
      const label = prev?.label ?? agentLabel(d.name, d.input);
      const args = prev?.args ?? (d.input ? JSON.stringify(d.input).slice(0, 300) : undefined);
      return { ...withTool(r, { id: d.id, name: d.name, status: d.status, args, label, started, ...(d.status === "ok" || d.status === "error" ? { ms: now - started } : {}) }), ask: null };
    }
    case "changed": return Array.isArray(d.files) && d.files.length ? { ...line(d.files.map((/** @type {any} */ f) => `- ${f.path} (+${f.added} −${f.removed})`).join("\n")), agent: { ...run, files: d.files.length } } : r;
    case "error": return { ...r, parts: [...r.parts, { type: "error", code: "agent", message: String(d.message ?? "error") }] };
    case "done": {
      const ended = { ...(typeof d.summary === "string" && d.summary ? line(d.summary) : r), agent: { ...run, ended: now, outcome: String(d.outcome ?? "error") } };
      return d.outcome === "success" ? { ...ended, ask: null, done: d, status: "done" } : { ...ended, ask: null, done: d, status: "error", parts: [...ended.parts, { type: "error", code: String(d.outcome ?? "error"), message: String(d.outcome ?? "error") }] };
    }
    default: return r;
  }
}

/** @param {Reply} r @returns {Reply} */
export const stopReply = (r) => (r.status === "done" || r.status === "error" ? r : { ...r, ask: null, status: "stopped" });

/** A read that broke before `commons.done`; a reply already done or failed is kept as it is. @param {Reply} r @param {string} message @param {string} [code] the HTTP status when there was one @returns {Reply} */
export const failReply = (r, message, code = "client") =>
  r.status === "done" || r.status === "error" ? r : { ...r, ask: null, status: "error", parts: [...r.parts, { type: "error", code, message }] };
