// @ts-check
// Spaces (Agent Spaces Stage 1): a space is a folder of files (space.yaml, agents/*.md) the user edits here; its tools need the user's approval, which lives in the database.
// The list with "New space" (from a template), and one space with two tabs: Agents (edit the lead's file or space.yaml) and Tools (approve what the space asks for).
import { Component } from "../vendor/preact.module.js";
import { html, Load, table, empty } from "../lib/view.js";
import { t } from "../lib/i18n.js";
import { get, post } from "../lib/api.js";
import { link } from "../lib/url.js";
import { Dialog } from "../components/dialog.js";

/** @typedef {{ id: string, name: string, description: string, broken: string | null }} SpaceItem */
/** @typedef {{ id: string, name: string, description: string, broken: string | null, lead: string | null, agents: { name: string, description: string, model: string }[], requested_tools: string[], granted: string[], effective: string[], files: string[] }} SpaceDetail */

/** An id from a name: lowercase, other runs become one dash, at most 40 characters; a name with no Latin letter or digit gives "" (the dialog then asks for an id). @param {string} name */
export const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");

/** @param {SpaceItem[]} items */
export const spaceListModel = (items) => ({
  rows: items.map((s) => ({ id: s.id, name: s.name, description: s.description, status: /** @type {"ok" | "broken"} */ (s.broken ? "broken" : "ok"), reason: s.broken })),
});

/** What the Tools tab shows: each tool the space and its lead both ask for. @param {{ requested_tools: string[], granted: string[], effective: string[] }} space */
export const grantRows = (space) =>
  space.requested_tools.map((tool) => ({ tool, requested: /** @type {true} */ (true), granted: space.granted.includes(tool), effective: space.effective.includes(tool) }));

/** @param {unknown} e */
const message = (e) => (e instanceof Error ? e.message : String(e));

/** @param {ReturnType<typeof spaceListModel>} m */
export const listView = (m) =>
  table({
    columns: [t("spaces.col.name"), t("spaces.col.description"), t("spaces.col.status")],
    rows: m.rows.map((r) => ({ key: r.id, href: link("spaces", r.id), cells: [r.name, r.description, r.status === "ok" ? t("spaces.ok") : `${t("spaces.broken")}: ${r.reason}`] })),
    empty: t("spaces.empty"),
  });

/** The Agents tab: the lead first, an Edit button per agent and one for space.yaml; a broken space shows its reason and only space.yaml. @param {SpaceDetail} space @param {{ onEdit: (path: string) => void }} h */
export function agentsView(space, h) {
  const agents = [...space.agents].sort((a, b) => Number(b.name === space.lead) - Number(a.name === space.lead));
  return html`<section>
    ${space.broken ? html`<p class="error" role="alert">${t("spaces.brokenReason")}: ${space.broken}</p>` : null}
    <ul class="plain">${agents.map((a) => html`<li key=${a.name}><strong dir="auto">${a.name}</strong>${a.name === space.lead ? html` <span class="muted">${t("spaces.lead")}</span>` : null} <span class="muted" dir="auto">${a.description}</span>
      <button type="button" class="btn btn-ghost" onClick=${() => h.onEdit(`agents/${a.name}.md`)}>${t("spaces.edit")}</button></li>`)}</ul>
    <p><button type="button" class="btn" onClick=${() => h.onEdit("space.yaml")}>${t("spaces.editYaml")}</button></p>
  </section>`;
}

/** The Tools tab. @param {SpaceDetail} space @param {{ onToggle: (tool: string, granted: boolean) => void }} h */
export const toolsView = (space, h) => {
  const rows = grantRows(space);
  return html`<section>
    <p class="muted">${t("spaces.toolsNote")}</p>
    ${rows.length ? html`<ul class="plain">${rows.map((r) => html`<li key=${r.tool}><label><input type="checkbox" checked=${r.granted} onChange=${(/** @type {Event} */ e) => h.onToggle(r.tool, /** @type {HTMLInputElement} */ (e.target).checked)} /> <span dir="ltr">${r.tool}</span></label>
      ${r.granted && !r.effective ? html` <span class="muted">${t("spaces.notEffective")}</span>` : null}</li>`)}</ul>` : empty(t("spaces.noTools"))}
  </section>`;
};

