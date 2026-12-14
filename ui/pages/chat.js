// @ts-check
// Chat: what can I ask the models through Commons, and what did Commons do with each reply? A thread over POST chat (SSE), each reply
// with its footer of Commons facts and "Open record". Rule 4 exception: the reply streams instead of Load polling.
// The thread lives at module level (this tab only): the page remounts on every hash change, and a stream keeps running while another
// page is shown. `#/chat?new=1` clears it; `#/chat?model=<name>` (the palette) sets the model; both are then dropped from the hash.
import { Component } from "../vendor/preact.module.js";
import { html } from "../lib/view.js";
import { get, postStream } from "../lib/api.js";
import { t } from "../lib/i18n.js";
import { link, route } from "../lib/url.js";
import { readEvents } from "../lib/chat/sse.js";
import { emptyReply, failReply, reduceReply, stopReply } from "../lib/chat/reducer.js";
import { Copy, renderMarkdown } from "../lib/chat/markdown.js";
import { leafFrom } from "../lib/chat/tree.js";
import { appWarning, displayPath, footerModel, newChatId, replyText, servedModel, stopKey } from "../lib/chat/view.js";

/** @typedef {import("../lib/chat/view.js").Msg} Msg */
/** @typedef {import("../lib/chat/reducer.js").Reply} Reply */

// The chat is a tree kept by the server (`GET chats/:id`): `stored` is all of it, `leaf` the end of the branch shown, `pending` the
// message(s) being streamed that the store does not have yet. After a reply ends the page reads the chat back and follows the newest branch.
const thread = {
  /** @type {string | null} null until the first send of a new chat */
  chatId: null,
  conversationId: "",
  /** @type {import("../lib/chat/view.js").Stored[]} */ stored: [],
  /** @type {string | null} */ leaf: null,
  /** @type {Msg[] | null} */ pending: null,
  /** @type {Map<string, Reply>} the footer facts of replies streamed in this tab, by stored message id */ facts: new Map(),
  /** @type {{ id: string, text: string } | null} the user message being edited */ editing: null,
  loading: false,
  /** @type {string | null} */ loadError: null,
  model: "commons-auto",
  draft: "",
  /** @type {AbortController | null} the reply being streamed */ ctrl: null,
};
/** @type {Map<string, Map<string, any>>} one markdown cache per reply part, by `<msg id>:<part index>` */
const caches = new Map();
let seq = 0;
/** @type {string[]} `commons-auto`, then the catalog; fetched once per load, again after a failure */
let models = ["commons-auto"];
let modelsLoaded = false;
/** @type {((end?: string) => void) | null} the mounted page's re-render (end: the announcement when a reply ends) */
let listener = null;
/** @param {string} [end] */
const notify = (end) => listener?.(end);
const busy = () => !!thread.ctrl;

/** Shows chat `id` (null: a fresh one); a reply streaming for the chat left is stopped. @param {string | null} id */
function resetTo(id) {
  thread.ctrl?.abort();
  Object.assign(thread, { chatId: id, conversationId: "", stored: [], leaf: null, pending: null, facts: new Map(), editing: null, loading: false, loadError: null, ctrl: null });
  if (id === null) thread.draft = "";
  caches.clear();
}

/** @param {string} key */
function cacheFor(key) {
  let c = caches.get(key);
  if (!c) caches.set(key, (c = new Map()));
  return c;
}

/** Reads the chat back; false when it could not (what is shown stays). @param {string} chatId */
async function refresh(chatId) {
  try {
    const b = await get(`chats/${encodeURIComponent(chatId)}`);
    if (thread.chatId !== chatId) return false;
    Object.assign(thread, { conversationId: b.chat.conversation_id, stored: b.messages, pending: null });
    thread.leaf = leafFrom(b.messages, thread.leaf);
    return true;
  } catch {
    return false;
  }
}

/** Opens a chat from the address. @param {string} chatId */
async function openChat(chatId) {
  thread.loading = true;
  notify();
  const ok = await refresh(chatId);
  if (thread.chatId !== chatId) return;
  thread.loading = false;
  if (ok) thread.leaf = leafFrom(thread.stored, null);
  else thread.loadError = t("chat.notFound");
  notify();
}

