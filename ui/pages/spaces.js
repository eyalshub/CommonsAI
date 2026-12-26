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
/** @typedef {{ id: string, name: string, description: string, broken: string | null, lead: string | null, agents: { name: string, description: string, model: string }[], requested_tools: string[], granted: string[], effective: string[], files: string[], skills: { name: string, description: string, references: string[] }[], broken_skills: { name: string, reason: string }[], ignored_skill_files: string[], skills_over_limit: boolean }} SpaceDetail */

/** An id from a name: lowercase, other runs become one dash, at most 40 characters; a name with no Latin letter or digit gives "" (the dialog then asks for an id). @param {string} name */
export const slugOf = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");

/** @param {SpaceItem[]} items */
export const spaceListModel = (items) => ({
  rows: items.map((s) => ({ id: s.id, name: s.name, description: s.description, status: /** @type {"ok" | "broken"} */ (s.broken ? "broken" : "ok"), reason: s.broken })),
});

/** The wizard's answer as what the dialog shows: the files (space.yaml first), one tools row per agent, the check, the cost line. @param {{ summary: string, assumptions: string[], files: { space_yaml: string, agents: { name: string, content: string }[] }, check: { ok: boolean, errors: string[], warnings: string[], requestedTools: { space: string[], byAgent: Record<string, string[]> } }, model: string, cost_usd: number | null }} p */
export const proposalModel = (p) => ({
  summary: p.summary,
  assumptions: p.assumptions,
  tools: Object.entries(p.check.requestedTools.byAgent).map(([agent, tools]) => ({ agent, tools })),
  spaceTools: p.check.requestedTools.space,
  errors: p.check.errors,
  warnings: p.check.warnings,
  files: [{ path: "space.yaml", text: p.files.space_yaml }, ...p.files.agents.map((a) => ({ path: `agents/${a.name}.md`, text: a.content }))],
  cost: p.cost_usd === null ? null : `$${p.cost_usd.toFixed(4)} · ${p.model}`,
  canCreate: p.check.ok,
});

/** The POST /spaces body for the files the user approved (edited or not). Throws on a path that is not space.yaml or agents/<name>.md. @param {string} id @param {{ path: string, text: string }[]} files */
export const createBody = (id, files) => {
  /** @type {{ name: string, content: string }[]} */
  const agents = [];
  let spaceYaml = "";
  for (const f of files) {
    const agent = /^agents\/([a-z0-9][a-z0-9-]{0,39})\.md$/.exec(f.path);
    if (f.path === "space.yaml") spaceYaml = f.text;
    else if (agent) agents.push({ name: /** @type {string} */ (agent[1]), content: f.text });
    else throw new Error(`not a space file: ${f.path}`);
  }
  return { id, files: { space_yaml: spaceYaml, agents } };
};

/** The wizard's starting model: the one the first smoke tests measured (a proposal in about 8 s for under a cent), else the first that is a model and not an outside agent. Replace when the wizard's own measurements say otherwise. @param {string[]} models */
export const defaultWizardModel = (models) => (models.includes(WIZARD_MODEL) ? WIZARD_MODEL : (models.find((m) => !m.startsWith("openclaw/")) ?? ""));
const WIZARD_MODEL = "deepseek/deepseek-v4.1-flash";

/** The models the wizard may use: catalog names; the commons-auto alias is not a catalog entry, so the route would refuse it. @param {{ name: string }[]} catalog */
export const modelChoices = (catalog) => catalog.map((m) => m.name).filter((n) => n !== "commons-auto");

/** What the Tools tab shows: each tool the space and its lead both ask for. @param {{ requested_tools: string[], granted: string[], effective: string[] }} space */
export const grantRows = (space) =>
  space.requested_tools.map((tool) => ({ tool, requested: /** @type {true} */ (true), granted: space.granted.includes(tool), effective: space.effective.includes(tool) }));

/** What the Skills tab lists, ok skills first then broken ones. @param {{ skills: { name: string, description: string, references?: string[] }[], broken_skills: { name: string, reason: string }[] }} space */
export const skillRows = (space) => [
  ...space.skills.map((k) => ({ name: k.name, description: k.description, status: /** @type {"ok" | "broken"} */ ("ok"), reason: /** @type {string | null} */ (null) })),
  ...space.broken_skills.map((k) => ({ name: k.name, description: "", status: /** @type {"ok" | "broken"} */ ("broken"), reason: /** @type {string | null} */ (k.reason) })),
];

/** A new skill's starting text. @param {string} name */
export const skillTemplate = (name) => `---\nname: ${name}\ndescription: Use when ... (say what this skill does and when to use it)\n---\nWrite the instructions here.\n`;

