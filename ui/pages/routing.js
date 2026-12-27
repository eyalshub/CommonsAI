// @ts-check
// Routing (routing ladder §6.6): everything routing measures on one page. The M11 savings, cap, deciders and tier/regret tables (moved off Cost),
// then the ladder table, the classifier table, Jev (Jev router §9), grader agreement and the last 50 ladder decisions.
import { html, Load, table, facts, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, num } from "../lib/format.js";
import { t } from "../lib/i18n.js";

const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });
const pct = (/** @type {number | null | undefined} */ p) => (p === null || p === undefined ? "n/a" : `${Math.round(p * 100)}%`);

/** Regret per first tier as "fast 8% (3/37)"; n/a below 5 conversations. @param {Record<string, any>} by */
export const regretText = (by) =>
  Object.entries(by ?? {}).map(([k, r]) => `${k} ${pct(r.pct)} (${r.regretted}/${r.conversations})`).join(" · ") || "no routed chats";

/** M11 §6.5 / Amendment A §10.3: saved by routing against the baseline, regret, deciders and tiers, the routing cap. @param {any} r */
export function routingView(r) {
  const saved = r.saved_usd === null ? `n/a (${r.reason ?? "unknown"})` : `${money(r.saved_usd)} (${pct(r.saved_pct)})`;
  return html`<h2>${t("routing.savingsAndCapCommons")}</h2>
    ${r.cap.over ? html`<p class="warn">Over routing.daily_cap_usd (${money(r.cap.spent_today_usd)} of ${money(r.cap.cap_usd)} today): new chats bind fast, no upgrades.</p>` : ""}
    ${facts([
      [t("label.savedByRouting"), saved], [t("label.baseline"), r.baseline ? `${r.baseline}: ${r.baseline_usd === null ? "n/a" : money(r.baseline_usd)}` : "n/a"],
      [t("label.actual"), money(r.actual_usd)], [t("label.classifierOverhead"), money(r.overhead_usd)], [t("label.regret"), regretText(r.regret.by_tier)], [t("label.classifierFailures"), num(r.classifier_failures)],
    ])}
    ${table({
      columns: [t("col.tier"), t("col.chats"), t("col.actual")],
      rows: Object.entries(r.tiers).map(([t, v]) => ({ key: t, cells: [t, cellNum(num(/** @type {any} */ (v).conversations)), cellNum(money(/** @type {any} */ (v).actual_usd))] })),
      empty: t("empty.noRoutedChatIn"),
    })}
    ${table({
      columns: [t("col.firstModel"), t("col.tier"), t("col.chats"), t("col.explored"), t("col.actual"), t("col.regret")],
      rows: (r.models ?? []).map((/** @type {any} */ m) => {
        const g = r.regret.by_model?.[m.model];
        return { key: m.model, cells: [m.model, m.tier, cellNum(num(m.conversations)), cellNum(num(m.explored)), cellNum(money(m.actual_usd)), g ? `${pct(g.pct)} (${g.regretted}/${g.conversations})` : "n/a"] };
      }),
      empty: t("empty.noRoutedChatIn"),
    })}
    <p class="muted">Decided by: ${Object.entries(r.deciders).map(([k, n]) => `${k} ${n}`).join(" · ")}. Regret = share of chats later upgraded or showing a regenerate / correction; high saving with low regret is the goal. Once ladder chats exist, these tables count only the chats without a ladder decision.</p>`;
}

/** Reflection's success; both values when the judge disagrees by more than 0.2. @param {any} l */
const successText = (l) =>
  l.success !== null && l.judgeSuccess !== null && Math.abs(l.success - l.judgeSuccess) > 0.2 ? `${pct(l.success)} (judge ${pct(l.judgeSuccess)})` : pct(l.success);

