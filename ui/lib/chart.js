// @ts-check
// Inline SVG charts (§7.3): line, bar, stacked bar, sparkline, horizontal bar. Each returns { svg?, plot?, table }: the picture, the picture with its HTML axes and hover cards, and the same numbers as a text table.
// Colours come from classes (style.css): the CSP allows no inline style.
import { html } from "./view.js";
import { num } from "./format.js";
import { t } from "./i18n.js";

/** @typedef {{ name: string, values: (number | null)[] }} Series */
/** @typedef {{ title: string, labels: string[], series: Series[], format?: (n: number | null) => string, ref?: { value: number | null, label: string } }} ChartData */

const W = 600, H = 160, PAD = 6;

/** A linear map from `domain` to `range`; a flat domain maps to the range's start. @param {[number, number]} domain @param {[number, number]} range */
export function scale([d0, d1], [r0, r1]) {
  const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0);
  return (/** @type {number} */ v) => r0 + (v - d0) * k;
}

const round = (/** @type {number} */ n) => Math.round(n * 100) / 100;
/** A drawable value: non-finite values (null, NaN, ±Infinity) draw nothing. @param {number | null | undefined} v */
const val = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The text table behind a chart: one row per label, one column per series. @param {ChartData} d */
function tableOf(d) {
  const f = d.format ?? num;
  return html`<table class="chart-table">
    <caption>${d.title}</caption>
    <thead><tr><th scope="col"></th>${d.series.map((s) => html`<th scope="col">${s.name}</th>`)}</tr></thead>
    <tbody>${d.labels.map((label, i) => html`<tr><th scope="row" dir="auto">${label}</th>${d.series.map((s) => html`<td>${f(s.values[i] ?? null)}</td>`)}</tr>`)}</tbody>
  </table>`;
}

/** @param {ChartData} d @param {any} body @param {number} [w] @param {number} [h] */
const frame = (d, body, w = W, h = H) => html`<svg class="chart" viewBox=${`0 0 ${w} ${h}`} role="img" aria-label=${d.title} preserveAspectRatio="none">${body}</svg>`;

/** Path data for one series, broken at every missing value; a lone point is a zero-length segment (a dot under the round cap). @param {(number | null)[]} values @param {(i: number) => number} x @param {(v: number) => number} y */
function pathOf(values, x, y) {
  let d = "";
  values.forEach((raw, i) => {
    const v = val(raw);
    if (v === null) return;
    const open = i > 0 && val(values[i - 1]) !== null;
    d += `${open ? "L" : "M"}${round(x(i))} ${round(y(v))} `;
    if (!open && val(values[i + 1]) === null) d += "h0 ";
  });
  return d.trim();
}

/** @param {ChartData} d @param {number} w @param {number} h */
function lines(d, w, h) {
  const vs = /** @type {number[]} */ (d.series.flatMap((s) => s.values.map(val)).filter((v) => v !== null));
  const x = scale([0, Math.max(1, d.labels.length - 1)], [PAD, w - PAD]);
  const toY = scale([Math.min(0, ...vs), Math.max(0, ...vs)], [h - PAD, PAD]);
  const y = (/** @type {number} */ v) => Math.min(h - PAD, Math.max(PAD, toY(v))); // never outside the frame
  return d.series.map((s, i) => html`<path class=${`line s${i}`} d=${pathOf(s.values, x, y)} />`);
}

/** @param {ChartData} d */
export function line(d) {
  return { svg: frame(d, lines(d, W, H)), table: tableOf(d) };
}

/** A small line of the first series, for a tile. @param {ChartData} d */
export function sparkline(d) {
  const one = { ...d, series: d.series.slice(0, 1) };
  return { svg: frame(one, lines(one, 120, 28), 120, 28), table: tableOf(one) };
}

/** A round axis top: four equal steps of 1, 2, 2.5 or 5 × 10ⁿ that reach `v`; whole steps for counts. @param {number} v @param {boolean} [whole] */
export function niceMax(v, whole = false) {
  if (!(v > 0) || !Number.isFinite(v)) return whole ? 4 : 1;
  const raw = v / 4, p = 10 ** Math.floor(Math.log10(raw));
  const step = /** @type {number} */ ([1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= raw * (1 - 1e-9)));
  return (whole ? Math.max(1, Math.ceil(step)) : step) * 4;
}

/** A day label as day.month; any other label as it is. @param {string} l */
const short = (l) => l.replace(/^\d{4}-(\d\d)-(\d\d)$/, (_, m, d) => `${d}.${m}`);

/** Bars, one per label; with several series, stacked in series order (a surface-coloured hairline between segments, style.css), on four gridlines and an optional reference line. @param {ChartData} d */
function bars(d) {
  // bars show values ≥ 0 (a negative draws nothing); the table behind keeps the real value
  const part = (/** @type {Series} */ s, /** @type {number} */ i) => Math.max(0, val(s.values[i]) ?? 0);
  const totals = d.labels.map((_, i) => d.series.reduce((sum, s) => sum + part(s, i), 0));
  const ref = val(d.ref?.value);
  const whole = d.series.every((s) => s.values.every((v) => val(v) === null || Number.isInteger(v)));
  const top = niceMax(Math.max(0, ...totals, ref ?? 0), whole);
  const y = scale([0, top], [H, 0]);
  const band = W / Math.max(1, d.labels.length); // no side padding: the bands line up with the HTML columns over them
  const grid = [1, 2, 3, 4].map((k) => html`<line class="grid" x1="0" x2=${W} y1=${round(y((top * k) / 4))} y2=${round(y((top * k) / 4))} />`);
  // a bar is a vertical line: its thickness is CSS pixels (non-scaling stroke, capped at 24px by the column count), not a share of the stretched viewBox
  const rects = d.labels.flatMap((_, i) => {
    let base = H;
    const x = round((i + 0.5) * band);
    return d.series.map((s, k) => {
      const height = round(H - y(part(s, i)));
      const y1 = base;
      base -= height;
      // a 1px trim at each end inside the stack leaves a 2px surface gap between segments (the plot is 160px tall: one unit is one pixel)
      const lo = k > 0 && height > 2 ? 1 : 0, hi = height > 2 ? 1 : 0;
      return html`<line class=${`bar s${k}`} x1=${x} x2=${x} y1=${round(y1 - lo)} y2=${round(base + (base > 0 ? hi : 0))} data-h=${height} />`;
    });
  });
  const refLine = ref === null ? [] : [html`<line class="ref" x1="0" x2=${W} y1=${round(y(ref))} y2=${round(y(ref))} />`];
  return { marks: [...grid, html`<line class="base" x1="0" x2=${W} y1=${H} y2=${H} />`, ...rects, ...refLine], top, totals };
}

