// @ts-check
// Memory detail (§7.1): from where, to where? The value, its superseded and scheduled chain, the audit timeline with a before/after diff and source,
// the save decisions, the source conversation, the turns it was injected into and the retrievals where it fell below the floor; and every memory action
// (§9.3), each saying what will happen and what it may cost before it asks (§7.2).
import { Component } from "../vendor/preact.module.js";
import { html, table, facts, empty, ErrorBox, Load, whenCell } from "../lib/view.js";
import { get, post } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, ms, num, when } from "../lib/format.js";
import { jsonView } from "../lib/json-view.js";
import { t } from "../lib/i18n.js";

/** A memory's project as read: null is global, `_unassigned` waits for one. @param {string | null | undefined} p */
export const projectText = (p) => (p === null || p === undefined ? "global" : p === "_unassigned" ? "_unassigned (no project yet)" : p);
/** A score to three decimals. @param {number | null | undefined} x */
export const score = (x) => (x === null || x === undefined ? "—" : x.toFixed(3));

/** @param {string} key @param {any} v */
function shown(key, v) {
  if (key === "embedding") return v === null || v === undefined ? "none" : Array.isArray(v) ? `vector of ${v.length} numbers` : String(v);
  if (key === "project" && v === null) return "global";
  if (v === null || v === undefined) return "—";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/**
 * The fields an audit row changed, in row order: an insert (no before) shows every field, a remove (no after) every field gone; the vector is summarised.
 * @param {Record<string, any> | null} before @param {Record<string, any> | null} after @returns {{ field: string, before: string, after: string }[]}
 */
export function auditDiff(before, after) {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  return keys.flatMap((k) => {
    const b = before?.[k];
    const a = after?.[k];
    if (before && after && JSON.stringify(b) === JSON.stringify(a)) return [];
    const changed = k === "embedding" && Array.isArray(a) && Array.isArray(b) ? " (changed)" : "";
    return [{ field: k, before: before ? shown(k, b) : "—", after: after ? `${shown(k, a)}${changed}` : "—" }];
  });
}

/** The rows linked to this memory: its live value, its older (superseded) and scheduled values. @param {any[]} chain @param {any} memory @param {string} tz @returns {import("../lib/view.js").TableModel} */
export function chainTable(chain, memory, tz) {
  const relation = (/** @type {any} */ r) =>
    r.id === memory.superseded_by ? "live value" : r.state === "scheduled" ? `scheduled from ${r.valid_from}` : r.state === "superseded" ? "older value (superseded)" : r.state;
  return {
    columns: [t("col.memory"), t("col.relation"), t("col.title"), t("col.content"), t("col.validFrom"), t("col.updated")],
    rows: chain.filter((r) => r.id !== memory.id).map((r) => ({ key: r.id, href: link("memories", r.id), cells: [r.id, relation(r), r.title, r.content, r.valid_from, whenCell(r.updated_at, tz)] })),
    empty: t("empty.noOtherValueA"),
  };
}

/** The save decisions that touched this memory (§9.1). @param {any[]} decisions @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const decisionTable = (decisions, tz) => ({
  columns: [t("col.at"), t("col.source"), t("col.outcome"), t("col.relationship"), t("col.judge"), t("col.judgeTime"), t("col.candidates"), t("col.reflectionRun"), t("col.error")],
  rows: decisions.map((d) => ({
    key: d.id,
    cls: d.error_code ? "warn" : undefined,
    cells: [whenCell(d.at, tz), d.source, d.outcome, d.relationship, d.judge, { text: ms(d.judge_ms), cls: "num" }, { text: num(d.candidates), cls: "num" }, d.reflection_run_id ?? "—", d.error_code ?? "—"],
  })),
  empty: t("empty.noSaveDecisionMemories"),
});

/** Retrievals of this memory: the requests it was injected into, or where it was a candidate below the floor. @param {any[]} items @param {string} tz @param {string} emptyText @returns {import("../lib/view.js").TableModel} */
export const retrievalTable = (items, tz, emptyText) => ({
  columns: [t("col.at"), t("col.conversation"), t("col.turn"), t("col.request"), t("col.rank"), t("col.score"), t("col.cosine"), t("col.keyword")],
  rows: items.map((i) => ({
    key: `${i.request_id}|${i.rank}`,
    href: link("conversations", i.conversation_id),
    cells: [whenCell(i.at, tz), i.conversation_id, i.turn_id ?? "—", i.request_id, { text: num(i.rank), cls: "num" }, { text: score(i.score), cls: "num" }, { text: score(i.cosine), cls: "num" }, { text: num(i.keyword), cls: "num" }],
  })),
  empty: emptyText,
});

/** The actions a memory in this state allows (the store refuses the others). @param {{ memory: any, deleted: boolean, audit: any[] }} d @returns {string[]} */
export function actionsFor(d) {
  if (!d.memory) return d.deleted && d.audit[d.audit.length - 1]?.action === "remove" ? ["undelete", "flag"] : ["flag"];
  if (d.memory.state === "active") return ["correct", "move", "delete", "flag"];
  if (d.memory.state === "superseded") return ["restore", "delete", "flag"];
  if (d.memory.state === "rejected") return ["admit", "delete", "flag"];
  return ["delete", "flag"];
}

const LABELS = /** @type {Record<string, string>} */ ({
  add: "Add", correct: "Correct", move: "Move", delete: "Delete", restore: "Restore this value", undelete: "Undelete", admit: "Admit", flag: "Flag",
  run: "Run now", dry_run: "Dry-run", compare: "Compare", eval: "Run eval", benchmark_review: "Review candidates with a model", resolve: "Resolve",
  benchmark_add: "Add to benchmark", benchmark_remove: "Remove from benchmark",
});

/** The actions that may call a model: their confirmation shows `GET estimate` (D5, §10.7); the names are the estimate's actions. */
export const SPENDING = new Set(["add", "correct", "preview", "run", "dry_run", "compare", "eval", "benchmark_review"]);

/** The flag labels offered per target (the eval labels that take that target, plus the general ones). */
export const FLAG_LABELS = /** @type {Record<string, string[]>} */ ({
  memory: ["memory_wrong", "memory_should_not_exist", "good_example", "other"],
  request: ["bad_answer", "missed_memory", "wrong_memory_injected", "memory_baseline", "slow", "too_expensive", "wrong_model", "good_example", "other"],
  turn: ["bad_answer", "missed_memory", "wrong_memory_injected", "memory_baseline", "slow", "too_expensive", "wrong_model", "good_example", "other"],
  conversation: ["bad_answer", "slow", "too_expensive", "wrong_model", "good_example", "other"],
  reflection_run: ["memory_wrong", "good_example", "other"],
});

/**
 * The server's estimate as one sentence: the total (unknown, never $0, when a call has no price) or the refusal the action would get,
 * each call with its tokens and price, and today's dashboard spend against the cap.
 * @param {{ parts: { call: string, model: string, input_tokens: number, output_tokens: number, usd: number | null }[], total_usd: number | null, spent_today: number, cap: number, refusal: string | null }} e
 */
export function estimateText(e) {
  /** @type {Map<string, { p: any, n: number }>} */
  const groups = new Map();
  for (const p of e.parts) {
    const k = JSON.stringify(p);
    const g = groups.get(k);
    if (g) g.n++;
    else groups.set(k, { p, n: 1 });
  }
  const calls = [...groups.values()].map(({ p, n }) => {
    const each = n > 1 ? t("confirm.each") : "";
    return t("confirm.call", {
      times: n > 1 ? t("confirm.times", { n }) : "", call: p.call, model: p.model, input: num(p.input_tokens),
      output: p.output_tokens ? t("confirm.out", { n: num(p.output_tokens) }) : "", each, price: p.usd === null ? t("confirm.noPrice") : `${money(p.usd)}${each}`,
    });
  });
  const head = e.refusal
    ? t("confirm.refused", { reason: e.refusal })
    : e.parts.length ? t("confirm.cost", { total: e.total_usd === null ? t("confirm.unknown") : money(e.total_usd) }) : t("confirm.noCall");
  return `${head}${calls.length ? t("confirm.calls", { list: calls.join("; ") }) : ""}${t("confirm.spent", { spent: money(e.spent_today), cap: money(e.cap) })}`;
}
/** @param {any} input */
const target = (input) => (input.global ? t("confirm.targetGlobal") : t("confirm.targetProject", { project: input.project }));

/**
 * What an action will do and what it may cost, before it asks (§7.2). Every sentence is a string-table entry with {placeholders}; an optional part is its own entry.
 * @param {string} action @param {{ memory?: any, chain?: any[], input?: any, id?: string | null, kind?: string }} ctx
 */
export function confirmText(action, ctx) {
  const m = ctx.memory;
  const input = ctx.input ?? {};
  const linked = (ctx.chain ?? []).filter((r) => m && r.superseded_by === m.id).length;
  const values = t(linked === 1 ? "confirm.valuesOne" : "confirm.valuesMany", { n: linked });
  const id = ctx.id ?? input.conversation_id;
  switch (action) {
    case "add":
      return t("confirm.add", { title: input.title, kind: input.kind, target: target(input), from: input.valid_from ? t("confirm.from", { date: input.valid_from }) : "" });
    case "correct": {
      const what = input.valid_from ? t("confirm.correctFrom", { date: input.valid_from }) : t("confirm.correctNow");
      return t("confirm.correct", { what });
    }
    case "move":
      return t("confirm.move", {
        from: m?.project ?? t("confirm.global"), to: input.global ? t("confirm.global") : String(input.project), linked: linked ? t("confirm.withValues", { values }) : "",
        promote: input.global ? t("confirm.promote") : "",
      });
    case "delete":
      return t("confirm.delete", {
        linked: linked ? t("confirm.andValues", { values }) : "", rows: `${1 + linked} ${t(linked ? "confirm.rows" : "confirm.row")}`,
        them: t(linked ? "confirm.them" : "confirm.it"), id: m?.id ?? ctx.id, were: t(linked ? "confirm.they" : "confirm.it"),
      });
    case "restore":
      return t("confirm.restore", { id: m?.superseded_by });
    case "undelete":
      return t("confirm.undelete", { id: String(ctx.id) });
    case "admit":
      return t("confirm.admit", { reason: m?.reject_reason ?? "—" });
    case "flag":
      return t("confirm.flag", {
        label: input.label, kind: (ctx.kind ?? "memory").replace("_", " "), ref: input.ref_id ? t("confirm.flagRef", { id: input.ref_id }) : "",
        note: input.note ? t("confirm.withNote", { note: input.note }) : "",
      });
    case "preview":
      return t("confirm.preview", { scope: input.project ? t("confirm.targetProject", { project: input.project }) : t("confirm.globalOnly") });
    case "run":
      return t("confirm.run", { id });
    case "dry_run": {
      const range = input.from_turn || input.to_turn ? t("confirm.turnsRange", { from: input.from_turn || "1", to: input.to_turn || t("confirm.theLast") }) : t("confirm.notYetReflected");
      return t("confirm.dryRun", { range, id });
    }
    case "compare": {
      const body = t(input.body === "forwarded" ? "confirm.bodyForwarded" : "confirm.bodyRecorded");
      return t("confirm.compare", {
        body, id: ctx.id ?? input.request_id, models: modelsOf(input).join(", ") || t("confirm.modelsYouName"),
        stored: input.annotation_id ? t("confirm.storedOnFlag", { id: input.annotation_id }) : "",
      });
    }
    case "eval":
      return t("confirm.eval", { scope: ctx.id ? t("confirm.flagId", { id: ctx.id }) : t("confirm.everyFlag", { status: input.status ?? "open" }) });
    case "benchmark_review":
      return t("confirm.benchmarkReview", { model: input.model || "measure.review_model" });
    case "benchmark_add":
      return t("confirm.benchmarkAdd", { id: String(ctx.id), note: input.note ? t("confirm.withNote", { note: input.note }) : "" });
    case "benchmark_remove":
      return t("confirm.benchmarkRemove", { id: String(ctx.id) });
    case "resolve":
      return t("confirm.resolve", { id: String(ctx.id), status: input.status ?? "resolved", resolution: input.resolution ? t("confirm.withNote", { note: input.resolution }) : "" });
  }
  return action;
}

/** The models of a compare form: comma or space separated. @param {any} input @returns {string[]} */
const modelsOf = (input) => String(input.models ?? "").split(/[\s,]+/).filter(Boolean);
/** A turn number from a form field, or nothing. @param {any} v */
const turnOf = (v) => (v === undefined || v === "" ? undefined : Number(v));

/** @param {any} input */
const where = (input) => (input.global ? { global: true } : { project: input.project });
/** @param {Record<string, any>} o */
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""));

