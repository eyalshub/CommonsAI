// @ts-check
// Shared view pieces: the htm binding, tables with keyboard rows, the data loader with polling, empty and error states.
// Recorded text goes in as text children only (§10.4).
import { Component, h } from "../vendor/preact.module.js";
import htm from "../vendor/htm.module.js";
import { when } from "./format.js";
import { t } from "./i18n.js";

/** @type {(strings: TemplateStringsArray, ...values: any[]) => any} */
export const html = htm.bind(h);

/** @typedef {string | number | null | undefined | { text: string | number, href?: string, cls?: string, title?: string, chip?: { arrow: string, tone: string, text: string } | null }} Cell */
/** @typedef {{ key: string, href?: string, cls?: string, cells: Cell[] }} Row */
/** @typedef {{ columns: string[], rows: Row[], empty?: string }} TableModel */

/** @param {Cell} c @param {string | undefined} rowHref @param {boolean} first */
function cell(c, rowHref, first) {
  const o = c !== null && typeof c === "object" ? c : { text: c ?? "—" };
  const href = o.href ?? (first ? rowHref : undefined);
  // the first cell of a row with a detail holds its link, the j/k target (data-row)
  // a trend chip (lib/signal.js trendChip) replaces the text: its words say the same and more, the arrow is aria-hidden
  const shown = o.chip ? html`<span class=${`trend ${o.chip.tone}`}><span aria-hidden="true">${o.chip.arrow}</span> ${o.chip.text}</span>` : String(o.text);
  const body = href ? html`<a href=${href} data-row=${first && rowHref ? "" : undefined}>${shown}</a>` : shown;
  return html`<td dir="auto" class=${o.cls} title=${o.title}>${body}</td>`;
}

/** A table from a model; rows with an `href` open their detail on click, Enter or j/k then Enter. @param {TableModel} m */
export function table(m) {
  if (!m.rows.length) return empty(m.empty ?? t("view.nothing"));
  return html`<div class="table-wrap" tabindex="0" role="region" aria-label=${t("view.tableScroll")}><table class="list">
    <thead><tr>${m.columns.map((c, i) => html`<th scope="col" class=${isNum(m.rows[0]?.cells[i]) ? "num" : undefined}>${c}</th>`)}</tr></thead>
    <tbody>${m.rows.map(
      (r) => html`<tr key=${r.key} class=${r.cls} onClick=${r.href ? (/** @type {MouseEvent} */ e) => openRow(e, /** @type {string} */ (r.href)) : undefined}>${r.cells.map((c, i) => cell(c, r.href, i === 0))}</tr>`,
    )}</tbody>
  </table></div>`;
}

/** A numeric column (by its first row), so its header aligns with its numbers. @param {Cell} c */
const isNum = (c) => c !== null && typeof c === "object" && !!c.cls?.split(" ").includes("num");

/** A click on a row (not on a link or a control in it) opens the row's detail. @param {MouseEvent} e @param {string} href */
function openRow(e, href) {
  const target = /** @type {Element | null} */ (e.target);
  if (target?.closest("a, button, input, select, summary")) return;
  location.hash = href;
}

/** A timestamp cell in the browser's zone, kept on one line. @param {string | null | undefined} iso @param {string} tz */
export const whenCell = (iso, tz) => ({ text: when(iso, tz), cls: "when" });

/** An empty state: says what fills it (§7.2). @param {string} text */
export const empty = (text) => html`<p class="empty">${text}</p>`;

/** @param {{ error: Error | null }} p */
export const ErrorBox = ({ error }) => (error ? html`<p class="error" role="alert">${error.message}</p>` : null);

/** A label/value list (detail facts). @param {[string, any][]} pairs */
export const facts = (pairs) => html`<dl class="facts">${pairs.map(([k, v]) => html`<div><dt>${k}</dt><dd dir="auto">${v ?? "—"}</dd></div>`)}</dl>`;

/** A chart (its plot with axes when it has one) with its text table one click behind it. @param {{ svg?: any, plot?: any, table: any }} c */
export const figure = (c) => html`<figure class="figure">${c.plot ?? c.svg}<details><summary>${t("view.table")}</summary>${c.table}</details></figure>`;

export const POLL_MS = 10_000; // §7.2 polling: at most every 10 s, only while the page is visible

/**
 * @typedef {{ load: () => Promise<any>, view: (data: any, reload: () => void) => any, poll?: boolean, empty?: string }} LoadProps
 * @extends {Component<LoadProps, { data: any, error: Error | null, loading: boolean }>}
 */
export class Load extends Component {
  /** @param {LoadProps} props */
  constructor(props) {
    super(props);
    this.state = { data: undefined, error: null, loading: true };
    this.busy = false;
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.timer = undefined;
    this.reload = () => void this.run();
    this.onVisible = () => {
      if (document.visibilityState === "visible") this.reload();
    };
  }

  async run() {
    if (this.busy) return; // a slow answer is never asked twice at once
    this.busy = true;
    try {
      this.setState({ data: await this.props.load(), error: null, loading: false });
    } catch (e) {
      this.setState({ error: /** @type {Error} */ (e), loading: false });
      if (/** @type {{ status?: number }} */ (e).status === 401) this.stopPolling(); // an ended session stays ended: polling only repeats the banner
    } finally {
      this.busy = false;
    }
  }

  componentDidMount() {
    this.reload();
    if (!this.props.poll) return;
    this.timer = setInterval(() => document.visibilityState === "visible" && this.reload(), POLL_MS);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  stopPolling() {
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  componentWillUnmount() {
    this.stopPolling();
  }

  render() {
    const { data, error, loading } = this.state;
    if (loading && data === undefined) return html`<p class="loading" role="status">${t("view.loading")}</p>`;
    // a failed refresh keeps the last answer on screen, with the error above it
    return html`<${ErrorBox} error=${error} />${data === undefined ? null : this.props.view(data, this.reload)}`;
  }
}