/** The frontmatter `name` of an imported SKILL.md, or null. @param {string} text */
export const skillNameOf = (text) => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const n = m && /^name:[ \t]*["']?([^"'\r\n]+?)["']?[ \t]*$/m.exec(m[1]);
  return n ? n[1] : null;
};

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

/** The Skills tab: the list with Edit and Delete, New skill (a name), Import SKILL.md, the over-limit warning and the files that are not used. @param {Pick<SpaceDetail, "skills" | "broken_skills" | "ignored_skill_files" | "skills_over_limit">} space @param {{ onNew: (name: string) => void, onImport: (text: string) => void, onEdit: (name: string) => void, onDelete: (name: string) => void, error?: string }} h */
export const skillsView = (space, h) => {
  const rows = skillRows(space);
  const refs = new Map(space.skills.map((k) => [k.name, k.references]));
  return html`<section>
    ${space.skills_over_limit ? html`<p class="error" role="alert">${t("spaces.skill.overLimit")}</p>` : null}
    ${h.error ? html`<p class="error" role="alert">${h.error}</p>` : null}
    ${rows.length
      ? html`<ul class="plain">${rows.map((r) => html`<li key=${r.name}><strong dir="ltr">${r.name}</strong> ${r.status === "broken" ? html`<span class="error" dir="auto">${t("spaces.skill.broken")}: ${r.reason}</span>` : html`<span class="muted" dir="auto">${r.description}</span>`}
        ${refs.get(r.name)?.length ? html` <span class="muted" dir="ltr">${t("spaces.skill.references", { names: /** @type {string[]} */ (refs.get(r.name)).join(", ") })}</span>` : null}
        <button type="button" class="btn btn-ghost" onClick=${() => h.onEdit(r.name)}>${t("spaces.edit")}</button>
        <button type="button" class="btn btn-ghost" onClick=${() => h.onDelete(r.name)}>${t("spaces.skill.delete")}</button></li>`)}</ul>`
      : empty(t("spaces.skill.empty"))}
    <form onSubmit=${(/** @type {Event} */ e) => {
      e.preventDefault();
      const f = /** @type {HTMLFormElement} */ (e.target);
      h.onNew(String(new FormData(f).get("name") ?? "").trim());
    }}>
      <label>${t("spaces.skill.name")} <input class="input" name="name" dir="ltr" required pattern="[a-z0-9][a-z0-9\\-]{0,39}" spellcheck="false" /></label>
      <button type="submit" class="btn">${t("spaces.skill.new")}</button>
    </form>
    <p><label class="btn btn-ghost">${t("spaces.skill.import")}<input type="file" class="sr-only" accept=".md,text/markdown,text/plain" onChange=${(/** @type {Event} */ e) => {
      const input = /** @type {HTMLInputElement} */ (e.target);
      const f = input.files?.[0];
      if (f) void f.text().then(h.onImport).finally(() => (input.value = ""));
    }} /></label></p>
    ${space.ignored_skill_files.length ? html`<p class="muted">${t("spaces.skill.ignored")}</p><ul class="plain">${space.ignored_skill_files.map((f) => html`<li key=${f} dir="ltr">${f}</li>`)}</ul>` : null}
  </section>`;
};