/**
 * The POST an action sends (§9.3): the pages and the Review Focus 5 test build it here. `id` is the action's target (a memory, a flag's
 * target of `kind`, a conversation for run and dry-run, a request for compare, a flag for eval and resolve); with none, the form names it.
 * @param {string} action @param {string | null} id @param {any} input @param {string} [kind] @returns {{ path: string, body: Record<string, any> }}
 */
export function actionRequest(action, id, input, kind = "memory") {
  const at = `memories/${encodeURIComponent(String(id))}`;
  switch (action) {
    case "add":
      return { path: "memories", body: given({ kind: input.kind, title: input.title, content: input.content, ...where(input), valid_from: input.valid_from }) };
    case "correct":
      return { path: `${at}/correct`, body: given({ content: input.content, title: input.title, valid_from: input.valid_from }) };
    case "move":
      return { path: `${at}/move`, body: where(input) };
    case "delete":
      return { path: `${at}/delete`, body: {} };
    case "restore":
    case "undelete": // the server dispatches as the CLI does: a row still here is restored, a missing one undeleted
      return { path: `${at}/restore`, body: {} };
    case "admit": // global: a row under a profile default comes back at the user level
      return { path: `${at}/admit`, body: input.global ? { project: null } : given({ project: input.project }) };
    case "flag":
      return { path: "annotations", body: given({ target_kind: kind, target_id: id, label: input.label, ref_id: input.ref_id, note: input.note }) };
    case "run":
      return { path: "reflection/run", body: { conversation_id: id ?? input.conversation_id } };
    case "dry_run":
      return { path: "reflection/dry-run", body: given({ conversation_id: id ?? input.conversation_id, from_turn: turnOf(input.from_turn), to_turn: turnOf(input.to_turn) }) };
    case "compare":
      return { path: "compare", body: given({ request_id: id ?? input.request_id, models: modelsOf(input), body: input.body || "client", annotation_id: input.annotation_id }) };
    case "eval":
      return { path: "eval", body: id ? { annotation_ids: [id] } : { status: input.status || "open" } };
    case "benchmark_review":
      return { path: "benchmark/review", body: given({ model: input.model }) };
    case "benchmark_add":
      return { path: "annotations", body: given({ target_kind: "request", target_id: id, label: "benchmark", note: input.note }) };
    case "benchmark_remove":
      return { path: `annotations/${encodeURIComponent(String(id))}/resolve`, body: { status: "wont_fix" } };
    case "resolve":
      return { path: `annotations/${encodeURIComponent(String(id))}/resolve`, body: given({ status: input.status || "resolved", resolution: input.resolution }) };
  }
  throw new Error(`no action ${action}`);
}