/** One row per family × rung × model of the first ladder decision. @param {any[]} rows @returns {import("../lib/view.js").TableModel} */
export const ladderTable = (rows) => ({
  columns: [t("col.family"), t("col.rung"), t("col.model"), t("col.chats"), t("col.graded"), t("col.success"), t("col.escalated"), t("col.costChat"), t("col.tokensChat"), t("col.score")],
  rows: rows.map((l) => ({
    key: `${l.family}|${l.rung}|${l.model}`,
    cells: [l.family, cellNum(num(l.rung)), l.model, cellNum(num(l.conversations)), cellNum(num(l.graded)), cellNum(successText(l)), cellNum(pct(l.escalatedPct)),
      cellNum(l.costPerConv === null ? "n/a" : money(l.costPerConv)), cellNum(l.tokensPerConv === null ? "n/a" : num(Math.round(l.tokensPerConv))), cellNum(l.score === null ? "n/a" : l.score.toFixed(2))],
  })),
  empty: t("empty.noLadderChatIn"),
});

/** One row per classifier model × prompt version. @param {any[]} rows @returns {import("../lib/view.js").TableModel} */
export const classifierTable = (rows) => ({
  columns: [t("col.classifier"), t("col.prompt"), t("col.decisions"), t("col.labelOkReflection"), t("col.labelOkJudge"), t("col.steppedByConfidence")],
  rows: rows.map((c) => ({
    key: `${c.classifierModel}|${c.classifierPrompt}`,
    cells: [c.classifierModel, c.classifierPrompt ?? "—", cellNum(num(c.decisions)), cellNum(pct(c.labelOkReflection)), cellNum(pct(c.labelOkJudge)), cellNum(pct(c.steppedByConfidencePct))],
  })),
  empty: t("empty.noClassifierDecisionIn"),
});

/** Jev router §9: what Jev judged in the range (facts, family × rung, what each judgment led to); nothing when the range has no judgment. @param {any} r */
export function jevView(r) {
  const j = r.jev;
  if (!j) return "";
  const counts = (/** @type {Record<string, number>} */ by) => Object.entries(by).map(([k, n]) => ({ key: k, cells: [k, cellNum(num(n))] }));
  return html`<h2>${t("routing.jev")}</h2>
    ${facts([
      [t("label.calls"), num(j.calls)], [t("label.failures"), num(j.failures)], ["Latency p50 / p90", `${num(j.p50_ms)} / ${num(j.p90_ms)} ms`], [t("label.cost"), money(j.cost_usd)],
      [t("label.openers"), num(j.openers)], [t("label.provisionalRebinds"), num(j.provisional_rebinds)], [t("label.upgrades"), num(j.upgrades)], [t("label.shadowDowns"), num(j.shadow_down)],
      ["New-task turns (≥ 0.8)", num(j.new_task_high)], [t("label.promptVersions"), j.prompt_versions.join(", ")],
    ])}
    ${table({ columns: [t("col.family"), t("col.rung"), t("col.judgments")], rows: j.by_family_rung.map((/** @type {any} */ c) => ({ key: `${c.family}|${c.rung}`, cells: [c.family, cellNum(num(c.rung)), cellNum(num(c.n))] })), empty: t("empty.noAnsweredJudgmentIn") })}
    ${table({ columns: [t("col.acted"), t("col.judgments")], rows: counts(j.by_acted), empty: t("empty.noAnsweredJudgmentIn") })}
    <p class="muted">Counts cover answered calls; calls, failures, latency and cost cover every call. A shadow down is a lower rung Jev suggested and the router did not take.</p>`;
}

/**
 * Prompt versions §4.4: the live Jev A/B, one column per prompt version (arm), one row per measure; nothing with fewer than two arms.
 * The version files are docs/routing-prompts/jev-<version>.md. @param {any} r
 */
