// @ts-check
// The app shell (Signal): the icon rail (page groups, a drawer on narrow screens), the header and group tabs, theme button, hash routes, keyboard (`/`, j/k, Ctrl/Cmd+K command palette), the browser's time zone, the memory pipeline alert banner. Pages live in ui/pages/.
import { Component, render } from "./vendor/preact.module.js";
import { html } from "./lib/view.js";
import { link, route } from "./lib/url.js";
import { browserTz } from "./lib/format.js";
import { get } from "./lib/api.js";
import { t } from "./lib/i18n.js";
import { badgeMap, groupTabs, railModel } from "./lib/nav.js";
import { icon } from "./lib/icons.js";
import { applyLang, LANGS, savedLang } from "./lib/lang.js";
import { Palette } from "./components/palette.js";
import { Rail } from "./components/rail.js";
import { Header } from "./components/header.js";
import { SetupDialog } from "./components/setup-dialog.js";
import { applyTheme, savedTheme, THEMES } from "./lib/theme.js";
import { Chat } from "./pages/chat.js";
import { Spaces } from "./pages/spaces.js";
import { Overview } from "./pages/overview.js";
import { Inbox } from "./pages/inbox.js";
import { Conversations } from "./pages/conversations.js";
import { Conversation } from "./pages/conversation.js";
import { Memories } from "./pages/memories.js";
import { Memory } from "./pages/memory.js";
import { Reflection } from "./pages/reflection.js";
import { Cost } from "./pages/cost.js";
import { Routing } from "./pages/routing.js";
import { Models } from "./pages/models.js";
import { Errors } from "./pages/errors.js";
import { Tools } from "./pages/tools.js";
import { Integrations } from "./pages/integrations.js";
import { Compare } from "./pages/compare.js";
import { Annotations } from "./pages/annotations.js";
import { Settings } from "./pages/settings.js";

/** @typedef {{ id: string | null, state: Record<string, string>, tz: string }} PageProps */

/** @type {{ key: string, title: string, view: (p: PageProps) => any }[]} */
export const PAGES = [
  { key: "chat", title: "page.chat", view: (p) => html`<${Chat} ...${p} />` },
  { key: "spaces", title: "page.spaces", view: (p) => html`<${Spaces} id=${p.id} />` },
  { key: "overview", title: "page.overview", view: Overview },
  { key: "inbox", title: "page.inbox", view: Inbox },
  { key: "conversations", title: "page.conversations", view: (p) => (p.id === null ? html`<${Conversations} ...${p} />` : html`<${Conversation} id=${p.id} tz=${p.tz} />`) },
  { key: "memories", title: "page.memories", view: (p) => (p.id === null ? html`<${Memories} ...${p} />` : html`<${Memory} ...${p} id=${p.id} />`) },
  { key: "reflection", title: "page.reflection", view: Reflection },
  { key: "cost", title: "page.cost", view: Cost },
  { key: "routing", title: "page.routing", view: Routing },
  { key: "models", title: "page.models", view: Models },
  { key: "errors", title: "page.errors", view: Errors },
  { key: "tools", title: "page.tools", view: Tools },
  { key: "integrations", title: "page.integrations", view: Integrations },
  { key: "compare", title: "page.compare", view: Compare },
  { key: "annotations", title: "page.annotations", view: Annotations },
  { key: "settings", title: "page.settings", view: Settings },
];

const tz = browserTz();
applyLang(savedLang()); // before render, like the theme
applyTheme(savedTheme()); // before render; the CSP forbids an inline script in index.html
const SKIP_KEY = "commons.setupSkipped"; // Skip (a local Ollama): not asked again in this browser
const skipped = () => { try { return localStorage.getItem(SKIP_KEY) === "1"; } catch { return false; } };
const RAIL_KEY = "commons.rail"; // "labels": the rail shows its labels on wide screens
const savedLabels = () => { try { return localStorage.getItem(RAIL_KEY) === "labels"; } catch { return false; } };
const THEME_KEYS = { system: "theme.system", light: "theme.light", dark: "theme.dark" }; // keys, not words: the language can change after load

/** @typedef {{ code: string, message: string }} SensorAlert */

