// @ts-check
// The page header (Signal), on every page but Chat: the date line, then "Ask Commons or jump to…", which opens the Ctrl/Cmd+K palette.
// The page keeps its own h1 below (one h1 per page). Text children only (ui rule 1).
import { html } from "../lib/view.js";
import { t } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";
import { dateLine } from "../lib/signal.js";

/** @param {{ tz: string, now: Date, onPalette: () => void }} p */
export function Header({ tz, now, onPalette }) {
  return html`<header class="page-head">
    <p class="date-line">${dateLine(now, tz)}</p>
    <button type="button" class="btn ask-btn" onClick=${onPalette}>${icon("search")}<span>${t("header.ask")}</span><kbd>${t("header.askKeys")}</kbd></button>
  </header>`;
}
