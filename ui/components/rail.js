// @ts-check
// The icon rail (Signal): logo slot, the page groups, and at its foot search, theme, labels and Settings. No chat history, New chat or alert here (they live on the Chat page). Collapsed (76px) every control shows its name
// as a .tooltip on hover and keyboard focus; expanded, or as the drawer under 48rem, the name is a visible label. Text children only (ui rule 1).
import { html } from "../lib/view.js";
import { t } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";

/** The name beside an icon: the full name (with a badge's meaning, "Quality, 3 errors") as a tooltip when collapsed, the short label when expanded (the full name is always the aria-label). @param {string} full @param {string} short @param {boolean} expanded */
const name = (full, short, expanded) => html`<span class=${expanded ? "rail-label" : "tooltip rail-tip"} aria-hidden="true">${expanded ? short : full}</span>`;

/** @param {import("../lib/nav.js").RailItem} i @param {boolean} expanded */
const item = (i, expanded) => html`<li key=${i.id}>
  <a class="rail-item" href=${i.href} aria-label=${i.aria} aria-current=${i.current ? "page" : undefined}>
    ${icon(i.icon)}${name(i.aria, i.short, expanded)}${i.badge ? html`<span class=${`rail-badge ${i.badge.tone}`} aria-hidden="true">${i.badge.count}</span>` : null}
  </a>
</li>`;

/** @param {string} ic @param {string} label @param {string} short @param {() => void} onClick @param {boolean} expanded @param {Record<string, any>} [extra] */
const button = (ic, label, short, onClick, expanded, extra = {}) =>
  html`<button type="button" class="rail-item" aria-label=${label} onClick=${onClick} ...${extra}>${icon(ic)}${name(label, short, expanded)}</button>`;

/** A button that opens a small menu of choices on hover or focus; the current one is checked. @param {string} ic @param {string} label @param {string} short @param {{ value: string, label: string }[]} options @param {string} current @param {(v: string) => void} onPick @param {boolean} expanded */
const picker = (ic, label, short, options, current, onPick, expanded) => html`<div class="rail-pick">
  <button type="button" class="rail-item" aria-label=${label} aria-haspopup="menu">${icon(ic)}${name(label, short, expanded)}</button>
  <ul class="rail-menu" role="menu" aria-label=${short}>${options.map((o) => html`<li key=${o.value} role="none"><button type="button" role="menuitemradio" aria-checked=${String(o.value === current)} class="rail-choice" onClick=${(/** @type {Event} */ e) => { onPick(o.value); /** @type {HTMLElement} */ (e.currentTarget).blur(); }}>${o.label}</button></li>`)}</ul>
</div>`;

/**
 * @param {{ items: import("../lib/nav.js").RailItem[], expanded: boolean, open: boolean, themeLabel: string, themes?: { value: string, label: string }[], theme?: string, langLabel?: string, langs?: { value: string, label: string }[], lang?: string, onLang?: (l: string) => void,
 *   onPalette: () => void, onTheme: (t: string) => void, onLabels: () => void }} p
 */
export function Rail({ items, expanded, open, themeLabel, themes = [], theme = "system", langLabel, langs, lang, onPalette, onTheme, onLang, onLabels }) {
  const wide = expanded || open; // the drawer always shows labels
  const settings = items.find((i) => i.id === "settings");
  return html`<nav id="nav" class=${`rail${expanded ? " expanded" : ""}${open ? " open" : ""}`} aria-label=${t("nav.label")}>
    <div class="rail-logo"><img src="brand/logo.svg" alt="" width="46" height="46" /><span class="sr-only">${t("rail.logo")}</span></div>
    <ul class="rail-list">${items.filter((i) => i.id !== "settings").map((i) => item(i, wide))}</ul>
    <div class="rail-foot">
      ${button("search", t("nav.searchTitle"), t("rail.search"), onPalette, wide)}
      ${picker("theme", themeLabel, t("rail.theme"), themes, theme, onTheme, wide)}
      ${onLang && langs ? picker("language", langLabel ?? t("rail.language"), t("rail.language"), langs, lang ?? "en", onLang, wide) : null}
      ${button("labels", expanded ? t("rail.hideLabels") : t("rail.showLabels"), expanded ? t("rail.hideLabels") : t("rail.showLabels"), onLabels, wide, { "aria-expanded": String(expanded), "aria-controls": "nav", class: "rail-item rail-labels" })}
      <ul class="rail-list">${settings ? item(settings, wide) : null}</ul>
    </div>
  </nav>`;
}