/** @param {string} name @param {string} label @param {Record<string, any>} [attrs] */
const field = (name, label, attrs = {}) => html`<label>${label}<input name=${name} ...${attrs} /></label>`;
/** @param {string} name @param {string} label @param {string[]} options */
const choice = (name, label, options) => html`<label>${label}<select name=${name}>${options.map((o) => html`<option value=${o}>${o}</option>`)}</select></label>`;
export const KINDS = ["fact", "preference", "procedure", "contact", "identity", "project", "constraint"];
/** One line, as reflection stores titles and content: a browser input would drop line breaks silently. @param {string} t */
export const oneLine = (t) => t.trim().replace(/\s*[\r\n]+\s*/g, " ");

/** The longest encoded `body` the page sends to GET estimate: with the path and headers it stays under Node's 16 KiB header limit (a longer one is a bare 431). */
export const ESTIMATE_URL_MAX = 14_000;
/** The encoded `body` parameter as `get()` sends it (URLSearchParams also encodes `(`, `)`, `!`, `'`, `*`). @param {any} body */
export const estimateQueryLength = (body) => new URLSearchParams({ body: JSON.stringify(body) }).toString().length;

/** Escape cancels an open dialog (§7.2 keyboard). @param {() => void} cancel @returns {(e: KeyboardEvent) => void} */
export const onEscape = (cancel) => (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  cancel();
};
/**
 * Keeps the keyboard with a dialog: each step change focuses the step's first control; a dialog that leaves the page (its action no longer
 * offered after the reload) hands the focus to the page instead of the body.
 */