/** The bars with their axes as HTML (an SVG stretched to its box would stretch text) and one hover card per column. @param {ChartData} d */
function barPlot(d) {
  const f = d.format ?? num;
  const { marks, top, totals } = bars(d);
  const svg = frame(d, marks);
  const n = d.labels.length;
  const every = Math.ceil(n / 8);
  const ref = d.ref && val(d.ref.value) !== null ? `${d.ref.label} ${f(d.ref.value)}` : null;
  const plot = html`<div class=${`plot w${n <= 4 ? 4 : n <= 8 ? 8 : n <= 16 ? 16 : n <= 32 ? 32 : 64}`}>
    <div class="y-axis" aria-hidden="true">${[4, 3, 2, 1, 0].map((k) => html`<span>${f((top * k) / 4)}</span>`)}</div>
    <div class="area">${svg}<div class="cols" aria-hidden="true">${d.labels.map((label, i) => html`<div class=${`col${i >= n / 2 ? " end" : ""}`}><div class="tip">
      <strong>${d.series.length > 1 ? f(totals[i] ?? 0) : f(d.series[0]?.values[i] ?? null)}</strong><span class="when" dir="auto">${label}</span>
      ${d.series.length > 1 ? d.series.map((s, k) => html`<span class="row"><i class=${`stroke s${k}`}></i><span dir="auto">${s.name}</span><span class="v">${f(s.values[i] ?? null)}</span></span>`) : null}
      ${ref ? html`<span class="row"><i class="stroke ref"></i><span dir="auto">${ref}</span></span>` : null}
    </div></div>`)}</div></div>
    <div class="x-axis" aria-hidden="true">${d.labels.map((l, i) => html`<span dir="auto">${i % every ? "" : short(l)}</span>`)}</div>
  </div>`;
  return { svg, plot, table: tableOf(d) };
}

/** @param {ChartData} d */
export function bar(d) {
  return barPlot({ ...d, series: d.series.slice(0, 1) });
}

/** @param {ChartData} d */
export function stackedBar(d) {
  return barPlot(d);
}

/** Horizontal bars of the first series, the name and value beside each, the largest marked: for ranking long names. @param {ChartData} d */
export function hbar(d) {
  const f = d.format ?? num;
  const one = { ...d, series: d.series.slice(0, 1) };
  const vs = (one.series[0]?.values ?? []).map((v) => Math.max(0, val(v) ?? 0));
  const max = Math.max(0, ...vs);
  const lead = max > 0 ? vs.indexOf(max) : -1;
  const plot = html`<ul class="hbars" aria-label=${d.title}>${d.labels.map((label, i) => html`<li>
    <span class="name" dir="auto" title=${label}>${label}</span>
    <svg class="hbar" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden="true"><rect class="track" width="100" height="1" /><rect class=${`fill${i === lead ? " lead" : ""}`} width=${max ? round((100 * (vs[i] ?? 0)) / max) : 0} height="1" /></svg>
    <span class="v">${f(one.series[0]?.values[i] ?? null)}</span>
  </li>`)}</ul>`;
  return { plot, table: tableOf(one) };
}

/** The series keys, each with its sum when `format` is given, and the reference line's name and value. @param {Series[]} series @param {(n: number | null) => string} [format] @param {ChartData["ref"]} [ref] */
export const legend = (series, format, ref) => html`<ul class="legend">${series.map((s, i) => html`<li><span class=${`key s${i}`}></span>${s.name}${format ? html` <b>${format(s.values.reduce((/** @type {number} */ a, v) => a + (val(v) ?? 0), 0))}</b>` : null}</li>`)}${ref && val(ref.value) !== null ? html`<li><span class="key ref"></span>${ref.label} <b>${(format ?? num)(ref.value)}</b></li>` : null}</ul>`;

/** The number a chart leads with, and its change against the period before (spend: down is good). @param {string} label @param {string} text @param {number | null} now @param {number | null | undefined} before */
export function hero(label, text, now, before) {
  const ch = now !== null && typeof before === "number" && before > 0 ? (now - before) / before : null;
  const p = ch === null ? 0 : Math.round(ch * 100);
  return html`<div class="hero"><span class="muted">${label}</span><span class="big">${text}</span>${ch === null ? null : html`<span class=${`delta ${p > 0 ? "up" : p < 0 ? "down" : "flat"}`}><bdi dir="ltr">${p > 0 ? "+" : p < 0 ? "−" : ""}${Math.abs(p)}%</bdi> ${t("chart.vsPrevious")}</span>`}</div>`;
}