/** One turn: `parts` is a new user message after `parentId`, none regenerates the reply to user message `parentId`. @param {{ parentId: string | null, parts: { type: "text", text: string }[] | null }} turn */
async function run({ parentId, parts }) {
  const chatId = (thread.chatId ??= newChatId());
  if (route(location.hash).id !== chatId) history.replaceState(null, "", link("chat", chatId));
  const reply = /** @type {Msg & { role: "assistant" }} */ ({ id: `live${++seq}`, role: "assistant", reply: emptyReply() });
  thread.editing = null;
  thread.leaf = parentId;
  thread.pending = [...(parts ? [/** @type {Msg} */ ({ id: `live${++seq}`, role: "user", text: parts.map((p) => p.text).join("") })] : []), reply];
  const body = { chat_id: chatId, model: thread.model, parent_id: parentId, ...(parts ? { parts } : {}) };
  const ctrl = (thread.ctrl = new AbortController());
  notify();
  try {
    const stream = await postStream("chat", body, ctrl.signal);
    for await (const ev of readEvents(stream)) {
      if (ctrl.signal.aborted) break; // Stop: no event after it reaches the reply
      reply.reply = reduceReply(reply.reply, ev);
      notify();
    }
    if (ctrl.signal.aborted) reply.reply = stopReply(reply.reply);
    else if (reply.reply.status === "streaming") reply.reply = failReply(reply.reply, t("chat.cut"));
  } catch (e) {
    const status = /** @type {{ status?: number }} */ (e).status;
    reply.reply = ctrl.signal.aborted ? stopReply(reply.reply) : failReply(reply.reply, /** @type {Error} */ (e).message, status ? String(status) : undefined);
  }
  if (thread.ctrl === ctrl) thread.ctrl = null;
  if (thread.chatId !== chatId || !thread.pending?.includes(reply)) return notify(); // left for another chat: say nothing about the old reply
  const r = reply.reply;
  const mid = r.done?.message_id;
  if (mid) thread.facts.set(mid, r);
  notify();
  // a stopped reply is stored when the engine notices the abort: give it a moment
  if (r.status === "stopped") await new Promise((done) => setTimeout(done, 800));
  if (thread.chatId === chatId && (await refresh(chatId))) caches.clear();
  const err = r.parts.find((p) => p.type === "error");
  notify(r.status === "stopped" ? t("chat.stoppedLive") : err?.type === "error" ? t("chat.failed", { message: err.message }) : t("chat.finished"));
}

/** Another version of a message: follow its newest branch. @param {string | null} id */
function go(id) {
  if (!id || busy()) return;
  thread.leaf = leafFrom(thread.stored, id);
  notify();
}

/** @param {{ n: number, m: number, prev: string | null, next: string | null }} nav */
const navView = (nav) => html`<span class="msg-nav" dir="ltr" role="group" aria-label=${t("chat.versions")}>
  <button type="button" class="btn btn-ghost msg-btn" aria-label=${t("chat.prev")} disabled=${!nav.prev || busy()} onClick=${() => go(nav.prev)}>‹</button>
  <span>${nav.n}/${nav.m}</span>
  <button type="button" class="btn btn-ghost msg-btn" aria-label=${t("chat.next")} disabled=${!nav.next || busy()} onClick=${() => go(nav.next)}>›</button>
</span>`;

/** @param {Reply} r */
function footer(r) {
  const f = footerModel(r);
  const model = servedModel(r);
  const text = replyText(r);
  if (!f.items.length && !f.recordHref && !text) return null;
  return html`<p class="msg-foot">
    ${f.items.map((x, i) => html`${i ? " · " : ""}<span dir=${i === 0 && x === model ? "ltr" : "auto"}>${x}</span>`)}
    ${f.recordHref ? html`${f.items.length ? " · " : ""}<a href=${f.recordHref}>${t("chat.openRecord")}</a>` : null}
    ${text ? html`<${Copy} text=${text} label=${t("chat.copyReply")} />` : null}
  </p>`;
}

/** @param {Msg & { role: "assistant" }} m */
function replyView(m) {
  const r = m.reply;
  const streaming = r.status === "streaming";
  const hasText = r.parts.some((p) => p.type === "text" && p.text);
  const hasError = r.parts.some((p) => p.type === "error");
  return html`<article key=${m.id} class="msg msg-reply" dir="auto" aria-label=${t("chat.assistant")} aria-busy=${String(streaming)}>
    ${r.parts.map((p, i) => {
      if (p.type === "reasoning") return html`<details key=${i} class="msg-reasoning"><summary>${t("chat.reasoning")}</summary><div class="md">${renderMarkdown(p.text, cacheFor(`${m.id}:${i}`))}</div></details>`;
      if (p.type === "text") return html`<div key=${i} class="md">${renderMarkdown(p.text, cacheFor(`${m.id}:${i}`))}</div>`;
      return html`<p key=${i} class="error msg-error"><strong>${t("chat.errorCode", { code: p.code })}</strong> <span dir="auto">${p.message}</span></p>`;
    })}
    ${streaming && !r.parts.length ? html`<p class="muted msg-wait">${t("chat.waiting")}</p>` : null}
    ${r.status === "done" && !hasText && !hasError ? html`<p class="muted">${t("chat.empty")}</p>` : null}
    ${r.status === "stopped" ? html`<p><span class="badge">${t("chat.stopped")}</span></p>` : null}
    ${streaming ? null : footer(r)}
    ${m.nav || m.canRegen
      ? html`<div class="msg-tools">
          ${m.nav ? navView(m.nav) : null}
          ${m.canRegen ? html`<button type="button" class="btn btn-ghost msg-btn" disabled=${busy()} onClick=${() => void run({ parentId: /** @type {string} */ (m.canRegen), parts: null })}>${t("chat.regenerate")}</button>` : null}
        </div>`
      : null}
  </article>`;
}