export class Dialog extends Component {
  /** @param {any} props */
  constructor(props) {
    super(props);
    /** @type {HTMLElement | null} */
    this.box = null;
    this.setBox = (/** @type {HTMLElement | null} */ el) => void (this.box = el);
    /** The estimate asked last; a reply for any other (a cancelled and reopened dialog) is dropped. @type {string | null} */
    this.asked = null;
  }
  /** Asks `GET estimate` for this action and body; only the reply to the latest ask lands. @param {string} action @param {any} body */
  ask(action, body) {
    const key = `${action} ${JSON.stringify(body)}`;
    this.asked = key;
    this.setState({ est: null, estError: null });
    if (estimateQueryLength(body) > ESTIMATE_URL_MAX)
      return Promise.resolve(this.setState({ estError: new Error("this text is too long to send in the address (Node refuses an address over 16 KB); shorten it, especially text outside English") }));
    return get("estimate", { action, body: JSON.stringify(body) }).then(
      (est) => void (this.asked === key && this.setState({ est })),
      (err) => void (this.asked === key && this.setState({ estError: err })),
    );
  }
  /** @param {any} _ @param {{ step: string }} prev */
  componentDidUpdate(_, prev) {
    // the first enabled control: a spending confirmation's Yes is disabled until its estimate lands, so Cancel takes the focus
    if (prev.step !== /** @type {any} */ (this.state).step) /** @type {HTMLElement | null | undefined} */ (this.box?.querySelector("input:enabled, select:enabled, button:enabled"))?.focus();
  }
  componentWillUnmount() {
    if (this.box?.contains(document.activeElement)) document.getElementById("main")?.focus();
  }
  /** @returns {any} each dialog renders its own steps */
  render() {
    return null;
  }
}