/**
 * Memory Stage 1c: the open sensor alerts above every page, each with a link to Overview; nothing when none. Text children only (ui rule 1).
 * @param {SensorAlert[]} alerts
 */
export function alertBanner(alerts) {
  if (!alerts.length) return null;
  return html`<div class="alert-banner" role="status">
    <strong>${t("alert.title")}</strong>
    <ul>${alerts.map((a) => html`<li key=${a.code}>${a.message} <a href=${link("overview")}>${t("alert.see")}</a></li>`)}</ul>
  </div>`;
}

/** @extends {Component<{}, { hash: string, alerts: SensorAlert[], badges: { inbox: number, errors_7d: number } | null, expanded: boolean, open: boolean, theme: string, lang: string, palette: boolean, models: string[], setup: boolean }>} */
class App extends Component {
  constructor() {
    super();
    this.state = { hash: location.hash, alerts: [], badges: null, expanded: savedLabels(), open: false, theme: savedTheme(), lang: savedLang(), palette: false, models: [], setup: false };
    // fetched on load and on every route change; a failed fetch keeps the last answer (the page shows its own error)
    this.loadAlerts = () => {
      get("sensors").then((b) => this.setState({ alerts: b.alerts ?? [] }), () => {});
      // the rail's badges (Signal 3b), with the alerts; a failed fetch shows no badge, never an error in the rail
      get("badges").then((b) => this.setState({ badges: b }), () => this.setState({ badges: null }));
    };
    this.onHash = () => {
      this.setState({ hash: location.hash, open: false });
      this.loadAlerts();
      document.getElementById("main")?.focus({ preventScroll: true });
      scrollTo(0, 0);
    };
    this.onEsc = (/** @type {KeyboardEvent} */ e) => {
      if (e.key === "Escape" && this.state.open) {
        this.setState({ open: false });
        document.getElementById("nav-toggle")?.focus();
      }
    };
    this.modelsLoaded = false;
    this.openPalette = () => {
      this.setState({ palette: true });
      if (this.modelsLoaded) return;
      this.modelsLoaded = true; // lazily, once; on failure the palette lists New chat and the pages only, and the next open tries again
      get("models").then((b) => this.setState({ models: [...new Set(["commons-auto", ...(b.catalog ?? []).map((/** @type {{ name: string }} */ m) => m.name)])] }), () => { this.modelsLoaded = false; });
    };
    this.closePalette = () => this.setState({ palette: false });
    this.closeSetup = () => this.setState({ setup: false }); // Esc or the scrim: asked again on the next load
    this.skipSetup = () => {
      try { localStorage.setItem(SKIP_KEY, "1"); } catch { /* storage blocked: asked again on the next load */ }
      this.closeSetup();
    };
    this.setupDone = () => {
      this.closeSetup();
      location.hash = link("chat", null, { new: "1" });
    };
    this.onModel = (/** @type {string} */ model) => {
      location.hash = link("chat", null, { model });
    };
    this.onPaletteKey = (/** @type {KeyboardEvent} */ e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key.toLowerCase() === "k" || e.code === "KeyK")) { // e.code: a Hebrew layout sends "ל" as the key
        e.preventDefault();
        this.openPalette();
      }
    };
    this.toggleLabels = () => {
      const expanded = !this.state.expanded;
      try { localStorage.setItem(RAIL_KEY, expanded ? "labels" : "icons"); } catch { /* storage blocked: lasts for this page */ }
      this.setState({ expanded });
    };
    // the drawer takes focus when it opens; the page behind it is inert until it closes
    this.toggleOpen = () =>
      this.setState({ open: !this.state.open }, () => {
        if (this.state.open) /** @type {HTMLElement | null} */ (document.querySelector("#nav .rail-item"))?.focus();
      });
    this.pickLang = (/** @type {string} */ lang) => {
      applyLang(lang);
      this.setState({ lang });
    };
    this.pickTheme = (/** @type {string} */ theme) => {
      applyTheme(theme);
      this.setState({ theme });
    };
  }
  componentDidMount() {
    this.loadAlerts();
    get("app").then((b) => { if (b.setupNeeded && !skipped()) this.setState({ setup: true }); }, () => {});
    addEventListener("hashchange", this.onHash);
    addEventListener("keydown", onKey);
    addEventListener("keydown", this.onEsc);
    addEventListener("keydown", this.onPaletteKey);
  }
  componentWillUnmount() {
    removeEventListener("hashchange", this.onHash);
    removeEventListener("keydown", onKey);
    removeEventListener("keydown", this.onEsc);
    removeEventListener("keydown", this.onPaletteKey);
  }
  render() {
    const r = route(this.state.hash);
    const page = PAGES.find((p) => p.key === r.page);
    document.title = `${page ? t(page.title) : t("app.notFound")} · ${t("app.brand")}`;
    const { expanded, open, theme } = this.state;
    const tabs = groupTabs(r.page);
    const themeLabel = t("theme.button", { theme: t(THEME_KEYS[/** @type {keyof typeof THEME_KEYS} */ (theme)] ?? "theme.system") });
    return html`<a class="skip" href="#main" onClick=${skip}>${t("app.skip")}</a>
      <div class="topbar">
        <button type="button" id="nav-toggle" class="btn btn-icon btn-ghost" aria-expanded=${String(open)} aria-controls="nav" aria-label=${t("nav.menu")} onClick=${this.toggleOpen}>☰</button>
        <span class="brand">${t("app.brand")}</span>
      </div>
      ${open ? html`<div class="scrim" onClick=${this.toggleOpen}></div>` : null}
      <${Rail} items=${railModel(r.page, badgeMap(this.state.badges, this.state.alerts.length))} expanded=${expanded} open=${open} themeLabel=${themeLabel} themes=${THEMES.map((v) => ({ value: v, label: t(THEME_KEYS[/** @type {keyof typeof THEME_KEYS} */ (v)]) }))} theme=${theme} onPalette=${this.openPalette} onTheme=${this.pickTheme} langLabel=${t("lang.button", { lang: t(this.state.lang === "he" ? "lang.he" : "lang.en") })} langs=${LANGS.map((v) => ({ value: v, label: t(v === "he" ? "lang.he" : "lang.en") }))} lang=${this.state.lang} onLang=${this.pickLang} onLabels=${this.toggleLabels} />
      <${Palette} open=${this.state.palette} onClose=${this.closePalette} models=${this.state.models} onModel=${this.onModel} />
      <${SetupDialog} open=${this.state.setup} onDone=${this.setupDone} onSkip=${this.skipSetup} onClose=${this.closeSetup} />
      <main id="main" tabindex="-1" inert=${open || undefined}>${r.page === "chat" ? null : html`<${Header} tz=${tz} now=${new Date()} onPalette=${this.openPalette} />`}${alertBanner(this.state.alerts)}${tabs.items.length ? html`<nav class="tabs group-tabs" aria-label=${t("tabs.label", { group: tabs.label })}>${tabs.items.map((i) => html`<a key=${i.key} href=${i.href} aria-current=${i.current ? "page" : undefined}>${icon(i.icon)}${i.label}</a>`)}</nav>` : null}${page ? html`<${page.view} key=${this.state.hash} id=${r.id} state=${r.state} tz=${tz} />` : html`<h1>${t("app.notFound")}</h1><p class="empty">${t("app.notFoundBody", { page: r.page })}</p>`}</main>`;
  }
}

/** The skip link moves focus without touching the hash (the hash is the route). @param {MouseEvent} e */
function skip(e) {
  e.preventDefault();
  document.getElementById("main")?.focus();
}

/** `/` focuses the page's search; j/k move between list rows (§7.2). Typing in a field is left alone. @param {KeyboardEvent} e */
function onKey(e) {
  const t = /** @type {HTMLElement} */ (e.target);
  if (e.ctrlKey || e.metaKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
  if (e.key === "/") {
    const search = /** @type {HTMLElement | null} */ (document.querySelector("[data-search]"));
    if (search) {
      e.preventDefault();
      search.focus();
    }
    return;
  }
  if (e.key !== "j" && e.key !== "k") return;
  const rows = /** @type {HTMLElement[]} */ ([...document.querySelectorAll("a[data-row]")]);
  if (!rows.length) return;
  const at = rows.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  const next = at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + (e.key === "j" ? 1 : -1)));
  rows[next]?.focus();
  e.preventDefault();
}

const root = document.getElementById("app");
if (root) {
  root.textContent = "";
  render(html`<${App} />`, root);
}
