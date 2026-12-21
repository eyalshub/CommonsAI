// @ts-check
// Reflection (§7.1): is extraction working? Runs with counts, failure type or partial, model, usage, duration, prompt hash; parked conversations;
// maintenance events. The run detail: turn range, every returned item's save decision, the run's own-call requests, the raw reply file when kept.
// Actions: run now and dry-run (spending: estimate, confirmation, the cap), and a flag on a run.
import { html, table, facts, empty, Load, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { ms, num, when } from "../lib/format.js";
import { requestView } from "./conversation.js";
import { Act } from "./memory.js";
import { t } from "../lib/i18n.js";

const PAGE = 50;

/** A run's outcome in words: its failure type, partial (some saves failed), or ok. @param {any} r */
export const outcomeOf = (r) => r.failure ?? (r.partial || r.failed ? "partial" : "ok");

/** @param {any[]} items @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const runTable = (items, tz) => ({
  columns: [t("col.at"), t("col.conversation"), t("col.turns"), t("col.returned"), t("col.saved"), t("col.unchanged"), t("col.failed"), t("col.outcome"), t("col.model"), t("col.usageInOut"), t("col.duration"), t("col.promptHash")],
  rows: items.map((r) => ({
    key: r.id,
    href: link("reflection", r.id),
    cls: outcomeOf(r) === "ok" ? undefined : "warn",
    cells: [
      whenCell(r.at, tz), { text: r.conversation_id, href: link("conversations", r.conversation_id) }, `${r.from_turn}–${r.to_turn}`,
      { text: num(r.memories_returned), cls: "num" }, { text: num(r.saved), cls: "num" }, { text: num(r.unchanged), cls: "num" }, { text: num(r.failed), cls: "num" },
      outcomeOf(r), r.model, `${num(r.usage_input)} / ${num(r.usage_output)}`, { text: ms(r.ms), cls: "num" }, { text: r.prompt_hash ?? "—", cls: "mono" },
    ],
  })),
  empty: t("empty.noReflectionRunMatches"),
});

/** Conversations parked after failed saves: reflection skips them until Run now. @param {any[]} parked @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const parkedTable = (parked, tz) => ({
  columns: [t("col.conversation"), t("col.project"), t("col.lastFailure"), t("col.reflectedThroughTurn"), t("col.lastRequest")],
  rows: parked.map((c) => ({ key: c.id, href: link("conversations", c.id), cells: [c.id, c.project ?? "—", c.last_failure, { text: num(c.reflected_through), cls: "num" }, whenCell(c.last_at, tz)] })),
  empty: t("empty.noParkedConversationA"),
});

/** Maintenance events (promotions, expiries, their failures). @param {any[]} events @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const maintenanceTable = (events, tz) => ({
  columns: [t("col.at"), t("col.code"), t("col.memory"), t("col.message"), t("col.details")],
  rows: events.map((e) => ({
    key: e.id,
    cls: /failed/.test(e.code ?? "") ? "warn" : undefined,
    cells: [whenCell(e.at, tz), e.code ?? "—", e.ref_id ? { text: e.ref_id, href: link("memories", e.ref_id) } : "—", e.message ?? "—", e.json ?? "—"],
  })),
  empty: t("empty.noMaintenanceYetAfter"),
});

/** The run's save decisions: one per returned item, linked to its memory. @param {any[]} decisions @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const runDecisionTable = (decisions, tz) => ({
  columns: [t("col.at"), t("col.memory"), t("col.outcome"), t("col.relationship"), t("col.judge"), t("col.judgeTime"), t("col.candidates"), t("col.bestMatch"), t("col.error")],
  rows: decisions.map((d) => ({
    key: d.id,
    cls: d.error_code ? "warn" : undefined,
    cells: [
      whenCell(d.at, tz), d.memory_id ? { text: d.memory_id, href: link("memories", d.memory_id) } : "—", d.outcome ?? "—", d.relationship ?? "—", d.judge ?? "—",
      { text: ms(d.judge_ms), cls: "num" }, { text: num(d.candidates), cls: "num" }, d.best_json ?? "—", d.error_code ?? "—",
    ],
  })),
  empty: t("empty.noSaveDecisionThe"),
});

/** The reflection URL filters as the API query. @param {Record<string, string>} state */
export const runQuery = (state) => ({ failure: state.failure, cursor: state.cursor, limit: PAGE });

/** The list page body, exported for the XSS test. @param {any} page @param {any} status @param {Record<string, string>} state @param {string} tz */
export function listView(page, status, state, tz) {
  const { cursor, ...filters } = state;
  return html`${table(runTable(page.items, tz))}
    <nav class="pager" aria-label=${t("common.pages")}>
      ${cursor ? html`<a href=${link("reflection", null, filters)}>${t("common.firstPage")}</a>` : null}
      ${page.next ? html`<a href=${link("reflection", null, { ...filters, cursor: page.next })}>${t("common.nextPage")}</a>` : null}
    </nav>
    <h2>${t("reflection.parkedConversations")}</h2>
    ${table(parkedTable(status.parked, tz))}
    <h2>${t("reflection.maintenance")}</h2>
    ${table(maintenanceTable(status.maintenance, tz))}`;
}

/** The run detail body, exported for the XSS test. @param {any} d @param {string} tz @param {() => void} reload */
export function runView(d, tz, reload) {
  const r = d.run;
  const range = { conversation_id: r.conversation_id, from_turn: String(r.from_turn), to_turn: String(r.to_turn) };
  return html`<p><a href=${link("reflection")}>← Reflection</a></p>
    <h1>${t("reflection.runTitle", { id: r.id })}</h1>
    ${facts([
      [t("label.conversation"), html`<a href=${link("conversations", r.conversation_id)}>${r.conversation_id}</a>`], [t("label.at"), when(r.at, tz)], [t("label.turns"), `${r.from_turn}–${r.to_turn} (${num(r.turns)})`],
      [t("label.returned"), num(r.memories_returned)], [t("label.savedUnchangedFailed"), `${num(r.saved)} / ${num(r.unchanged)} / ${num(r.failed)}`], [t("label.outcome"), outcomeOf(r)],
      [t("label.replyParsed"), r.parse_ok ? "yes" : "no"], [t("label.attempts"), num(r.attempts)], [t("label.model"), r.model], [t("label.usageInOut"), `${num(r.usage_input)} / ${num(r.usage_output)}`], [t("label.duration"), ms(r.ms)],
      [t("label.promptHash"), r.prompt_hash], [t("label.rawReplyFile"), r.raw_reply_path ? `${r.raw_reply_path} (kept under data_dir; open it from there)` : "not kept (kept only when the reply failed to parse)"],
    ])}
    <div class="actions row">
      <${Act} action="run" id=${r.conversation_id} onDone=${reload} />
      <${Act} action="dry_run" id=${r.conversation_id} defaults=${range} onDone=${() => {}} />
      <${Act} action="flag" id=${r.id} kind="reflection_run" onDone=${reload} />
    </div>
    <h2>${t("reflection.itemsAndTheirSave")}</h2>
    ${table(runDecisionTable(d.decisions, tz))}
    <h2>${t("reflection.ownCallRequests")}</h2>
    ${d.requests.length ? d.requests.map((/** @type {any} */ q) => requestView(q, tz)) : empty(t("empty.noOwnCallRequest"))}`;
}

/** @param {string} name @param {string} label @param {Record<string, string>} state @param {string[]} options */
const select = (name, label, state, options) => html`<label>${label}<select name=${name} value=${state[name] ?? ""}>
  <option value="">any</option>${options.map((o) => html`<option value=${o}>${o}</option>`)}
</select></label>`;

/** Applies the filter: a new hash, from the first page. @param {SubmitEvent} e */
function apply(e) {
  e.preventDefault();
  const failure = String(new FormData(/** @type {HTMLFormElement} */ (e.currentTarget)).get("failure") ?? "");
  location.hash = link("reflection", null, { failure });
}

/** @param {import("../app.js").PageProps} p */
export function Reflection({ id, state, tz }) {
  if (id !== null) return html`<${Load} load=${() => get(`reflection/runs/${encodeURIComponent(id)}`)} view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => runView(d, tz, reload)} />`;
  const load = async () => {
    const [page, status] = await Promise.all([get("reflection/runs", runQuery(state)), get("reflection/status")]);
    return { page, status };
  };
  return html`<h1>${t("reflection.reflection")}</h1>
    <form class="filters row" onSubmit=${apply} role="search">
      ${select("failure", "Outcome", state, ["none", "partial", "parse", "save", "call"])}
      <button type="submit">${t("common.apply")}</button> <a href=${link("reflection")}>${t("common.clear")}</a>
    </form>
    <div class="actions row">
      <${Act} action="run" id=${null} onDone=${() => {}} />
      <${Act} action="dry_run" id=${null} onDone=${() => {}} />
    </div>
    <${Load} load=${load} poll=${!state.cursor} view=${(/** @type {any} */ d) => listView(d.page, d.status, state, tz)} />`;
}