/** Edits one file; Save sends the stamp the file was read with, so a change made elsewhere is refused (409) and offered as Reload. @extends {Component<{ spaceId: string, path: string, onClose: () => void, onSaved: () => void }, { text: string, stamp: { mtime: number, hash: string } | null, error: string, conflict: boolean, busy: boolean, ready: boolean }>} */
class FileEditor extends Component {
  /** @param {{ spaceId: string, path: string, onClose: () => void, onSaved: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { text: "", stamp: null, error: "", conflict: false, busy: false, ready: false };
    this.reload = () => void this.load();
    this.onInput = (/** @type {Event} */ e) => this.setState({ text: /** @type {HTMLTextAreaElement} */ (e.target).value });
    this.onSave = async (/** @type {Event} */ e) => {
      e.preventDefault();
      this.setState({ busy: true, error: "", conflict: false });
      try {
        const stamp = await post(`spaces/${encodeURIComponent(this.props.spaceId)}/file`, { path: this.props.path, text: this.state.text, expect: this.state.stamp });
        this.setState({ stamp, busy: false });
        this.props.onSaved();
      } catch (err) {
        const msg = message(err);
        this.setState({ busy: false, conflict: msg.includes("space.file_changed"), error: msg.includes("space.file_changed") ? "" : msg });
      }
    };
  }
  async load() {
    try {
      const f = await get(`spaces/${encodeURIComponent(this.props.spaceId)}/file`, { path: this.props.path });
      this.setState({ text: f.text, stamp: { mtime: f.mtime, hash: f.hash }, error: "", conflict: false, ready: true });
    } catch (err) {
      this.setState({ error: message(err), ready: true });
    }
  }
  componentDidMount() {
    void this.load();
  }
  render() {
    const { text, error, conflict, busy, ready } = this.state;
    return html`<form class="setup" onSubmit=${this.onSave}>
      <h2 dir="ltr">${this.props.path}</h2>
      ${ready ? html`<textarea class="textarea" dir="ltr" spellcheck="false" rows="18" aria-label=${this.props.path} value=${text} onInput=${this.onInput}></textarea>` : html`<p class="loading" role="status">${t("spaces.loading")}</p>`}
      ${error ? html`<p class="error" role="alert">${error}</p>` : null}
      ${conflict ? html`<p class="error" role="alert">${t("spaces.changed")} <button type="button" class="btn" onClick=${this.reload}>${t("spaces.reload")}</button></p>` : null}
      <div class="setup-actions">
        <button type="button" class="btn btn-ghost" onClick=${this.props.onClose}>${t("spaces.close")}</button>
        <button type="submit" class="btn btn-primary" disabled=${busy || !ready}>${t("spaces.save")}</button>
      </div>
    </form>`;
  }
}

/** One space: tabs, and the editor for the file being edited. @extends {Component<{ space: SpaceDetail, reload: () => void }, { tab: "agents" | "tools", editing: string | null, error: string }>} */
class SpaceView extends Component {
  /** @param {{ space: SpaceDetail, reload: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { tab: /** @type {"agents" | "tools"} */ ("agents"), editing: props.space.broken ? "space.yaml" : null, error: "" }; // a broken space opens on the file to fix
    this.onEdit = (/** @type {string} */ path) => this.setState({ editing: path });
    this.onToggle = async (/** @type {string} */ tool, /** @type {boolean} */ granted) => {
      try {
        await post(`spaces/${encodeURIComponent(this.props.space.id)}/grants`, { tool, granted });
        this.setState({ error: "" });
      } catch (err) {
        this.setState({ error: message(err) });
      }
      this.props.reload();
    };
  }
  render() {
    const { space, reload } = this.props;
    const { tab, editing, error } = this.state;
    const tabs = /** @type {const} */ ([["agents", t("spaces.tab.agents")], ["tools", t("spaces.tab.tools")]]);
    return html`<h1 dir="auto">${space.name}</h1>
      <p class="muted" dir="auto">${space.description}</p>
      <p><a href=${link("spaces")}>${t("spaces.back")}</a></p>
      <div class="tabs" role="group" aria-label=${t("spaces.tabs")}>${tabs.map(([k, label]) => html`<button key=${k} type="button" class="btn btn-ghost" aria-pressed=${String(tab === k)} onClick=${() => this.setState({ tab: k })}>${label}</button>`)}</div>
      ${error ? html`<p class="error" role="alert">${error}</p>` : null}
      ${tab === "agents" ? agentsView(space, { onEdit: this.onEdit }) : toolsView(space, { onToggle: this.onToggle })}
      ${editing ? html`<${FileEditor} key=${editing} spaceId=${space.id} path=${editing} onClose=${() => this.setState({ editing: null })} onSaved=${reload} />` : null}`;
  }
}