/** Edits one file; Save sends the stamp the file was read with, so a change made elsewhere is refused (409) and offered as Reload. @extends {Component<{ spaceId: string, path: string, initial?: string, onClose: () => void, onSaved: () => void }, { text: string, stamp: { mtime: number, hash: string } | null, error: string, conflict: boolean, busy: boolean, ready: boolean }>} */
class FileEditor extends Component {
  /** @param {{ spaceId: string, path: string, initial?: string, onClose: () => void, onSaved: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { text: props.initial ?? "", stamp: null, error: "", conflict: false, busy: false, ready: props.initial !== undefined }; // a new file starts from its template and is saved with expect: null
    this.reload = () => void this.load();
    this.onInput = (/** @type {Event} */ e) => this.setState({ text: /** @type {HTMLTextAreaElement} */ (e.target).value });
    this.onSave = async (/** @type {Event} */ e) => {
      e.preventDefault();
      this.setState({ busy: true, error: "", conflict: false });
      try {
        const stamp = await post(`spaces/${encodeURIComponent(this.props.spaceId)}/file`, { path: this.props.path, text: this.state.text, expect: this.state.stamp });
        this.setState({ stamp, busy: false });
        this.props.onSaved();
        if (this.props.initial !== undefined) this.props.onClose();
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
    if (this.props.initial === undefined) void this.load();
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

/** One space: tabs, and the editor for the file being edited. @extends {Component<{ space: SpaceDetail, reload: () => void }, { tab: "agents" | "tools" | "skills", editing: string | null, initial: string | undefined, error: string }>} */
class SpaceView extends Component {
  /** @param {{ space: SpaceDetail, reload: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { tab: /** @type {"agents" | "tools" | "skills"} */ ("agents"), editing: props.space.broken ? "space.yaml" : null, initial: undefined, error: "" }; // a broken space opens on the file to fix
    this.onEdit = (/** @type {string} */ path) => this.setState({ editing: path, initial: undefined });
    this.skillPath = (/** @type {string} */ name) => `skills/${name}/SKILL.md`;
    this.onNewSkill = (/** @type {string} */ name) => {
      if (this.props.space.skills.some((k) => k.name === name) || this.props.space.broken_skills.some((k) => k.name === name)) return this.setState({ error: t("spaces.skill.exists") });
      this.setState({ error: "", editing: this.skillPath(name), initial: skillTemplate(name) });
    };
    this.onImportSkill = async (/** @type {string} */ text) => {
      const name = skillNameOf(text);
      if (name === null) return this.setState({ error: t("spaces.skill.noName") });
      try {
        await post(`spaces/${encodeURIComponent(this.props.space.id)}/file`, { path: this.skillPath(name), text, expect: null });
        this.setState({ error: "" });
      } catch (err) {
        this.setState({ error: message(err).includes("space.file_changed") ? t("spaces.skill.exists") : message(err) });
      }
      this.props.reload();
    };
    this.onDeleteSkill = async (/** @type {string} */ name) => {
      if (!confirm(t("spaces.skill.confirmDelete", { name }))) return;
      try {
        await post(`spaces/${encodeURIComponent(this.props.space.id)}/skills/${encodeURIComponent(name)}/delete`, {});
        this.setState({ error: "" });
      } catch (err) {
        this.setState({ error: message(err) });
      }
      this.props.reload();
    };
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
    const { tab, editing, initial, error } = this.state;
    const tabs = /** @type {const} */ ([["agents", t("spaces.tab.agents")], ["skills", t("spaces.tab.skills")], ["tools", t("spaces.tab.tools")]]);
    return html`<h1 dir="auto">${space.name}</h1>
      <p class="muted" dir="auto">${space.description}</p>
      <p><a href=${link("spaces")}>${t("spaces.back")}</a></p>
      <div class="tabs" role="group" aria-label=${t("spaces.tabs")}>${tabs.map(([k, label]) => html`<button key=${k} type="button" class="btn btn-ghost" aria-pressed=${String(tab === k)} onClick=${() => this.setState({ tab: k })}>${label}</button>`)}</div>
      ${error && tab !== "skills" ? html`<p class="error" role="alert">${error}</p>` : null}
      ${tab === "agents" ? agentsView(space, { onEdit: this.onEdit }) : tab === "skills" ? skillsView(space, { onNew: this.onNewSkill, onImport: this.onImportSkill, onEdit: (n) => this.onEdit(this.skillPath(n)), onDelete: this.onDeleteSkill, error }) : toolsView(space, { onToggle: this.onToggle })}
      ${editing ? html`<${FileEditor} key=${editing} spaceId=${space.id} path=${editing} initial=${initial} onClose=${() => this.setState({ editing: null })} onSaved=${reload} />` : null}`;
  }
}