export function promptAbView(r) {
  const ab = r.prompt_ab;
  if (!ab) return "";
  const arms = /** @type {any[]} */ (ab.arms);
  const counts = (/** @type {Record<string, number>} */ by) => Object.entries(by).sort().map(([k, n]) => `${k} ${n}`).join(", ") || "—";
  const small = (/** @type {number | null} */ v) => (v === null ? "n too small" : pct(v));
  /** @type {[string, (a: any) => any][]} */
  const measures = [
    ["Hash", (a) => a.hash], [t("col.chats"), (a) => cellNum(num(a.conversations))], [t("col.family"), (a) => counts(a.byFamily)], [t("col.rung"), (a) => counts(a.byRung)],
    [t("col.labelOkJudge"), (a) => cellNum(small(a.labelOkJudge))], [t("col.labelOkReflection"), (a) => cellNum(small(a.labelOkReflection))],
    [t("col.success"), (a) => cellNum(small(a.success))], [t("col.costChat"), (a) => cellNum(a.costPerConv === null ? "n/a" : money(a.costPerConv))],
    [t("col.escalated"), (a) => cellNum(pct(a.escalatedPct))], ["Models", (a) => counts(a.byModel)],
  ];
  return html`<h2>${t("routing.promptAb")}</h2>
    <p class="muted">Each new chat draws one Jev prompt version and keeps it. Versions and what changed: docs/routing-prompts/. "n too small" under 5 graded chats.</p>
    ${table({ columns: [t("col.measure"), ...arms.map((a) => a.version)], rows: measures.map(([name, of]) => ({ key: name, cells: [name, ...arms.map(of)] })), empty: t("empty.noRoutedChatIn") })}`;
}

/** The latest ladder decisions, each opening its conversation. @param {any[]} rows @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const recentTable = (rows, tz) => ({
  columns: [t("col.at"), t("col.family"), t("col.score"), t("col.rung"), t("col.pool"), t("col.model"), t("col.pick"), t("col.decidedBy"), t("col.outcome")],
  rows: rows.map((d, i) => ({
    key: `${d.conversationId}|${d.at}|${i}`, href: link("conversations", d.conversationId),
    cells: [whenCell(d.at, tz), d.family, cellNum(d.score === null ? "—" : num(d.score)), cellNum(num(d.rung)), cellNum(num(d.poolSize)), d.model, d.pick ?? "—", d.decidedBy, d.latestTask ?? "—"],
  })),
  empty: t("empty.noLadderDecisionYet"),
});

/** The page body for one answer (exported for the XSS test). @param {any} d @param {string} tz */
export function view(d, tz) {
  const a = d.agreement;
  return html`${routingView({ ...d.savings, cap: d.cap })}
    <h2>${t("routing.ladder")}</h2>
    <p class="muted">Success: done 1, partial 0.5, failed 0, unclear left out; an escalated chat is 0 for the model it started on. Score = success − λ × cost per chat. n/a under 5 graded chats.</p>
    ${table(ladderTable(d.ladder ?? []))}
    <h2>${t("routing.classifier")}</h2>
    ${table(classifierTable(d.classifier ?? []))}
    ${jevView(d)}
    ${promptAbView(d)}
    <h2>${t("routing.graderAgreement")}</h2>
    ${a ? facts([[t("label.chatsGradedByBoth"), num(a.conversations)], [t("label.agreeOnTask"), pct(a.agreeTask)], [t("label.agreeOnLabel"), pct(a.agreeLabel)]]) : html`<p class="muted">No ladder chat yet.</p>`}
    <h2>${t("routing.recentDecisions")}</h2>
    ${table(recentTable(d.recent ?? [], tz))}`;
}

/** @param {import("../app.js").PageProps} p */
export function Routing({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  return html`<h1>${t("routing.routing")}</h1>
    <nav class="seg" aria-label=${t("common.range")}>${RANGES.map(([k, label]) => html`<a href=${link("routing", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <${Load} load=${() => get("routing", { range, tz })} poll view=${(/** @type {any} */ d) => view(d, tz)} />`;
}
