// @ts-check
// Cost (§7.1): where does money go? By day, model, provider, profile, project or purpose; reported, priced and unknown; unknown rows with their
// reason; the prices each engine run priced its rows with. Unknown is never $0 (§7.2).
import { html, Load, table, facts, figure, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { dayRange, knownOf, money, num, spendText, when } from "../lib/format.js";
import { hero, legend, stackedBar } from "../lib/chart.js";
import { t } from "../lib/i18n.js";

export const GROUPS = ["day", "model", "provider", "profile", "project", "purpose"];
const RANGES = [["1d", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
const REASONS = /** @type {Record<string, string>} */ ({ no_price: "no price for the model", null_usage: "usage not reported", error: "the call failed" });
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });

/** A model's success in each family routing has graded it enough in. @param {any[]} ladder @param {string} model */
const successOf = (ladder, model) => ladder.filter((l) => l.model === model && l.success !== null).map((l) => `${l.family} ${Math.round(l.success * 100)}% (${l.graded})`).join(" · ") || "—";

/**
 * One row per group key: agent, side, overhead, the total with its unknown rows, reported and priced sums.
 * By model also its tokens, what a million of them really cost, and routing's success score.
 * @param {any[]} groups @param {string} group @param {any[]} [ladder] @returns {import("../lib/view.js").TableModel}
 */
export const costTable = (groups, group, ladder = []) => {
  const byModel = group === "model";
  return {
    columns: [group[0]?.toUpperCase() + group.slice(1), t("col.agentKnown"), t("col.sideKnown"), t("col.overheadKnown"), t("col.total"), t("col.reported"), t("col.priced"), t("col.unknownRows"),
      ...(byModel ? [t("col.tokensIn"), t("col.tokensOut"), t("col.perMtok"), t("col.success")] : [])],
    rows: groups.map((g) => ({
      key: g.key,
      cells: [
        g.key ?? "(none)", cellNum(money(g.agent)), cellNum(money(g.side)), cellNum(money(g.overhead)), cellNum(spendText(g.total, g.unknown_rows)),
        cellNum(money(g.reported)), cellNum(money(g.priced)), cellNum(num(g.unknown_rows)),
        ...(byModel ? [cellNum(num(g.input_tokens ?? 0)), cellNum(num(g.output_tokens ?? 0)), cellNum(typeof g.usd_per_mtok === "number" ? money(g.usd_per_mtok) : "—"), successOf(ladder, g.key)] : []),
      ],
    })),
    empty: t("empty.noRequestInThis"),
  };
};

/** Rows whose cost is unknown, with the reason. @param {any[]} unknown @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const unknownTable = (unknown, tz) => ({
  columns: [t("col.at"), t("col.request"), t("col.model"), t("col.whyUnknown")],
  rows: unknown.map((u) => ({ key: u.request_id, href: u.conversation_id ? link("conversations", u.conversation_id) : undefined, cells: [whenCell(u.at, tz), u.request_id, u.model ?? "—", REASONS[u.reason] ?? u.reason ?? "—"] })),
  empty: t("empty.everyRowInThis"),
});

/** $ per million tokens, or "—" when the model has no such price. @param {number | null | undefined} p */
const perM = (p) => (p === null || p === undefined ? "—" : `$${p}`);

/** The price snapshot of each engine run: one row per run and model. @param {any[]} runs @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const priceTable = (runs, tz) => ({
  columns: [t("col.run"), t("col.version"), t("col.started"), t("col.model"), t("col.inM"), t("col.outM"), t("col.cacheReadM"), t("col.cacheWriteM")],
  rows: runs.flatMap((r) =>
    Object.entries(r.prices ?? {}).map(([model, p]) => ({
      key: `${r.id}|${model}`,
      cells: [r.id, r.version, when(r.started_at, tz), model, cellNum(perM(p?.in)), cellNum(perM(p?.out)), cellNum(perM(p?.cache_read)), cellNum(perM(p?.cache_write))],
    })),
  ),
  empty: t("empty.noEngineRunWith"),
});

/** The chart's data: agent / side / overhead per key; days fill the range's gaps. @param {any} cost */
export function costSeries(cost) {
  const by = new Map((cost.groups ?? []).map((/** @type {any} */ g) => [g.key, g]));
  const labels = cost.group === "day" ? dayRange(cost.range.from, cost.range.to) : [...by.keys()];
  return { labels, series: ["agent", "side", "overhead"].map((k) => ({ name: k, values: labels.map((l) => /** @type {any} */ (by.get(l))?.[k] ?? 0) })) };
}

/** The page body for one answer (exported for the XSS test). @param {any} cost @param {string} tz @param {any[]} [ladder] routing's ladder rows */
export function view(cost, tz, ladder = []) {
  const s = cost.spend;
  const { labels, series } = costSeries(cost);
  return html`${facts([
      [t("label.total"), spendText(Math.round((s.agent + s.side + s.overhead) * 1e6) / 1e6, s.unknown_rows)],
      [t("label.agentKnown"), money(s.agent)], [t("label.sideModelsKnown"), money(s.side)], [t("label.commonsOverheadKnown"), money(s.overhead)], [t("label.rowsOfUnknownCost"), num(s.unknown_rows)],
    ])}
    <section class="chart-card">${hero(t("cost.knownBy", { group: cost.group }), money(knownOf(s)), knownOf(s), knownOf(cost.previous))}${legend(series, money)}${figure(stackedBar({ title: t("cost.knownBy", { group: cost.group }), labels, series, format: money }))}</section>
    ${table(costTable(cost.groups, cost.group, ladder))}
    <p>Saved by routing ${typeof cost.saved_usd === "number" ? money(cost.saved_usd) : "n/a"} · <a href=${link("routing", null)}>Routing →</a></p>
    <h2>${t("cost.unknownCost")}</h2>
    <p class="muted">Rows priced unknown are counted, never as $0. Up to 200 shown; a row opens its conversation.</p>
    ${table(unknownTable(cost.unknown, tz))}
    <h2>${t("cost.pricesAsOfEach")}</h2>
    <p class="muted">The snapshots of the latest 20 engine runs started by the end of this range, in dollars per million tokens. Each request is priced with the snapshot of the run that served it; a reported cost wins over it.</p>
    ${table(priceTable(cost.runs ?? [], tz))}`;
}

/** @param {import("../app.js").PageProps} p */
export function Cost({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  const group = GROUPS.includes(state.group ?? "") ? /** @type {string} */ (state.group) : "day";
  return html`<h1>${t("cost.cost")}</h1>
    <nav class="seg" aria-label=${t("common.range")}>${RANGES.map(([k, label]) => html`<a href=${link("cost", null, { range: k, group })} aria-current=${k === range ? "true" : undefined}>${label}</a>`)}</nav>
    <nav class="seg" aria-label="Group by">${GROUPS.map((g) => html`<a href=${link("cost", null, { range, group: g })} aria-current=${g === group ? "true" : undefined}>${g}</a>`)}</nav>
    <${Load} load=${() => Promise.all([get("cost", { range, tz, group, compare: "1" }), group === "model" ? get("routing", { range, tz }).catch(() => null) : null])} poll view=${(/** @type {any} */ [d, r]) => view(d, tz, r?.ladder ?? [])} />`;
}