/** "New space": from a template, or described in words (the architect agent proposes the files; the user reads and edits them, and nothing is written until Create). @extends {Component<{ open: boolean, onClose: () => void }, { mode: "template" | "describe", name: string, id: string, idTyped: boolean, description: string, template: string, templates: { id: string, name: string, description: string }[], wizDescription: string, wizModel: string, models: string[], proposal: ReturnType<typeof proposalModel> | null, edited: boolean, error: string, busy: boolean }>} */
class NewSpace extends Component {
  /** @param {{ open: boolean, onClose: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { mode: /** @type {"template" | "describe"} */ ("template"), name: "", id: "", idTyped: false, description: "", template: "blank", templates: [], wizDescription: "", wizModel: "", models: /** @type {string[]} */ ([]), proposal: /** @type {ReturnType<typeof proposalModel> | null} */ (null), edited: false, error: "", busy: false };
    this.unmounted = false; // a call that answers after the dialog closed must not touch its state
    this.onName = (/** @type {Event} */ e) => {
      const name = /** @type {HTMLInputElement} */ (e.target).value;
      this.setState(this.state.idTyped ? { name } : { name, id: slugOf(name) });
    };
    this.onId = (/** @type {Event} */ e) => this.setState({ id: /** @type {HTMLInputElement} */ (e.target).value, idTyped: true });
    this.onDescription = (/** @type {Event} */ e) => this.setState({ description: /** @type {HTMLInputElement} */ (e.target).value });
    this.onTemplate = (/** @type {Event} */ e) => this.setState({ template: /** @type {HTMLSelectElement} */ (e.target).value });
    this.onWizDescription = (/** @type {Event} */ e) => this.setState({ wizDescription: /** @type {HTMLTextAreaElement} */ (e.target).value });
    this.onWizModel = (/** @type {Event} */ e) => this.setState({ wizModel: /** @type {HTMLSelectElement} */ (e.target).value });
    this.onBuilder = async () => {
      if (this.state.busy) return;
      this.setState({ busy: true, error: "" });
      try {
        const b = await post("spaces/builder", {});
        if (!this.unmounted) location.hash = link("chat", null, { new: "1", space: b.id });
      } catch (err) {
        if (!this.unmounted) this.setState({ busy: false, error: message(err) });
      }
    };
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
    this.onPropose = async (/** @type {Event} */ e) => {
      e.preventDefault();
      const { busy, id, wizDescription, wizModel } = this.state;
      if (busy) return;
      this.setState({ busy: true, error: "" });
      try {
        const p = await post("spaces/propose", { description: wizDescription.trim(), model: wizModel, id });
        if (!this.unmounted) this.setState({ busy: false, proposal: proposalModel(p), edited: false });
      } catch (err) {
        if (!this.unmounted) this.setState({ busy: false, error: message(err) });
      }
    };
    this.onFile = (/** @type {string} */ path, /** @type {string} */ text) => {
      const p = this.state.proposal;
      if (p) this.setState({ proposal: { ...p, files: p.files.map((f) => (f.path === path ? { ...f, text } : f)) }, edited: true });
    };
    this.onBack = () => this.setState({ proposal: null, error: "" });
    this.onCreateFiles = async () => {
      const { busy, id, proposal } = this.state;
      if (busy || !proposal) return;
      this.setState({ busy: true, error: "" });
      try {
        const s = await post("spaces", createBody(id, proposal.files));
        if (this.unmounted) return;
        this.setState({ busy: false });
        location.hash = link("spaces", s.id);
      } catch (err) {
        if (!this.unmounted) this.setState({ busy: false, error: message(err) });
      }
    };
  }
  componentDidMount() {
    get("spaces/templates").then((b) => this.setState({ templates: b.items }), () => {});
    get("models").then((b) => {
      const models = modelChoices(b.catalog ?? []);
      if (!this.unmounted) this.setState({ models, wizModel: this.state.wizModel || defaultWizardModel(models) });
    }, () => {});
  }
  componentWillUnmount() {
    this.unmounted = true;
  }
  /** The name and id fields both modes share. */
  identity() {
    const { name, id } = this.state;
    return html`<label>${t("spaces.field.name")}<input class="input" dir="auto" required maxlength="80" value=${name} onInput=${this.onName} /></label>
        <label>${t("spaces.field.id")}<input class="input" dir="ltr" required pattern="[a-z0-9][a-z0-9\\-]{0,39}" spellcheck="false" value=${id} onInput=${this.onId} /></label>`;
  }
  templateForm() {
    const { name, id, description, template, templates, error, busy } = this.state;
    return html`<form class="setup" onSubmit=${this.onCreate}>
        <h2>${t("spaces.new")}</h2>
        ${this.identity()}
        <label>${t("spaces.field.description")}<input class="input" dir="auto" maxlength="500" value=${description} onInput=${this.onDescription} /></label>
        <label>${t("spaces.field.template")}<select class="select" value=${template} onChange=${this.onTemplate}>${(templates.length ? templates : [{ id: "blank", name: "blank", description: "" }]).map((x) => html`<option key=${x.id} value=${x.id}>${x.name}</option>`)}</select></label>
        ${error ? html`<p class="error" role="alert">${error}</p>` : null}
        <div class="setup-actions">
          <button type="button" class="btn btn-ghost" onClick=${this.props.onClose}>${t("spaces.close")}</button>
          <button type="submit" class="btn btn-primary" disabled=${busy || !name.trim() || !id}>${t("spaces.create")}</button>
        </div>
      </form>`;
  }
  describeForm() {
    const { name, id, wizDescription, wizModel, models, error, busy } = this.state;
    return html`<form class="setup" onSubmit=${this.onPropose}>
        <h2>${t("spaces.new")}</h2>
        ${this.identity()}
        <label>${t("spaces.wizard.description")}<textarea class="textarea" dir="auto" required rows="6" maxlength="4000" value=${wizDescription} onInput=${this.onWizDescription}></textarea></label>
        <p class="muted">${t("spaces.wizard.descriptionHint")}</p>
        <label>${t("spaces.wizard.model")}<select class="select" dir="ltr" value=${wizModel} onChange=${this.onWizModel}>${models.map((m) => html`<option key=${m} value=${m}>${m}</option>`)}</select></label>
        ${busy ? html`<p class="loading" role="status">${t("spaces.wizard.working")}</p>` : null}
        ${error ? html`<p class="error" role="alert">${error}</p>` : null}
        <div class="setup-actions">
          <button type="button" class="btn btn-ghost" onClick=${this.props.onClose}>${t("spaces.close")}</button>
          <button type="submit" class="btn btn-primary" disabled=${busy || !name.trim() || !id || !wizDescription.trim() || !wizModel}>${t("spaces.wizard.propose")}</button>
        </div>
      </form>`;
  }
  /** The architect's proposal: everything is text; the files are editable. */
  proposalView() {
    const { proposal: p, edited, error, busy } = this.state;
    if (!p) return null;
    return html`<div class="setup">
        <h2>${t("spaces.wizard.summary")}</h2>
        <p dir="auto">${p.summary}</p>
        ${p.assumptions.length ? html`<h3>${t("spaces.wizard.assumptions")}</h3><ul class="plain">${p.assumptions.map((a, i) => html`<li key=${i} dir="auto">${a}</li>`)}</ul>` : null}
        <h3>${t("spaces.wizard.tools")}</h3>
        <ul class="plain">${p.tools.map((r) => html`<li key=${r.agent}><b dir="ltr">${r.agent}</b>: <span dir="ltr">${r.tools.length ? r.tools.join(", ") : "-"}</span></li>`)}</ul>
        <p class="muted">${t("spaces.wizard.toolsNote")}</p>
        ${p.errors.length ? html`<h3>${t("spaces.wizard.errors")}</h3><ul class="plain error" role="alert">${p.errors.map((x, i) => html`<li key=${i} dir="auto">${x}</li>`)}</ul>` : null}
        ${p.warnings.length ? html`<h3>${t("spaces.wizard.warnings")}</h3><ul class="plain muted">${p.warnings.map((x, i) => html`<li key=${i} dir="auto">${x}</li>`)}</ul>` : null}
        <h3>${t("spaces.wizard.files")}</h3>
        ${p.files.map((f) => html`<label key=${f.path} dir="ltr">${f.path}<textarea class="textarea" dir="ltr" spellcheck="false" rows="10" value=${f.text} onInput=${(/** @type {Event} */ e) => this.onFile(f.path, /** @type {HTMLTextAreaElement} */ (e.target).value)}></textarea></label>`)}
        ${p.cost ? html`<p class="muted" dir="ltr">${t("spaces.wizard.cost", { cost: p.cost })}</p>` : null}
        ${error ? html`<p class="error" role="alert">${error}</p>` : null}
        <div class="setup-actions">
          <button type="button" class="btn btn-ghost" onClick=${this.onBack}>${t("spaces.wizard.again")}</button>
          <button type="button" class="btn btn-primary" disabled=${busy || (!p.canCreate && !edited)} onClick=${this.onCreateFiles}>${t("spaces.wizard.create")}</button>
        </div>
      </div>`;
  }
  render() {
    const { mode, proposal } = this.state;
    const modes = /** @type {const} */ ([["template", t("spaces.mode.template")], ["describe", t("spaces.mode.describe")]]);
    return html`<${Dialog} open=${this.props.open} label=${t("spaces.new")} onClose=${this.props.onClose}>
      <div class="tabs" role="group" aria-label=${t("spaces.new")}>${modes.map(([k, label]) => html`<button key=${k} type="button" class="btn btn-ghost" aria-pressed=${String(mode === k)} onClick=${() => this.setState({ mode: k, error: "" })}>${label}</button>`)}</div>
      <p><button type="button" class="btn btn-ghost" disabled=${this.state.busy} onClick=${this.onBuilder}>${t("spaces.builder")}</button> <span class="muted">${t("spaces.builderHint")}</span></p>
      ${mode === "template" ? this.templateForm() : proposal ? this.proposalView() : this.describeForm()}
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
