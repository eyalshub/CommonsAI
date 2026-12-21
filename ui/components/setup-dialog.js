// @ts-check
// First run (no provider key): pick a provider, paste a key, Test & Save; or Skip to use a local Ollama. The key goes to POST setup only, never into the URL or storage.
import { Component } from "../vendor/preact.module.js";
import { html } from "../lib/view.js";
import { post } from "../lib/api.js";
import { t } from "../lib/i18n.js";
import { Dialog } from "./dialog.js";

const PROVIDERS = [["openrouter", "setup.provider.openrouter"], ["anthropic", "setup.provider.anthropic"], ["openai", "setup.provider.openai"]]; // label keys, read at render

/** @extends {Component<{ open: boolean, onDone: () => void, onSkip: () => void, onClose: () => void }, { provider: string, key: string, busy: boolean, error: string }>} */
export class SetupDialog extends Component {
  /** @param {{ open: boolean, onDone: () => void, onSkip: () => void, onClose: () => void }} props */
  constructor(props) {
    super(props);
    this.state = { provider: "openrouter", key: "", busy: false, error: "" };
    this.onProvider = (/** @type {Event} */ e) => this.setState({ provider: /** @type {HTMLSelectElement} */ (e.target).value });
    this.onKey = (/** @type {Event} */ e) => this.setState({ key: /** @type {HTMLInputElement} */ (e.target).value, error: "" });
    this.onSave = async (/** @type {Event} */ e) => {
      e.preventDefault();
      this.setState({ busy: true, error: "" });
      try {
        await post("setup", { provider: this.state.provider, apiKey: this.state.key.trim(), testFirst: true });
        this.setState({ key: "", busy: false });
        this.props.onDone();
      } catch (err) {
        this.setState({ busy: false, error: err instanceof Error ? err.message : String(err) });
      }
    };
  }
  render() {
    const { provider, key, busy, error } = this.state;
    return html`<${Dialog} open=${this.props.open} label=${t("setup.title")} onClose=${this.props.onClose}>
      <form class="setup" onSubmit=${this.onSave}>
        <h2>${t("setup.title")}</h2>
        <p>${t("setup.body")}</p>
        <label>${t("setup.provider")}
          <select class="select" value=${provider} onChange=${this.onProvider}>${PROVIDERS.map(([p, label]) => html`<option key=${p} value=${p}>${t(label)}</option>`)}</select>
        </label>
        <label>${t("setup.key")}
          <input class="input" type="password" dir="ltr" autocomplete="off" spellcheck="false" required value=${key} onInput=${this.onKey} />
        </label>
        ${error ? html`<p class="error" role="alert">${error}</p>` : null}
        <div class="setup-actions">
          <button type="submit" class="btn btn-primary" disabled=${busy || !key.trim()}>${busy ? t("setup.testing") : t("setup.save")}</button>
          <button type="button" class="btn btn-ghost" onClick=${this.props.onSkip}>${t("setup.skip")}</button>
        </div>
      </form>
    <//>`;
  }
}
