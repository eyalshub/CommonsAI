// @ts-check
// The icon rail (Signal): logo slot, the page groups, and at its foot search, theme, labels and Settings. Collapsed (76px) every control shows its name
// as a .tooltip on hover and keyboard focus; expanded, or as the drawer under 48rem, the name is a visible label. Text children only (ui rule 1).
import { html } from "../lib/view.js";
import { t } from "../lib/i18n.js";
import { icon } from "../lib/icons.js";

/** The name beside an icon: a tooltip when collapsed, a label when expanded. @param {string} text @param {boolean} expanded */
const name = (text, expanded) => html`<span class=${expanded ? "rail-label" : "tooltip rail-tip"} aria-hidden="true">${text}</span>`;

/** @param {import("../lib/nav.js").RailItem} i @param {boolean} expanded */
const item = (i, expanded) => html`<li key=${i.id}>
  <a class="rail-item" href=${i.href} aria-label=${i.aria} aria-current=${i.current ? "page" : undefined}>
    ${icon(i.icon)}${name(i.label, expanded)}${i.badge ? html`<span class=${`rail-badge ${i.badge.tone}`} aria-hidden="true">${i.badge.count}</span>` : null}
  </a>
</li>`;

/** @param {string} ic @param {string} label @param {() => void} onClick @param {boolean} expanded @param {Record<string, any>} [extra] */
const button = (ic, label, onClick, expanded, extra = {}) =>
  html`<button type="button" class="rail-item" aria-label=${label} onClick=${onClick} ...${extra}>${icon(ic)}${name(label, expanded)}</button>`;

/**
 * @param {{ items: import("../lib/nav.js").RailItem[], expanded: boolean, open: boolean, themeLabel: string,
 *   onPalette: () => void, onTheme: () => void, onLabels: () => void, children?: any }} p
 */
export function Rail({ items, expanded, open, themeLabel, onPalette, onTheme, onLabels, children }) {
  const wide = expanded || open; // the drawer always shows labels
  const settings = items.find((i) => i.id === "settings");
  return html`<nav id="nav" class=${`rail${expanded ? " expanded" : ""}${open ? " open" : ""}`} aria-label=${t("nav.label")}>
    <div class="rail-logo"><img src="brand/logo.svg" alt="" width="46" height="46" /><span class="sr-only">${t("rail.logo")}</span></div>
    <ul class="rail-list">${items.filter((i) => i.id !== "settings").map((i) => item(i, wide))}</ul>
    ${wide && children ? html`<div class="rail-extra">${children}</div>` : null}
    <div class="rail-foot">
      ${button("search", t("nav.searchTitle"), onPalette, wide)}
      ${button("theme", themeLabel, onTheme, wide)}
      ${button("labels", expanded ? t("rail.hideLabels") : t("rail.showLabels"), onLabels, wide, { "aria-expanded": String(expanded), "aria-controls": "nav", class: "rail-item rail-labels" })}
      <ul class="rail-list">${settings ? item(settings, wide) : null}</ul>
    </div>
  </nav>`;
}
