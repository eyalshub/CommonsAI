// @ts-check
// The icon rail's model (Signal): 8 groups that reach the 16 pages; a group with several pages shows them as tabs. Adding a page means an entry in a group here (and in PAGES in app.js).
import { link } from "./url.js";
import { t } from "./i18n.js";

/** Rail order, Settings last (it sits at the rail's foot). `label` is the full name (aria-label, tooltip), `short` the visible label when the rail is expanded; `icon` names an icon in ui/lib/icons.js. @type {{ id: string, label: string, short: string, icon: string, pages: string[] }[]} */
export const GROUPS = [
  { id: "ask", label: "group.ask", short: "group.ask", icon: "ask", pages: ["chat"] },
  { id: "spaces", label: "group.spaces", short: "group.spaces", icon: "spaces", pages: ["spaces"] },
  { id: "overview", label: "group.overview", short: "group.overview", icon: "overview", pages: ["overview", "inbox"] },
  { id: "memory", label: "group.memory", short: "group.memory", icon: "memory", pages: ["memories", "reflection"] },
  { id: "traffic", label: "group.traffic", short: "group.short.traffic", icon: "traffic", pages: ["conversations", "routing", "models", "tools", "integrations"] },
  { id: "cost", label: "group.cost", short: "group.cost", icon: "cost", pages: ["cost"] },
  { id: "quality", label: "group.quality", short: "group.quality", icon: "quality", pages: ["errors", "annotations", "compare"] },
  { id: "settings", label: "group.settings", short: "group.settings", icon: "settings", pages: ["settings"] },
];

/** Page key → its icon in ui/lib/icons.js: one distinct shape per page (a test checks they differ). @type {Record<string, string>} */
export const PAGE_ICONS = {
  chat: "ask", spaces: "spaces", overview: "overview", inbox: "inbox", conversations: "conversations", memories: "memories", reflection: "reflection", cost: "cost",
  routing: "routing", models: "models", errors: "errors", tools: "tools", integrations: "integrations", compare: "compare", annotations: "annotations", settings: "settings",
};

/** Page key → string-table key. @type {Record<string, string>} */
export const PAGE_TITLES = Object.fromEntries(["chat", "spaces", "overview", "inbox", "conversations", "memories", "reflection", "cost", "routing", "models", "errors", "tools", "integrations", "compare", "annotations", "settings"].map((k) => [k, `page.${k}`]));

/** @typedef {{ count: number, tone: "accent" | "bad" | "warn", kind: "errors" | "review" | "alerts" }} Badge a number on a rail icon; `kind` names its meaning */

/** Badge kind → its words, e.g. "{n} errors". */
const BADGE_TEXT = { errors: "badge.errors", review: "badge.review", alerts: "badge.alerts" };
/** @typedef {{ id: string, label: string, short: string, icon: string, href: string, current: boolean, badge: Badge | null, aria: string }} RailItem */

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
      id: g.id, label, short: t(g.short), icon: g.icon, href: link(/** @type {string} */ (g.pages[0])), current: g.pages.includes(current), badge,
      aria: badge ? t("rail.withBadge", { label, badge: t(BADGE_TEXT[badge.kind], { n: String(badge.count) }) }) : label,
    };
  });
}

/**
 * The rail's badges from `GET badges` and the open sensor alerts: Inbox items to review (accent, on Overview, whose group holds the Inbox), the last 7 days'
 * shown events (bad, on Quality), memory pipeline alerts (warn, on Memory). A zero is no badge; a failed fetch (`counts` null) gives no count badge, never an error.
 * There is no "better than last week" dot: no route serves a previous week yet.
 * @param {{ inbox: number, errors_7d: number } | null} counts @param {number} alerts
 * @returns {Record<string, Badge>}
 */
export function badgeMap(counts, alerts) {
  /** @type {Record<string, Badge>} */
  const out = {};
  if (counts && counts.inbox > 0) out.overview = { count: counts.inbox, tone: "accent", kind: "review" };
  if (counts && counts.errors_7d > 0) out.quality = { count: counts.errors_7d, tone: "bad", kind: "errors" };
  if (alerts > 0) out.memory = { count: alerts, tone: "warn", kind: "alerts" };
  return out;
}

/**
 * The tabs above a page: its group's pages, when the group has more than one; none otherwise.
 * @param {string} current
 * @returns {{ label: string, items: { key: string, label: string, icon: string, href: string, current: boolean }[] }}
 */
export function groupTabs(current) {
  const g = GROUPS.find((x) => x.pages.includes(current));
  if (!g || g.pages.length < 2) return { label: "", items: [] };
  return { label: t(g.label), items: g.pages.map((key) => ({ key, label: t(PAGE_TITLES[key] ?? key), icon: PAGE_ICONS[key] ?? "", href: link(key), current: key === current })) };
}
