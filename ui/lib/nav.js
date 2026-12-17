// @ts-check
// The icon rail's model (Signal): 7 groups that reach the 14 pages; a group with several pages shows them as tabs. Adding a page means an entry in a group here (and in PAGES in app.js).
import { link } from "./url.js";
import { t } from "./i18n.js";

/** Rail order, Settings last (it sits at the rail's foot). `icon` names an icon in ui/lib/icons.js. @type {{ id: string, label: string, icon: string, pages: string[] }[]} */
export const GROUPS = [
  { id: "ask", label: "group.ask", icon: "ask", pages: ["chat"] },
  { id: "overview", label: "group.overview", icon: "overview", pages: ["overview", "inbox"] },
  { id: "memory", label: "group.memory", icon: "memory", pages: ["memories", "reflection"] },
  { id: "traffic", label: "group.traffic", icon: "traffic", pages: ["conversations", "routing", "models", "tools"] },
  { id: "cost", label: "group.cost", icon: "cost", pages: ["cost"] },
  { id: "quality", label: "group.quality", icon: "quality", pages: ["errors", "annotations", "compare"] },
  { id: "settings", label: "group.settings", icon: "settings", pages: ["settings"] },
];

/** Page key → string-table key. @type {Record<string, string>} */
export const PAGE_TITLES = Object.fromEntries(["chat", "overview", "inbox", "conversations", "memories", "reflection", "cost", "routing", "models", "errors", "tools", "compare", "annotations", "settings"].map((k) => [k, `page.${k}`]));

/** @typedef {{ count: number, tone: "accent" | "bad" | "warn", kind: "errors" | "review" | "alerts" }} Badge a number on a rail icon; `kind` names its meaning */

/** Badge kind → its words, e.g. "{n} errors". */
const BADGE_TEXT = { errors: "badge.errors", review: "badge.review", alerts: "badge.alerts" };
/** @typedef {{ id: string, label: string, icon: string, href: string, current: boolean, badge: Badge | null, aria: string }} RailItem */

/**
 * The rail: one item per group, linking to the group's first page; the group of the current page is current.
 * A badge with a count above zero is shown and said in the item's name ("Quality, 3 errors"); none otherwise.
 * @param {string} current the page key of the route
 * @param {Record<string, Badge>} [badges] by group id (Stage 3 fills them)
 * @returns {RailItem[]}
 */
export function railModel(current, badges = {}) {
  return GROUPS.map((g) => {
    const label = t(g.label);
    const b = badges[g.id];
    const badge = b && b.count > 0 ? b : null;
    return {
      id: g.id, label, icon: g.icon, href: link(/** @type {string} */ (g.pages[0])), current: g.pages.includes(current), badge,
      aria: badge ? t("rail.withBadge", { label, badge: t(BADGE_TEXT[badge.kind], { n: String(badge.count) }) }) : label,
    };
  });
}

/**
 * The tabs above a page: its group's pages, when the group has more than one; none otherwise.
 * @param {string} current
 * @returns {{ label: string, items: { key: string, label: string, href: string, current: boolean }[] }}
 */
export function groupTabs(current) {
  const g = GROUPS.find((x) => x.pages.includes(current));
  if (!g || g.pages.length < 2) return { label: "", items: [] };
  return { label: t(g.label), items: g.pages.map((key) => ({ key, label: t(PAGE_TITLES[key] ?? key), href: link(key), current: key === current })) };
}