/** The in-place editor of a user message: Enter resends it as a new version, Esc cancels. @param {Msg & { role: "user" }} m */
function editor(m) {
  const ed = /** @type {{ id: string, text: string }} */ (thread.editing);
  const send = () => {
    const text = ed.text;
    const orig = thread.stored.find((x) => x.id === m.id);
    if (text.trim() && !busy() && orig) void run({ parentId: orig.parent_id, parts: [{ type: "text", text }] });
  };
  return html`<article key=${m.id} class="msg msg-user msg-edit" aria-label=${t("chat.you")}>
    <textarea class="textarea" dir="auto" rows="3" aria-label=${t("chat.editLabel")} value=${ed.text}
      ref=${(/** @type {HTMLTextAreaElement | null} */ el) => { if (el && !el.dataset.f) { el.dataset.f = "1"; el.focus(); } }}
      onInput=${(/** @type {Event} */ e) => { ed.text = /** @type {HTMLTextAreaElement} */ (e.target).value; notify(); }}
      onKeyDown=${(/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Escape") { thread.editing = null; notify(); }
        else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); send(); }
      }}></textarea>
    <div class="msg-tools">
      <button type="button" class="btn btn-primary msg-btn" disabled=${!ed.text.trim() || busy()} onClick=${send}>${t("chat.send")}</button>
      <button type="button" class="btn btn-ghost msg-btn" onClick=${() => { thread.editing = null; notify(); }}>${t("chat.cancel")}</button>
    </div>
  </article>`;
}

/** The thread: user messages as text, replies from their parts (exported for the XSS test). @param {Msg[]} msgs */
export function threadView(msgs) {
  return msgs.map((m) => {
    if (m.role === "assistant") return replyView(m);
    if (thread.editing?.id === m.id) return editor(m);
    return html`<article key=${m.id} class="msg msg-user" dir="auto" aria-label=${t("chat.you")}>
      <p>${m.text}</p>
      ${m.nav || m.canEdit
        ? html`<div class="msg-tools">
            ${m.nav ? navView(m.nav) : null}
            ${m.canEdit ? html`<button type="button" class="btn btn-ghost msg-btn" disabled=${busy()} onClick=${() => { thread.editing = { id: m.id, text: m.text }; notify(); }}>${t("chat.edit")}</button>` : null}
          </div>`
        : null}
    </article>`;
  });
}