/** The server's estimate for a spending action, or why there is none. @param {any} est @param {Error | null} error */
const estimateView = (est, error) =>
  error ? html`<p class="error" role="alert">${`No estimate: ${error.message}`}</p>`
  : est ? html`<p class=${est.refusal ? "error" : "note"} dir="auto">${estimateText(est)}</p>`
  : html`<p class="loading" role="status">Estimating…</p>`;
export { estimateView };

/**
 * One action: a button, then its form (when it takes input), then what it will do and cost with Yes / Cancel, then the server's answer.
 * A refusal (a 409 naming the live memory, the spend cap) is shown as the server wrote it, and the action can be tried again or cancelled.
 * A spending action shows the server's estimate (`GET estimate`) before Yes, and Yes stays off while it is missing or says refused.
 * `kind` is a flag's target kind (default memory); `defaults` pre-fill the form (turn range, models, request).
 * @typedef {{ action: string, id: string | null, kind?: string, defaults?: Record<string, string>, memory?: any, chain?: any[], project?: string, onDone: (result: any) => void }} ActProps
 * @typedef {{ step: string, input: any, busy: boolean, result: any, error: Error | null, est: any, estError: Error | null, stranded: boolean }} ActState
 */
export class Act extends Dialog {
  /** @param {ActProps} props */
  constructor(props) {
    super(props);
    /** @type {ActProps} */
    this.props = props;
    /** @type {ActState} */
    this.state = { step: "closed", input: {}, busy: false, result: null, error: null, est: null, estError: null, stranded: false };
    this.open = () => (this.formless() ? this.check({}) : this.setState({ step: "form", input: {}, error: null }));
    this.close = () => {
      this.asked = null;
      this.setState({ step: "closed", error: null, busy: false });
    };
    this.escape = onEscape(() => (this.state.step === "done" ? this.finish() : this.close()));
    /** @param {SubmitEvent} e */
    this.review = (e) => {
      e.preventDefault();
      /** @type {Record<string, any>} */
      const input = {};
      for (const [k, v] of new FormData(/** @type {HTMLFormElement} */ (e.currentTarget))) if (typeof v === "string") input[k] = k === "global" ? v === "on" : v.trim();
      this.check(input);
    };
    this.confirm = async () => {
      const { path, body } = actionRequest(this.props.action, this.props.id, this.state.input, this.props.kind);
      this.setState({ busy: true, error: null });
      try {
        this.setState({ step: "done", result: await post(path, body), busy: false });
      } catch (err) {
        // a rejected row under a profile default: the server asks for a project or the user level, so the form opens with its answer
        const stranded = this.props.action === "admit" && /profile default: name a project/.test(/** @type {Error} */ (err).message);
        this.setState({ error: /** @type {Error} */ (err), busy: false, ...(stranded ? { stranded, step: "form" } : {}) });
      }
    };
    this.finish = () => {
      const result = this.state.result;
      this.setState({ step: "closed", result: null });
      this.props.onDone(result);
    };
  }

