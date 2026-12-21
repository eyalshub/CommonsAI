// @ts-check
// Settings (§7.1): what is running? The config read-only (keys and tokens as present / absent only, §10.6), engine runs with version and config
// hash, rows per table and their bytes on demand, storage growth with its projection and storage_warn_gb (§11.3), the dashboard API's p95;
// first, the Commons App's `app` profile (GET app) with the snippet to paste (spec §10a; the chat's warning points here).
import { html, Load, table, facts, whenCell } from "../lib/view.js";
import { t } from "../lib/i18n.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { bytes, metricText, num } from "../lib/format.js";
import { jsonView } from "../lib/json-view.js";

const cellNum = (/** @type {string} */ text) => ({ text, cls: "num" });
const present = (/** @type {boolean} */ b) => (b ? "present" : "absent");

/** The `app` profile for commons.yaml, under `clients:`. Kept equal to docs/modules/ui.md § App profile by a test. */
export const APP_SNIPPET = `  app:                       # the Commons App chat; no token: it is only reachable from the dashboard session
    mode: chat
    project: personal        # the same value as clients.openwebui.project (personal when openwebui sets none), so its memories are shared
    side_models: []          # Stage 2 titles; copy openwebui's list if you want the same side model
    session_header: x-commons-chat-id
    # limits: { daily_usd: 2, rpm: 30 }   # optional, its own budget
`;

/** The app profile's state as facts (never a token). @param {import("../lib/chat/view.js").AppState} s @returns {[string, string][]} */
export const appProfileFacts = (s) => [
  [t("settings.app.profile"), s.present ? t("settings.app.present") : t("settings.app.missing")],
  [t("settings.app.project"), s.project],
  [t("settings.app.owProject"), s.openwebui.present ? s.openwebui.project ?? "—" : "—"],
  [t("settings.app.shared"), s.shared === null ? t("settings.app.noOw") : s.shared ? t("settings.app.yes") : t("settings.app.no")],
];

/** @param {import("../lib/chat/view.js").AppState} s */
const appView = (s) => html`${facts(appProfileFacts(s))}<p class="muted">${t("settings.app.help")}</p><pre dir="ltr" class="snippet">${APP_SNIPPET}</pre>`;

/** Providers with the presence of their key, never its text. @param {Record<string, any>} providers @returns {import("../lib/view.js").TableModel} */
export const providerTable = (providers) => ({
  columns: [t("col.provider"), t("col.kind"), t("col.url"), t("col.key")],
  rows: Object.entries(providers).map(([name, p]) => ({ key: name, cls: p.key ? undefined : "warn", cells: [name, p.kind, p.url ?? "default", present(!!p.key)] })),
  empty: t("empty.noProviderInCommons"),
});

/** Client profiles with the presence of their token. @param {Record<string, any>} clients @returns {import("../lib/view.js").TableModel} */
export const clientTable = (clients) => ({
  columns: [t("col.profile"), t("col.mode"), t("col.project"), t("col.sideModels"), t("col.sessionHeader"), t("col.token")],
  rows: Object.entries(clients).map(([name, c]) => ({ key: name, cells: [name, c.mode, c.project ?? "—", (c.side_models ?? []).join(", ") || "—", c.session_header ?? "—", present(!!c.token)] })),
  empty: t("empty.noClientProfileEvery"),
});

/** Engine runs, newest first. @param {any[]} runs @param {string} tz @returns {import("../lib/view.js").TableModel} */
export const engineRunTable = (runs, tz) => ({
  columns: [t("col.started"), t("col.run"), t("col.kind"), t("col.command"), t("col.version"), t("col.git"), t("col.configHash")],
  rows: runs.map((r) => ({ key: r.id, cells: [whenCell(r.started_at, tz), r.id, r.kind, r.command ?? "—", r.version, { text: r.git_sha ?? "—", cls: "mono" }, { text: r.config_hash || "—", cls: "mono" }] })),
  empty: t("empty.noEngineRunRecorded"),
});

/** Rows per table, bytes when measured. @param {any[]} tables @returns {import("../lib/view.js").TableModel} */
export const tableSizes = (tables) => ({
  columns: [t("col.table"), t("col.rows"), t("col.bytes")],
  rows: tables.map((t) => ({ key: t.name, cells: [t.name, cellNum(num(t.rows)), cellNum(t.bytes === null ? "not measured" : bytes(t.bytes))] })),
});

/** §11.3 storage: sizes, growth, the 30-day projection against storage_warn_gb. @param {any} s @param {number} warnGb @returns {[string, string][]} */
export const storageFacts = (s, warnGb) => [
  [t("label.database"), bytes(s.db_bytes)], [t("label.trajectories"), bytes(s.trajectories_bytes)], ["Requests per day (30 d)", num(Math.round(s.requests_per_day_30d * 10) / 10)],
  [t("label.growthPerDay"), bytes(s.bytes_per_day)], ["Projected in 30 days", bytes(s.projected_bytes_30d)],
  ["Warning at (storage_warn_gb)", `${num(warnGb)} GB${s.warn ? " · over it now" : s.projected_bytes_30d !== null && s.projected_bytes_30d > warnGb * 1e9 ? " · the projection passes it" : ""}`],
];

/** The page body for one answer (exported for the XSS test). @param {any} d @param {boolean} sized @param {string} tz */
export function view(d, sized, tz) {
  const { providers, clients, ...rest } = d.config;
  return html`<h2>${t("settings.running")}</h2>
    ${facts([["Dashboard API p95 (30 d)", metricText("dashboard_api_ms_p95", d.dashboard_api_ms_p95)], [t("label.port"), String(d.config.port)], [t("label.timeZone"), d.config.timezone], [t("label.dataDirectory"), d.config.data_dir]])}
    <h2>${t("settings.providers")}</h2>
    ${table(providerTable(providers))}
    <h2>${t("settings.clientProfiles")}</h2>
    ${table(clientTable(clients))}
    <h2>${t("settings.engineRuns")}</h2>
    ${table(engineRunTable(d.runs, tz))}
    <h2>${t("settings.storage")}</h2>
    ${facts(storageFacts(d.storage, d.config.dashboard.storage_warn_gb))}
    <h2>${t("settings.tables")}</h2>
    ${sized ? null : html`<p><a href=${link("settings", null, { sizes: "1" })}>Measure each table's bytes</a> (walks every page of the database: seconds on a large one).</p>`}
    ${table(tableSizes(d.tables))}
    <h2>${t("settings.configuration")}</h2>
    <p class="muted">Read-only; keys and tokens show only whether they are set. Change commons.yaml and restart serve.</p>
    ${jsonView(rest)}`;
}

/** @param {import("../app.js").PageProps} p */
export function Settings({ state, tz }) {
  const sized = state.sizes === "1";
  return html`<h1>${t("settings.settings")}</h1>
    <h2 id="app-profile">${t("settings.app.title")}</h2>
    <${Load} load=${() => get("app")} view=${appView} />
    <${Load} load=${() => get("settings", { sizes: sized ? 1 : undefined })} view=${(/** @type {any} */ d) => view(d, sized, tz)} />`;
}
