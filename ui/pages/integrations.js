// @ts-check
// Integrations: what is connected to Commons, and does it work? Agent profiles from recorded traffic (never probed), and the outside MCP servers
// with their tools, definition size, calls and errors. Read only. Server, tool and error texts are untrusted: text children only.
import { html, Load, table, whenCell, empty } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { money, num, spendText, when } from "../lib/format.js";
import { t } from "../lib/i18n.js";

const RANGES = [["1d", "integrations.range1d"], ["7d", "integrations.range7d"], ["30d", "integrations.range30d"]];
const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });

/** One row per agent profile. "Last seen" is the last recorded request: nothing here says an agent is running now. @param {any[]} agents @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const agentsTable = (agents, tz) => ({
  columns: [t("integrations.agent"), t("integrations.status"), t("col.requests"), t("col.errors"), t("col.cost"), t("integrations.today"), t("integrations.rpm"), t("integrations.asProvider")],
  rows: agents.map((a) => ({
    key: a.name,
    cls: a.errors || a.as_provider?.errors ? "warn" : undefined,
    cells: [
      { text: a.name, cls: "mono" },
      a.last_at ? t("integrations.lastSeen", { when: when(a.last_at, tz) }) : t("integrations.neverSeen"),
      cellNum(num(a.requests)),
      cellNum(num(a.errors)),
      cellNum(spendText(a.cost_usd, a.unknown_cost)),
      cellNum(a.daily_usd === null ? money(a.today_usd) : `${money(a.today_usd)} / ${money(a.daily_usd)}`),
      cellNum(num(a.rpm)),
      a.as_provider ? t("integrations.providerUse", { requests: num(a.as_provider.requests), errors: num(a.as_provider.errors) }) : null,
    ],
  })),
  empty: t("integrations.noAgents"),
});

/** A server's state in words; a down server says why. @param {any} s */
export const serverStatus = (s) => (s.status === "ok" ? t("integrations.ok") : s.status === "down" ? t("integrations.down", { reason: s.error ?? "?" }) : t("integrations.unprobed"));

/** One row per configured outside MCP server. @param {any[]} servers @returns {import("../lib/view.js").TableModel} */
export const serversTable = (servers) => ({
  columns: [t("integrations.server"), t("integrations.host"), t("integrations.status"), t("integrations.tools"), t("integrations.defChars"), t("integrations.visibleTo"), t("col.calls"), t("col.errors"), t("integrations.lastError")],
  rows: servers.map((s) => ({
    key: s.name,
    cls: s.status === "down" || s.errors ? "warn" : undefined,
    cells: [
      { text: s.name, cls: "mono" },
      { text: s.host, cls: "mono" },
      serverStatus(s),
      { text: s.tools.join(", ") || "—", cls: "mono" },
      cellNum(num(s.def_chars)),
      s.clients.join(", ") || t("integrations.nobody"),
      cellNum(num(s.calls)),
      cellNum(num(s.errors)),
      s.last_error,
    ],
  })),
  empty: t("integrations.noServers"),
});

/** The page body for one answer of GET integrations (pure; exported for the tests). @param {any} d @param {string} tz */
export function integrationsView(d, tz) {
  return html`<h2>${t("integrations.agents")}</h2>
    <p class="muted">${t("integrations.agentsNote")}</p>
    ${table(agentsTable(d.agents, tz))}
    <h2>${t("integrations.servers")}</h2>
    ${d.enabled ? null : empty(t("integrations.off"))}
    ${d.enabled || d.servers.length ? table(serversTable(d.servers)) : null}`;
}

/** @param {import("../app.js").PageProps} p */
export function Integrations({ state, tz }) {
  const range = ["1d", "7d", "30d"].includes(state.range ?? "") ? /** @type {string} */ (state.range) : "7d";
  return html`<h1>${t("integrations.title")}</h1>
    <nav class="seg" aria-label=${t("common.range")}>${RANGES.map(([k, label]) => html`<a href=${link("integrations", null, { range: k })} aria-current=${k === range ? "true" : undefined}>${t(/** @type {string} */ (label))}</a>`)}</nav>
    <${Load} load=${() => get("integrations", { range, tz })} view=${(/** @type {any} */ d) => integrationsView(d, tz)} />`;
}