  /** An action that needs no input goes straight to its confirmation. */
  formless() {
    const { action, id } = this.props;
    if (action === "admit") return this.props.memory?.reject_reason !== "needs_project" && !this.state.stranded;
    return ["delete", "restore", "undelete", "benchmark_remove"].includes(action) || ((action === "run" || action === "eval") && id !== null);
  }

  /** The confirmation for this input, with the estimate when the action may spend. @param {Record<string, any>} input */
  check(input) {
    this.setState({ step: "confirm", input, error: null, est: null, estError: null });
    if (SPENDING.has(this.props.action)) void this.ask(this.props.action, actionRequest(this.props.action, this.props.id, input, this.props.kind).body);
  }

  fields() {
    const { action, memory, project, id, kind = "memory", defaults = {} } = this.props;
    const d = (/** @type {string} */ k) => defaults[k] ?? "";
    if (action === "admit")
      return this.state.stranded
        ? html`${field("project", "Project", { maxLength: 200 })} <label><input type="checkbox" name="global" /> global (every project)</label>`
        : field("project", "Project", { required: true, maxLength: 200 });
    if (action === "run") return field("conversation_id", "Conversation", { required: true, value: d("conversation_id"), size: 30 });
    if (action === "dry_run")
      return html`${id === null ? field("conversation_id", "Conversation", { required: true, value: d("conversation_id"), size: 30 }) : null}
        ${field("from_turn", "From turn (blank: after the last reflected)", { type: "number", min: 1, value: d("from_turn") })} ${field("to_turn", "To turn (blank: the last)", { type: "number", min: 1, value: d("to_turn") })}`;
    if (action === "compare")
      return html`${id === null ? field("request_id", "Request", { required: true, value: d("request_id"), size: 30 }) : null}
        ${field("models", "Models (comma separated, up to 8)", { required: true, value: d("models"), size: 40, maxLength: 1000 })}
        ${choice("body", "Body", ["client", "forwarded"])} ${field("annotation_id", "Store the group on flag (optional)", { value: d("annotation_id"), size: 24 })}`;
    if (action === "eval") return choice("status", "Flags with status", ["open", "resolved", "wont_fix"]);
    if (action === "benchmark_review") return field("model", "Model (blank: measure.review_model)", { maxLength: 200, size: 30 });
    if (action === "benchmark_add") return field("note", "What kind of case (short question, web research, code, long chat)", { maxLength: 2000, size: 40 });
    if (action === "resolve") return html`${choice("status", "Status", ["resolved", "wont_fix", "open"])} ${field("resolution", "What changed", { maxLength: 2000, size: 40 })}`;
    if (action === "add")
      return html`${choice("kind", "Kind", KINDS)} ${field("title", "Title", { required: true, maxLength: 200 })} ${field("content", "Content", { required: true, maxLength: 1000, size: 60 })}
        ${field("project", "Project", { value: project ?? "" })} <label><input type="checkbox" name="global" /> global (every project)</label> ${field("valid_from", "Valid from", { type: "date" })}`;
    if (action === "correct")
      return html`${field("content", /[\r\n]/.test(memory?.content ?? "") ? "Corrected content (its line breaks become spaces)" : "Corrected content", { required: true, maxLength: 1000, size: 60, value: oneLine(memory?.content ?? "") })} ${field("title", "Title (blank keeps it)", { maxLength: 200, placeholder: memory?.title ?? "" })}
        ${field("valid_from", "Valid from (blank: today)", { type: "date" })}`;
    if (action === "move") return html`${field("project", "To project")} <label><input type="checkbox" name="global" /> global (every project)</label>`;
    if (action === "flag")
      return html`${choice("label", "Label", FLAG_LABELS[kind] ?? ["other"])}
        ${kind === "request" || kind === "turn" ? field("ref_id", "Memory it concerns (missed_memory, wrong_memory_injected)", { size: 24 }) : null} ${field("note", "Note", { maxLength: 2000, size: 40 })}`;
    return null;
  }