/** "New space": name, id (filled from the name until typed over), description, template. @extends {Component<{ open: boolean, onClose: () => void }, { name: string, id: string, idTyped: boolean, description: string, template: string, templates: { id: string, name: string, description: string }[], error: string, busy: boolean }>} */
class NewSpace extends Component {
  /** @param {{ open: boolean, onClose: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { name: "", id: "", idTyped: false, description: "", template: "blank", templates: [], error: "", busy: false };
    this.onName = (/** @type {Event} */ e) => {
      const name = /** @type {HTMLInputElement} */ (e.target).value;
      this.setState(this.state.idTyped ? { name } : { name, id: slugOf(name) });
    };
    this.onId = (/** @type {Event} */ e) => this.setState({ id: /** @type {HTMLInputElement} */ (e.target).value, idTyped: true });
    this.onDescription = (/** @type {Event} */ e) => this.setState({ description: /** @type {HTMLInputElement} */ (e.target).value });
    this.onTemplate = (/** @type {Event} */ e) => this.setState({ template: /** @type {HTMLSelectElement} */ (e.target).value });
    this.onCreate = async (/** @type {Event} */ e) => {
      e.preventDefault();
      const { name, id, description, template } = this.state;
      this.setState({ busy: true, error: "" });
      try {
        const s = await post("spaces", { id, name: name.trim(), description, template });
        this.setState({ busy: false });
        location.hash = link("spaces", s.id);
      } catch (err) {
        this.setState({ busy: false, error: message(err) });
      }
    };
  }
  componentDidMount() {
    get("spaces/templates").then((b) => this.setState({ templates: b.items }), () => {});
  }
  render() {
    const { name, id, description, template, templates, error, busy } = this.state;
    return html`<${Dialog} open=${this.props.open} label=${t("spaces.new")} onClose=${this.props.onClose}>
      <form class="setup" onSubmit=${this.onCreate}>
        <h2>${t("spaces.new")}</h2>
        <label>${t("spaces.field.name")}<input class="input" dir="auto" required maxlength="80" value=${name} onInput=${this.onName} /></label>
        <label>${t("spaces.field.id")}<input class="input" dir="ltr" required pattern="[a-z0-9][a-z0-9\\-]{0,39}" spellcheck="false" value=${id} onInput=${this.onId} /></label>
        <label>${t("spaces.field.description")}<input class="input" dir="auto" maxlength="500" value=${description} onInput=${this.onDescription} /></label>
        <label>${t("spaces.field.template")}<select class="select" value=${template} onChange=${this.onTemplate}>${(templates.length ? templates : [{ id: "blank", name: "blank", description: "" }]).map((x) => html`<option key=${x.id} value=${x.id}>${x.name}</option>`)}</select></label>
        ${error ? html`<p class="error" role="alert">${error}</p>` : null}
        <div class="setup-actions">
          <button type="button" class="btn btn-ghost" onClick=${this.props.onClose}>${t("spaces.close")}</button>
          <button type="submit" class="btn btn-primary" disabled=${busy || !name.trim() || !id}>${t("spaces.create")}</button>
        </div>
      </form>
    <//>`;
  }
}

/** The list page. @extends {Component<{}, { open: boolean }>} */
class SpaceList extends Component {
  constructor() {
    super();
    this.state = { open: false };
  }
  render() {
    return html`<h1>${t("page.spaces")}</h1>
      <p><button type="button" class="btn btn-primary" onClick=${() => this.setState({ open: true })}>${t("spaces.new")}</button></p>
      <${Load} load=${() => get("spaces")} view=${(/** @type {{ items: SpaceItem[] }} */ b) => listView(spaceListModel(b.items))} />
      ${this.state.open ? html`<${NewSpace} open=${true} onClose=${() => this.setState({ open: false })} />` : null}`;
  }
}

/** @param {{ id: string | null }} props */
export const Spaces = (props) =>
  props.id === null
    ? html`<${SpaceList} />`
    : html`<${Load} key=${props.id} load=${() => get(`spaces/${encodeURIComponent(/** @type {string} */ (props.id))}`)} view=${(/** @type {SpaceDetail} */ s, /** @type {() => void} */ reload) => html`<${SpaceView} key=${s.id} space=${s} reload=${reload} />`} />`;