/** @extends {Component<import("../app.js").PageProps, { v: number, draft: string, model: string, models: string[], app: import("../lib/chat/view.js").AppState | null, live: string }>} */
export class Chat extends Component {
  /** @param {import("../app.js").PageProps} props */
  constructor(props) {
    super(props);
    this.state = { v: 0, draft: thread.draft, model: thread.model, models, app: null, live: "" };
    /** @type {HTMLTextAreaElement | null} */
    this.input = null;
    this.frame = 0;
    this.pinned = true; // follow the stream until the user scrolls up
    this.onRef = (/** @type {HTMLTextAreaElement | null} */ el) => { this.input = el; };
    this.onChange = (/** @type {string | undefined} */ end) => {
      if (end !== undefined) {
        this.setState({ v: this.state.v + 1, live: end });
        // back to the composer only from nowhere or the composer: never out of the palette or a link the reader is on
        const a = document.activeElement;
        if (!a || a === document.body || a.closest?.(".composer")) this.input?.focus();
        return;
      }
      if (this.frame) return; // at most one render per frame, however many tokens arrive
      const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (/** @type {() => void} */ f) => setTimeout(f, 16);
      this.frame = Number(raf(() => {
        this.frame = 0;
        this.setState({ v: this.state.v + 1 });
      }));
    };
    this.onScroll = () => {
      const el = document.documentElement;
      this.pinned = innerHeight + scrollY >= el.scrollHeight - 48;
    };
    this.onInput = (/** @type {Event} */ e) => {
      thread.draft = /** @type {HTMLTextAreaElement} */ (e.target).value;
      this.setState({ draft: thread.draft });
    };
    this.onModel = (/** @type {Event} */ e) => {
      thread.model = /** @type {HTMLSelectElement} */ (e.target).value;
      this.setState({ model: thread.model });
    };
    this.submit = () => {
      const text = thread.draft;
      if (!text.trim() || thread.ctrl) return;
      thread.draft = "";
      this.pinned = true;
      this.setState({ draft: "", live: "" });
      void run({ parentId: thread.leaf, parts: [{ type: "text", text }] });
    };
    this.onSubmit = (/** @type {Event} */ e) => {
      e.preventDefault();
      this.submit();
    };
    this.onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.submit();
      }
    };
    this.stop = () => thread.ctrl?.abort();
    this.onRootKey = (/** @type {KeyboardEvent} */ e) => {
      if (stopKey(e) && thread.ctrl) {
        e.preventDefault();
        this.stop();
      }
    };
  }

  /** `#/chat/<id>` opens that chat (the one shown already stays); a bare `#/chat` shows the current one under its own address. */
  applyRoute() {
    const { id } = this.props;
    if (id && id !== thread.chatId) {
      resetTo(id);
      void openChat(id);
    } else if (!id && thread.chatId && route(location.hash).state.new !== "1") history.replaceState(null, "", link("chat", thread.chatId));
  }

  /** `new=1` and `model=` act once, then leave the hash; read from location so a stale prop never clears the thread twice. */
  applyHash() {
    const s = route(location.hash).state;
    if (s.new !== "1" && !s.model) return;
    if (s.new === "1") resetTo(null);
    if (s.model) thread.model = s.model;
    history.replaceState(null, "", link("chat", thread.chatId));
    this.setState({ draft: thread.draft, model: thread.model, live: "", v: this.state.v + 1 });
    this.input?.focus();
  }

  componentDidMount() {
    listener = this.onChange;
    addEventListener("scroll", this.onScroll, { passive: true });
    this.applyRoute();
    this.applyHash();
    if (!modelsLoaded) {
      modelsLoaded = true;
      get("models").then(
        (b) => {
          models = [...new Set(["commons-auto", ...(b.catalog ?? []).map((/** @type {{ name: string }} */ m) => m.name)])];
          this.setState({ models });
        },
        () => { modelsLoaded = false; },
      );
    }
    get("app").then((app) => this.setState({ app }), () => {}); // no answer, no warning: the chat still works
    scrollTo(0, document.documentElement.scrollHeight);
    this.input?.focus();
  }

  componentDidUpdate() {
    this.applyHash();
    if (this.pinned) scrollTo(0, document.documentElement.scrollHeight);
  }

  componentWillUnmount() {
    if (listener === this.onChange) listener = null;
    removeEventListener("scroll", this.onScroll);
    if (this.frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.frame);
  }

  render() {
    const { draft, model, app, live } = this.state;
    const shown = [...displayPath(thread.stored, thread.leaf, thread.conversationId, thread.facts), ...(thread.pending ?? [])];
    const warning = appWarning(app);
    const choices = this.state.models.includes(model) ? this.state.models : [model, ...this.state.models];
    return html`<div class="chat" onKeyDown=${this.onRootKey}>
      <h1 class="sr-only">${t("page.chat")}</h1>
      ${warning ? html`<p class="warn chat-warn">${warning} <a href=${link("settings")}>${t("chat.app_fix")}</a></p>` : null}
      <div class="chat-thread">
        ${thread.loadError ? html`<p class="error">${thread.loadError} <a href=${link("chat", null, { new: "1" })}>${t("nav.newChat")}</a></p>` : null}
        ${thread.loading ? html`<p class="muted">${t("chat.loading")}</p>` : null}
        ${shown.length ? threadView(shown) : thread.loading || thread.loadError ? null : html`<p class="empty">${t("chat.start")}</p>`}
      </div>
      <p class="sr-only" role="status" aria-live="polite">${live}</p>
      <form class="composer" onSubmit=${this.onSubmit}>
        <textarea ref=${this.onRef} class="textarea" dir="auto" rows="2" aria-label=${t("chat.input")} placeholder=${t("chat.placeholder")} value=${draft} onInput=${this.onInput} onKeyDown=${this.onKey}></textarea>
        <div class="composer-bar">
          <select class="select" dir="ltr" aria-label=${t("chat.model")} value=${model} onChange=${this.onModel}>
            ${choices.map((m) => html`<option key=${m} value=${m}>${m}</option>`)}
          </select>
          ${busy()
            ? html`<button type="button" class="btn" title=${t("chat.stopTitle")} onClick=${this.stop}>${t("chat.stop")}</button>`
            : html`<button type="submit" class="btn btn-primary" disabled=${!draft.trim()}>${t("chat.send")}</button>`}
        </div>
      </form>
    </div>`;
  }
}