  render() {
    return html`<div class="act" ref=${this.setBox} onKeyDown=${this.escape}>${this.step()}</div>`;
  }

  step() {
    const { action, id, memory, chain, kind } = this.props;
    const { step, input, busy, result, error, est, estError } = this.state;
    const spending = SPENDING.has(action);
    const label = LABELS[action] ?? action;
    if (step === "closed") return html`<button type="button" onClick=${this.open}>${t("memory.opener", { label })}</button>`;
    if (step === "form")
      return html`<form class="action filters row" onSubmit=${this.review} aria-label=${label}>${this.fields()}
        <${ErrorBox} error=${this.state.error} /><button type="submit">${t("memory.review")}</button> <button type="button" onClick=${this.close}>${t("memory.cancel")}</button></form>`;
    if (step === "confirm")
      return html`<div class="action" role="group" aria-label=${`${label}: confirm`}>
        <p dir="auto">${confirmText(action, { memory, chain, input, id, kind })}</p>
        ${spending ? estimateView(est, estError) : null}
        <${ErrorBox} error=${error} />
        <button type="button" onClick=${this.confirm} disabled=${busy || (spending && (!est || !!est.refusal))}>${busy ? t("memory.working") : t("memory.yesDo", { action: label.toLowerCase() })}</button> <button type="button" onClick=${this.close}>${t("memory.cancel")}</button>
      </div>`;
    return html`<div class="action" role="status">
      <p>${`${label}: done. The server answered:`}</p>
      ${answerLink(result)}
      ${jsonView(result)}
      <button type="button" onClick=${this.finish}>${t("memory.closeAndReload")}</button>
    </div>`;
  }
}

/** Where an action's answer can be read next: the new memory, the compare group, the eval run, the reflection run. @param {any} r */
function answerLink(r) {
  const to = r?.memoryId ? ["memories", r.memoryId] : r?.group ? ["models", r.group] : r?.evalRunId ? ["annotations", r.evalRunId] : r?.run?.id ? ["reflection", r.run.id] : null;
  return to ? html`<p><a href=${link(to[0], to[1])}>${`Open ${to[1]}`}</a></p>` : null;
}

