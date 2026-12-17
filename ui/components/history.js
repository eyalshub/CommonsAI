// @ts-check
// The chat history (Stage 2; Signal 2b: a side column of the Chat page): a title search, the chats grouped by day, each a link to `#/chat/<id>`, with Rename and Delete in a row menu.
import { Component } from "../vendor/preact.module.js";
import { html } from "../lib/view.js";
import { get, post } from "../lib/api.js";
import { t } from "../lib/i18n.js";
import { link } from "../lib/url.js";
import { Dialog } from "./dialog.js";
import { dayGroups, onChatsChanged } from "../lib/chat/history.js";

/** @typedef {import("../lib/chat/history.js").ChatItem} ChatItem */

/** @typedef {{ q: string, chats: ChatItem[], more: string | null, error: string, renaming: { id: string, text: string } | null, deleting: ChatItem | null, busy: boolean }} HState */
const GROUP = { today: "chat.group.today", yesterday: "chat.group.yesterday", week: "chat.group.week", older: "chat.group.older" };

/** @extends {Component<{ current: string | null }, HState>} */
export class History extends Component {
  /** @param {{ current: string | null }} props */
  constructor(props) {
    super(props);
    this.state = /** @type {HState} */ ({ q: "", chats: [], more: null, error: "", renaming: null, deleting: null, busy: false });
    this.timer = 0;
    this.load = (/** @type {string | null} */ cursor = null) =>
      get("chats", { q: this.state.q, cursor, limit: 50 }).then(
        (b) => this.setState({ chats: cursor ? [...this.state.chats, ...b.items] : b.items, more: b.next_cursor, error: "" }),
        (e) => this.setState({ error: /** @type {Error} */ (e).message }),
      );
    this.onSearch = (/** @type {Event} */ e) => {
      this.setState({ q: /** @type {HTMLInputElement} */ (e.target).value });
      clearTimeout(this.timer);
      this.timer = /** @type {any} */ (setTimeout(() => void this.load(), 250));
    };
    this.rename = async () => {
      const r = this.state.renaming;
      if (!r) return;
      if (!r.text.trim()) return this.setState({ renaming: null });
      try {
        await post(`chats/${encodeURIComponent(r.id)}/rename`, { title: r.text.trim() });
        this.setState({ renaming: null });
        void this.load();
      } catch (e) {
        this.setState({ error: /** @type {Error} */ (e).message, renaming: null });
      }
    };
    this.remove = async () => {
      const c = this.state.deleting;
      if (!c || this.state.busy) return;
      this.setState({ busy: true });
      try {
        await post(`chats/${encodeURIComponent(c.id)}/delete`, {});
        this.setState({ deleting: null, busy: false });
        if (this.props.current === c.id) location.hash = link("chat", null, { new: "1" });
        void this.load();
      } catch (e) {
        this.setState({ error: /** @type {Error} */ (e).message, deleting: null, busy: false });
      }
    };
  }
  componentDidMount() {
    void this.load();
    this.off = onChatsChanged(() => void this.load());
  }
  componentWillUnmount() {
    clearTimeout(this.timer);
    this.off?.();
  }
  /** @param {ChatItem} c */
  row(c) {
    const { renaming } = this.state;
    if (renaming?.id === c.id)
      return html`<li key=${c.id}><input class="input" dir="auto" aria-label=${t("chat.renameLabel")} value=${renaming.text} maxlength="200"
        ref=${(/** @type {HTMLInputElement | null} */ el) => { if (el && !el.dataset.f) { el.dataset.f = "1"; el.select(); el.focus(); } }}
        onInput=${(/** @type {Event} */ e) => { renaming.text = /** @type {HTMLInputElement} */ (e.target).value; }}
        onKeyDown=${(/** @type {KeyboardEvent} */ e) => { if (e.key === "Enter") { e.preventDefault(); void this.rename(); } else if (e.key === "Escape") { e.stopPropagation(); this.setState({ renaming: null }); } }}
        onBlur=${() => this.setState({ renaming: null })} /></li>`;
    return html`<li key=${c.id} class="hist-row">
      <a href=${link("chat", c.id)} dir="auto" aria-current=${this.props.current === c.id ? "page" : undefined}>${c.title ?? t("chat.untitled")}</a>
      <details class="row-menu"><summary aria-label=${t("chat.rowMenu", { title: c.title ?? t("chat.untitled") })}>⋯</summary>
        <button type="button" class="btn btn-ghost" onClick=${(/** @type {Event} */ e) => { /** @type {HTMLElement} */ (e.target).closest("details")?.removeAttribute("open"); this.setState({ renaming: { id: c.id, text: c.title ?? "" } }); }}>${t("chat.rename")}</button>
        <button type="button" class="btn btn-ghost" onClick=${(/** @type {Event} */ e) => { /** @type {HTMLElement} */ (e.target).closest("details")?.removeAttribute("open"); this.setState({ deleting: c }); }}>${t("chat.delete")}</button>
      </details>
    </li>`;
  }
  render() {
    const { q, chats, more, error, deleting, busy } = this.state;
    const groups = dayGroups(chats, new Date());
    return html`<section class="history" aria-label=${t("chat.history")}>
      <input type="search" class="input" dir="auto" aria-label=${t("chat.searchChats")} placeholder=${t("chat.searchChats")} value=${q} onInput=${this.onSearch} />
      ${error ? html`<p class="error" role="alert">${error}</p>` : null}
      ${groups.map((g) => html`<h2 key=${g.label} class="nav-h">${t(GROUP[g.label])}</h2><ul key=${g.label + "l"}>${g.chats.map((c) => this.row(c))}</ul>`)}
      ${!chats.length && !error ? html`<p class="muted hist-empty">${q ? t("chat.noMatch") : t("chat.noChats")}</p>` : null}
      ${more ? html`<button type="button" class="btn btn-ghost" onClick=${() => void this.load(more)}>${t("chat.moreChats")}</button>` : null}
      <${Dialog} open=${!!deleting} label=${t("chat.deleteTitle")} onClose=${() => this.setState({ deleting: null })}>
        <h2>${t("chat.deleteTitle")}</h2>
        <p dir="auto">${t("chat.deleteBody", { title: deleting?.title ?? t("chat.untitled") })}</p>
        <p><button type="button" class="btn btn-primary" disabled=${busy} onClick=${() => void this.remove()}>${t("chat.delete")}</button> <button type="button" class="btn btn-ghost" onClick=${() => this.setState({ deleting: null })}>${t("chat.cancel")}</button></p>
      <//>
    </section>`;
  }
}