/** @param {any} a @param {string} tz */
const auditView = (a, tz) => html`<section class="audit">
  <h3 dir="auto">${`${when(a.at, tz)} · ${a.action} · reason ${a.reason ?? "—"} · source ${a.source ?? "unknown (before M6)"}`}</h3>
  ${table({ columns: [t("col.field"), t("col.before"), t("col.after")], rows: auditDiff(a.before, a.after).map((d) => ({ key: d.field, cells: [d.field, d.before, d.after] })), empty: t("empty.noFieldChanged") })}
</section>`;

/**
 * The detail page body, exported for the XSS test. A deleted memory (no row, audit kept) shows its last value and Undelete when its last change was the delete.
 * @param {any} d @param {string} tz @param {() => void} reload @param {string} [id]
 */
export function detailView(d, tz, reload, id = d.memory?.id) {
  const m = d.memory;
  const last = d.audit[d.audit.length - 1];
  const actions = actionsFor(d);
  const sc = d.source_conversation;
  return html`<p><a href=${link("memories")}>← Memory</a></p>
    <h1 dir="auto">${m ? m.title : `${last?.before?.title ?? id} (deleted)`}</h1>
    ${m
      ? html`<p class="prompt" dir="auto">${m.content}</p>
        ${facts([
          [t("label.id"), m.id], [t("label.kind"), m.kind], [t("label.project"), projectText(m.project)], [t("label.state"), m.state], [t("label.validFrom"), m.valid_from], [t("label.quote"), m.quote], [t("label.rejectReason"), m.reject_reason], [t("label.source"), m.source ?? "unknown (before M6)"],
          [t("label.recordedBy"), m.recorded_by], [t("label.embedding"), m.has_embedding ? "yes" : "none (keyword search only)"], [t("label.created"), when(m.created_at, tz)], [t("label.updated"), when(m.updated_at, tz)], [t("label.lastReviewed"), when(m.last_reviewed_at, tz)],
        ])}`
      : html`<p class="warn">${actions.includes("undelete") ? "This memory is deleted. Undelete brings it back as it was, with the rows deleted with it." : "This memory is gone and cannot be undeleted: its last change was not a delete (it expired, or was promoted or restored)."}</p>`}
    <div class="actions row">${actions.map((a) => html`<${Act} key=${a} action=${a} id=${id ?? null} memory=${m} chain=${d.chain} onDone=${reload} />`)}</div>
    <h2>${t("memory.chain")}</h2>
    ${m ? table(chainTable(d.chain, m, tz)) : empty(t("empty.aDeletedMemoryHas"))}
    <h2>${t("memory.audit")}</h2>
    ${d.audit.length ? d.audit.map((/** @type {any} */ a) => auditView(a, tz)) : empty(t("empty.noAuditRowEvery"))}
    <h2>${t("memory.saveDecisions")}</h2>
    ${table(decisionTable(d.decisions, tz))}
    <h2>${t("memory.sourceConversation")}</h2>
    ${sc
      ? facts([[t("label.conversation"), html`<a href=${link("conversations", sc.id)}>${sc.id}</a>`], [t("label.client"), sc.client], [t("label.profile"), sc.profile ?? "agent"], [t("label.project"), sc.project], [t("label.first"), when(sc.first_at, tz)], [t("label.last"), when(sc.last_at, tz)]])
      : empty(t("empty.noSourceConversationMemories"))}
    <h2>${t("memory.injectedInto")}</h2>
    ${table(retrievalTable(d.injected, tz, "Not injected yet. A turn whose search ranks this memory above the floor gets it in its context block."))}
    <h2>${t("memory.belowTheFloor")}</h2>
    ${table(retrievalTable(d.below_floor, tz, "Never a candidate below the floor. Searches keep up to 8 candidates that scored under the cosine floor."))}`;
}

/** @param {import("../app.js").PageProps & { id: string }} p */
export const Memory = ({ id, tz }) => html`<${Load} load=${() => get(`memories/${encodeURIComponent(id)}`)} view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => detailView(d, tz, reload, id)} />`;
