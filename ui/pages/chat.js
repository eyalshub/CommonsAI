// @ts-check
// Chat: what can I ask the models through Commons, and what did Commons do with each reply? A thread over POST chat (SSE), each reply
// with its footer of Commons facts and "Open record". Rule 4 exception: the reply streams instead of Load polling.
// The thread lives at module level (this tab only): the page remounts on every hash change, and a stream keeps running while another
// page is shown. `#/chat?new=1` clears it; `#/chat?model=<name>` (the palette) sets the model; both are then dropped from the hash.
import { Component } from "../vendor/preact.module.js";
import { html } from "../lib/view.js";
import { get, post, postStream, uploadFile } from "../lib/api.js";
import { Dialog } from "../components/dialog.js";
import { History } from "../components/history.js";
import { t } from "../lib/i18n.js";
import { link, route } from "../lib/url.js";
import { readEvents } from "../lib/chat/sse.js";
import { emptyReply, failReply, reduceReply, stopReply } from "../lib/chat/reducer.js";
import { Copy, renderMarkdown } from "../lib/chat/markdown.js";
import { leafFrom } from "../lib/chat/tree.js";
import { IMAGES_MAX, readImage, safeImage } from "../lib/chat/image.js";
import { DOC_MAX, docAccept, docChips, docChipView, isDocFile } from "../lib/chat/doc.js";
import { chatsChanged } from "../lib/chat/history.js";
import { diffHunks, lineDiff } from "../lib/chat/diff.js";
import { agentReplies, agentStatus, appWarning, citeNotes, displayPath, durationText, footerModel, httpHref, langOf, newChatId, replyText, runView, searchWarning, servedModel, stopKey, stopKind, toolsFor, toolSummary } from "../lib/chat/view.js";

/** @typedef {import("../lib/chat/view.js").Msg} Msg */
/** @typedef {import("../lib/chat/reducer.js").Reply} Reply */
/** @typedef {{ type: "image", data_url: string }} ImagePart */
/** @typedef {{ type: "doc", file_id: string }} DocPart */
/** @typedef {{ type: "text", text: string } | ImagePart | DocPart} SentPart */

export const FLAG_LABELS = ["bad_answer", "wrong_model", "slow", "too_expensive", "good_example", "other"];

const PICKED_MAX = 10; // the server takes 12 tools a message (`src/app/chat.ts`); Search is two of them
const SEARCH_KEY = "commons.search"; // Search outlives a reload, like the rail's labels
const savedSearch = () => { try { return localStorage.getItem(SEARCH_KEY) === "1"; } catch { return false; } };
const toggleSearch = () => {
  thread.search = !thread.search;
  try { localStorage.setItem(SEARCH_KEY, thread.search ? "1" : "0"); } catch { /* storage blocked: lasts for this page */ }
  notify();
};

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
  /** @type {Map<string, Reply>} replies of coding agent runs rebuilt from their stored events, by stored message id (`facts` wins) */ agentReplies: new Map(),
  /** @type {{ id: string, text: string } | null} the user message being edited */ editing: null,
  /** @type {{ id: string, title: string }[]} the memories saved from this chat */ mems: [],
  /** @type {{ id: string, title: string, status: string }[]} the tasks the model keeps for this chat */ tasks: [],
  /** @type {ImagePart[]} the images of the message being written */ images: [],
  /** @type {string} why the last picked or pasted file was refused */ imageError: "",
  /** @type {import("../lib/chat/doc.js").DocEntry[]} the documents of the message being written, uploaded as they are picked */ docs: [],
  /** @type {Map<string, string>} file names by file id, for the messages of this chat */ fileNames: new Map(),
  /** @type {import("../lib/chat/view.js").Run | null} the chat's newest @read run */ run: null,
  /** @type {ReturnType<typeof setTimeout> | null} the next read while an agent works */ poll: null,
  /** @type {{ requestId: string, label: string, note: string, busy: boolean, error: string } | null} the Flag dialog */ flag: null,
  /** @type {Map<string, string>} the answers sent to ask_user questions, by question id */ answered: new Map(),
  /** @type {string} the answer being typed */ askDraft: "",
  loading: false,
  /** @type {string | null} */ loadError: null,
  model: "commons-auto",
  /** Search is on for the next messages */ search: savedSearch(),
  /** @type {Set<string>} the picked tools beyond Search */ picked: new Set(),
  /** @type {{ tools: { name: string, description: string, group: string }[], web: { searxng: boolean, extract: boolean } } | null} what GET chat/tools said */ toolList: null,
  /** @type {string | null} the chat's space (Agent Spaces): chosen before the first message, then fixed; null is General */ spaceId: null,
  /** @type {{ id: string, name: string }[] | null} the spaces that load, for the picker */ spaces: null,
  /** @type {string | null} the chat's project outside a space (memory scopes): chosen before the first message, then fixed; null is none */ project: null,
  /** @type {string[] | null} the project names memory already holds (GET inbox), for the picker */ projects: null,
  /** a new project name is being typed */ newProject: false,
  /** @type {{ name: string, projects: string[], models: string[] }[] | null} the coding agents (GET agents, contract C6) */ agents: null,
  /** @type {{ name: string, project: string } | null} the coding agent this chat sends its tasks to; null is a model chat */ agent: null,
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
  const inSpace = thread.spaceId !== null;
  thread.spaceId = null;
  if (inSpace) void loadTools();
  thread.ctrl?.abort();
  if (thread.poll) clearTimeout(thread.poll);
  thread.poll = null;
  thread.run = null;
  Object.assign(thread, { chatId: id, project: null, newProject: false, docs: [], fileNames: new Map(), conversationId: "", stored: [], leaf: null, pending: null, facts: new Map(), agentReplies: new Map(), mems: [], tasks: [], editing: null, flag: null, loading: false, loadError: null, ctrl: null });
  if (id === null) Object.assign(thread, { draft: "", images: [], imageError: "" }); // docs and file names are reset above, for every chat
  caches.clear();
}

/** The Tools picker's list: the app's own, or a space's effective tools; a space that does not load offers none (the server would refuse them). */
async function loadTools() {
  const space = thread.spaceId;
  try {
    const b = await get("chat/tools", space ? { space } : {});
    if (thread.spaceId === space) thread.toolList = b;
  } catch {
    if (thread.spaceId === space && space) thread.toolList = null;
  }
  notify();
}

/** @param {string} key */
function cacheFor(key) {
  let c = caches.get(key);
  if (!c) caches.set(key, (c = new Map()));
  return c;
}

/** A reopened chat's coding agent runs: their state line and steps come back (replies with a request id are model replies; none here, no call). @param {string} chatId */
async function loadAgentRuns(chatId) {
  if (!thread.stored.some((m) => m.role === "assistant" && m.request_id === null)) return;
  try {
    const b = await get(`chat/${encodeURIComponent(chatId)}/agent-events`);
    if (thread.chatId !== chatId) return;
    thread.agentReplies = agentReplies(thread.stored, Array.isArray(b.runs) ? b.runs : []);
    notify();
  } catch {
    // the stored summary still shows
  }
}

/**
 * Reads the chat back; false when it could not, or when `turn` is not stored (a refusal stores nothing): what is shown stays.
 * Only the turn that owns the stream may replace what is shown while one runs. @param {string} chatId @param {{ ctrl: AbortController, parentId: string | null }} [turn] the turn that just ended
 */
async function refresh(chatId, turn) {
  try {
    const b = await get(`chats/${encodeURIComponent(chatId)}`);
    if (thread.chatId !== chatId || thread.ctrl !== (turn?.ctrl ?? null)) return false;
    if (turn) {
      const known = new Set(thread.stored.map((m) => m.id));
      if (!b.messages.some((/** @type {import("../lib/chat/view.js").Stored} */ m) => m.parent_id === turn.parentId && !known.has(m.id))) return false;
      thread.pending = null;
    }
    Object.assign(thread, { conversationId: b.chat.conversation_id, stored: b.messages, project: b.chat.project ?? null });
    if ((b.chat.space_id ?? null) !== thread.spaceId) {
      thread.spaceId = b.chat.space_id ?? null;
      void loadTools();
    }
    thread.leaf = leafFrom(b.messages, thread.leaf);
    for (const f of Array.isArray(b.files) ? b.files : []) thread.fileNames.set(f.id, f.name);
    thread.run = b.run ?? null;
    void loadAgentRuns(chatId);
    thread.tasks = Array.isArray(b.tasks) ? b.tasks : [];
    if (thread.poll) clearTimeout(thread.poll);
    thread.poll = null;
    if (thread.run?.status === "running") pollRun(chatId);
    chatsChanged();
    if (b.chat.title === null) setTimeout(chatsChanged, 4000); // the title comes from a side call after the reply
    void loadMemories(chatId, b.chat.conversation_id);
    return true;
  } catch {
    return false;
  }
}

/** An agent works while the tab may have been closed: reads the chat again until its run ends, never over a reply being streamed. @param {string} chatId */
function pollRun(chatId) {
  thread.poll = setTimeout(() => {
    if (busy()) return pollRun(chatId);
    void refresh(chatId).then((ok) => ok && notify(thread.run?.status === "running" ? undefined : t("chat.finished")));
  }, 5000);
}

/** The memories saved from this chat's conversation (the worker writes them after the chat goes quiet, so this is read again whenever the chat is read). @param {string} chatId @param {string} conversationId */
async function loadMemories(chatId, conversationId) {
  try {
    const b = await get("memories", { conversation: conversationId, limit: 50 });
    if (thread.chatId !== chatId) return;
    thread.mems = b.items.map((/** @type {{ id: string, title: string }} */ m) => ({ id: m.id, title: m.title }));
    notify();
  } catch {
    // the panel keeps what it had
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

/** One turn: `parts` is a new user message after `parentId`, none regenerates the reply to user message `parentId`. @param {{ parentId: string | null, parts: SentPart[] | null }} turn */
async function run({ parentId, parts }) {
  const chatId = (thread.chatId ??= newChatId());
  if (route(location.hash).id !== chatId) history.replaceState(null, "", link("chat", chatId));
  const names = toolsFor({ search: thread.search, picked: thread.picked }).filter((n) => thread.toolList?.tools.some((x) => x.name === n));
  const reply = /** @type {Msg & { role: "assistant" }} */ ({ id: `live${++seq}`, role: "assistant", reply: { ...emptyReply(), searchOn: names.includes("search_web") } });
  thread.editing = null;
  addedToday = false;
  const before = thread.leaf;
  thread.leaf = parentId;
  thread.pending = [...(parts ? [/** @type {Msg} */ ({ id: `live${++seq}`, role: "user", text: parts.map((p) => (p.type === "text" ? p.text : "")).join(""), images: parts.flatMap((p) => (p.type === "image" ? [p.data_url] : [])), docs: parts.flatMap((p) => (p.type === "doc" ? [{ name: thread.fileNames.get(p.file_id) ?? p.file_id }] : [])) })] : []), reply];
  const body = thread.agent
    ? { chat_id: chatId, model: thread.model, parent_id: parentId, parts: (parts ?? []).filter((p) => p.type === "text"), agent: thread.agent } // a coding task: text only, the agent's model
    : { chat_id: chatId, model: thread.model, parent_id: parentId, ...(parts ? { parts } : {}), ...(thread.spaceId ? { space_id: thread.spaceId } : { project: thread.project }), ...(names.length ? { tools: names } : {}) };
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
    const { status, code } = /** @type {{ status?: number, code?: string }} */ (e);
    reply.reply = ctrl.signal.aborted ? stopReply(reply.reply) : failReply(reply.reply, /** @type {Error} */ (e).message, code ?? (status ? String(status) : undefined));
  }
  if (thread.ctrl !== ctrl) return notify(); // left for another chat: say nothing about the old reply
  const r = reply.reply;
  const mid = r.done?.message_id;
  if (mid) thread.facts.set(mid, r);
  notify();
  // a stopped reply is stored when the engine notices the abort: give it a moment
  if (r.status === "stopped") await new Promise((done) => setTimeout(done, 800));
  // still busy until the store is read: a message sent before that would follow the wrong parent
  const stored = thread.ctrl === ctrl && (await refresh(chatId, { ctrl, parentId }));
  if (thread.ctrl !== ctrl) return notify();
  thread.ctrl = null;
  if (stored) caches.clear();
  else if (!parts) thread.leaf = before; // a regenerate that was not stored: the old reply is still the one to follow
  else if (r.status === "error") restoreDraft(parts);
  const err = r.parts.find((p) => p.type === "error");
  notify(r.status === "stopped" ? t("chat.stoppedLive") : err?.type === "error" ? t("chat.failed", { message: err.message }) : t("chat.finished"));
}

/** Puts a message the engine refused back in the composer, unless something new was written there. @param {SentPart[]} parts */
function restoreDraft(parts) {
  if (thread.draft || thread.images.length || thread.docs.length) return;
  thread.draft = parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  thread.images = parts.flatMap((p) => (p.type === "image" ? [p] : []));
  thread.docs = parts.flatMap((p) => (p.type === "doc" ? [{ name: thread.fileNames.get(p.file_id) ?? p.file_id, state: /** @type {const} */ ("ready"), file_id: p.file_id }] : []));
}

/** Another version of a message: follow its newest branch. @param {string | null} id */
function go(id) {
  if (!id || busy()) return;
  thread.leaf = leafFrom(thread.stored, id);
  thread.pending = null; // a refused turn left on screen belongs to the branch left
  notify();
}

/** Uploads a document to this chat now; its chip shows reading, then ready or why it was refused. @param {File} file */
async function addDoc(file) {
  const entry = /** @type {import("../lib/chat/doc.js").DocEntry} */ ({ name: file.name, state: "uploading" });
  thread.docs = [...thread.docs, entry];
  const chatId = (thread.chatId ??= newChatId());
  notify();
  try {
    const r = await uploadFile(chatId, file);
    if (thread.chatId !== chatId || !thread.docs.includes(entry)) return; // the chat changed or the chip was removed meanwhile
    Object.assign(entry, { state: "ready", file_id: r.id, name: r.name, kind: r.kind, bytes: r.bytes, chars: r.chars, pages: r.pages, tokens_est: r.tokens_est });
    thread.fileNames.set(r.id, r.name);
  } catch (e) {
    Object.assign(entry, { state: "failed", error: /** @type {{ code?: string }} */ (e).code ?? "" });
  }
  notify();
}

/** Adds picked, dropped or pasted files to the message being written: images (up to four) and documents (up to three, uploaded at once); the first refusal is shown. @param {File[]} files */
async function addImages(files) {
  thread.imageError = "";
  for (const f of files) {
    if (isDocFile(f)) {
      if (thread.docs.length >= DOC_MAX) {
        thread.imageError = t("chat.docsMax", { n: DOC_MAX });
        break;
      }
      void addDoc(f);
      continue;
    }
    if (thread.images.length >= IMAGES_MAX) {
      thread.imageError = t("chat.imagesMax", { n: IMAGES_MAX });
      break;
    }
    const r = await readImage(f);
    if (typeof r === "string") thread.imageError = r;
    else thread.images = [...thread.images, r];
  }
  notify();
}

/** The task list the model keeps for this chat, read only; text children only. @param {{ id: string, title: string, status: string }[]} tasks */
export function tasksPanel(tasks) {
  if (!tasks.length) return null;
  return html`<details class="mem-panel" open><summary>${t("chat.tasksPanel")} (${tasks.filter((x) => x.status === "done").length}/${tasks.length})</summary><ul class="task-list">${tasks.map((x) => html`<li key=${x.id} dir="auto"><span aria-hidden="true">${x.status === "done" ? "☑" : "☐"}</span> <span class=${x.status === "done" ? "task-done" : ""}>${x.title}</span></li>`)}</ul></details>`;
}

/** Sends the answer to the question the reply is waiting on; the question stays until the reply goes on. @param {string} askId @param {string} text */
async function answerAsk(askId, text) {
  const chatId = thread.chatId;
  const value = text.trim();
  if (!chatId || !value || thread.answered.has(askId)) return;
  thread.answered.set(askId, value);
  thread.askDraft = "";
  notify();
  try {
    await post("chat/answer", { chat_id: chatId, ask_id: askId, text: value });
  } catch (e) {
    thread.answered.delete(askId); // the question may have timed out or the reply ended: let the user see it and try again
    notify(/** @type {Error} */ (e).message);
  }
}

/** The question the model asked with ask_user: text only, one button per option, a box for another answer. @param {import("../lib/chat/reducer.js").Ask | null | undefined} ask */
function askCard(ask) {
  if (!ask) return null;
  const sent = thread.answered.get(ask.id);
  // the engine's own question: the address as it will be opened, and two fixed answers, no free text
  if (ask.kind === "url") {
    const label = (/** @type {string} */ o) => t(o === "allow" ? "chat.url.allow" : "chat.url.deny");
    return html`<div class="ask-card" role="group" aria-label=${t("chat.url.title")}>
      <p class="muted">${t("chat.url.title")}</p>
      <p dir="ltr" class="ask-question ask-url"><code>${ask.question}</code></p>
      ${sent !== undefined
        ? html`<p class="muted">${t("chat.ask.sent")} <span>${label(sent)}</span></p>`
        : html`<div class="ask-options">${["deny", "allow"].map((o) => html`<button key=${o} type="button" class="btn" onClick=${() => void answerAsk(ask.id, o)}>${label(o)}</button>`)}</div>`}
    </div>`;
  }
  return html`<div class="ask-card" role="group" aria-label=${t("chat.ask.title")}>
    <p class="muted">${t("chat.ask.title")}</p>
    <p dir="auto" class="ask-question">${ask.question}</p>
    ${sent !== undefined
      ? html`<p class="muted">${t("chat.ask.sent")} <span dir="auto">${sent}</span></p>`
      : html`<div class="ask-options">${ask.options.map((o) => html`<button key=${o} type="button" class="btn" dir="auto" onClick=${() => void answerAsk(ask.id, o)}>${o}</button>`)}</div>
        <input type="text" dir="auto" class="ask-input" maxlength="4000" aria-label=${t("chat.ask.placeholder")} placeholder=${t("chat.ask.placeholder")} value=${thread.askDraft}
          onInput=${(/** @type {any} */ e) => { thread.askDraft = e.currentTarget.value; }}
          onKeyDown=${(/** @type {any} */ e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); void answerAsk(ask.id, thread.askDraft); } }} />
        <button type="button" class="btn" onClick=${() => void answerAsk(ask.id, thread.askDraft)}>${t("chat.ask.send")}</button>`}
  </div>`;
}

/** Saves the Flag dialog as an annotation on the reply's request. */
async function saveFlag() {
  const f = thread.flag;
  if (!f || f.busy) return;
  f.busy = true;
  f.error = "";
  notify();
  try {
    await post("annotations", { target_kind: "request", target_id: f.requestId, label: f.label, ...(f.note.trim() ? { note: f.note.trim() } : {}) });
    thread.flag = null;
    notify(t("chat.flagged"));
  } catch (e) {
    f.busy = false;
    f.error = /** @type {Error} */ (e).message;
    notify();
  }
}

/** @param {{ n: number, m: number, prev: string | null, next: string | null }} nav */
const navView = (nav) => html`<span class="msg-nav" dir="ltr" role="group" aria-label=${t("chat.versions")}>
  <button type="button" class="btn btn-ghost msg-btn" aria-label=${t("chat.prev")} disabled=${!nav.prev || busy()} onClick=${() => go(nav.prev)}>‹</button>
  <span>${nav.n}/${nav.m}</span>
  <button type="button" class="btn btn-ghost msg-btn" aria-label=${t("chat.next")} disabled=${!nav.next || busy()} onClick=${() => go(nav.next)}>›</button>
</span>`;

/** @param {Reply} r @param {string | null | undefined} requestId the request row, for Flag */
function footer(r, requestId) {
  const f = footerModel(r);
  const model = servedModel(r);
  const text = replyText(r);
  if (!f.items.length && !f.recordHref && !text && !requestId) return null;
  return html`<p class="msg-foot">
    ${f.items.map((x, i) => html`${i ? " · " : ""}<span dir=${i === 0 && x === model ? "ltr" : "auto"}>${x}</span>`)}
    ${f.recordHref ? html`${f.items.length ? " · " : ""}<a href=${f.recordHref}>${t("chat.openRecord")}</a>` : null}
    ${text ? html`<${Copy} text=${text} label=${t("chat.copyReply")} />` : null}
    ${requestId ? html`<button type="button" class="btn btn-ghost msg-btn" onClick=${() => { thread.flag = { requestId, label: FLAG_LABELS[0] ?? "other", note: "", busy: false, error: "" }; notify(); }}>${t("chat.flag")}</button>` : null}
  </p>`;
}

/** @param {number} n */
const secretBadge = (n) => html`<p><span class="badge">${t("chat.secretHidden", { n })}</span></p>`;

/** The images of a message as thumbnails; only data:image sources are drawn. @param {string[] | undefined} urls */
const thumbs = (urls) => (urls?.some(safeImage) ? html`<div class="msg-images">${urls.filter(safeImage).map((u, i) => html`<img key=${i} class="msg-img" src=${u} alt=${t("chat.imageAlt", { n: i + 1 })} />`)}</div>` : null);

/** @typedef {{ path: string, text: string, current: string | null, expect: { mtime: number, hash: string } | null, check: { warnings: string[] } }} Proposal */

/** The proposal id in a propose_space_change summary ("proposal prop_<uuid>: <path>"), or null. @param {string | undefined} summary */
export function proposalIdOf(summary) {
  return /^proposal (prop_[0-9a-f-]{36}): /.exec(summary ?? "")?.[1] ?? null;
}

/** What a proposal changes: the differing lines and the full text folded; the text alone for a new file or a diff too large. @param {Proposal} p */
function proposalDiff(p) {
  const text = html`<pre dir="ltr"><code>${p.text}</code></pre>`;
  if (p.current === null) return html`<p class="muted">${t("chat.proposal.newFile")}</p>${text}`;
  const diff = lineDiff(p.current, p.text);
  if (!diff) return html`<p class="muted">${t("chat.proposal.tooLarge")}</p>${text}`;
  const rows = diffHunks(diff);
  return html`${rows.length
      ? html`<pre class="diff" dir="ltr">${rows.map((r) => (r.op === "-" ? html`<del>${`- ${r.line}\n`}</del>` : r.op === "+" ? html`<ins>${`+ ${r.line}\n`}</ins>` : `${r.op} ${r.line}\n`))}</pre>`
      : html`<p class="muted">${t("chat.proposal.same")}</p>`}
    <details><summary>${t("chat.proposal.full")}</summary>${text}</details>`;
}

/** A change the lead proposed to its space: its diff against the file now, and "Approve & write" (POST spaces/:id/file with the stamp the check read, so a file changed since is refused). All text children. @extends {Component<{ spaceId: string, pid: string }, { p: Proposal | null, error: string, busy: boolean, done: boolean, stale: boolean }>} */
export class ProposalCard extends Component {
  /** @param {{ spaceId: string, pid: string }} props */
  constructor(props) {
    super(props);
    this.state = { p: null, error: "", busy: false, done: false, stale: false };
    this.unmounted = false;
    this.approve = async () => {
      const p = /** @type {Proposal | null} */ (this.state.p);
      if (!p || this.state.busy) return;
      this.setState({ busy: true, error: "", stale: false });
      try {
        await post(`spaces/${encodeURIComponent(this.props.spaceId)}/file`, { path: p.path, text: p.text, expect: p.expect });
        if (!this.unmounted) this.setState({ busy: false, done: true });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!this.unmounted) this.setState({ busy: false, stale: msg.includes("space.file_changed"), error: msg.includes("space.file_changed") ? "" : msg });
      }
    };
  }
  componentDidMount() {
    get(`spaces/${encodeURIComponent(this.props.spaceId)}/proposal/${encodeURIComponent(this.props.pid)}`).then(
      (p) => !this.unmounted && this.setState({ p }),
      (e) => !this.unmounted && this.setState({ error: e instanceof Error ? e.message : String(e) }),
    );
  }
  componentWillUnmount() {
    this.unmounted = true;
  }
  render() {
    const { error, busy, done, stale } = this.state;
    const p = /** @type {Proposal | null} */ (this.state.p);
    return html`<div class="proposal-card" role="group" aria-label=${t("chat.proposal.title")}>
      <p class="muted">${t("chat.proposal.title")}${p ? html`: <code dir="ltr">${p.path}</code>` : null}</p>
      ${p?.check.warnings.map((w) => html`<p class="muted" dir="auto">${w}</p>`)}
      ${p ? proposalDiff(p) : null}
      ${error ? html`<p class="error" role="alert" dir="auto">${error}</p>` : null}
      ${stale ? html`<p class="error" role="alert">${t("spaces.changed")} ${t("chat.proposal.restale")}</p>` : null}
      ${done ? html`<p class="muted">${t("chat.proposal.written")}</p>` : p && !stale ? html`<button type="button" class="btn" disabled=${busy} onClick=${this.approve}>${t("chat.proposal.approve")}</button>` : null}
    </div>`;
  }
}

/** The proposal id in a propose_new_space summary ("new-space prop_<uuid>: <id>"), or null. @param {string | undefined} summary */
export function newSpaceIdOf(summary) {
  return /^new-space (prop_[0-9a-f-]{36}): /.exec(summary ?? "")?.[1] ?? null;
}

/** @typedef {{ id: string, files: { space_yaml: string, agents: { name: string, content: string }[], skills: { name: string, content: string }[] }, check: { warnings: string[], requestedTools: { space: string[], byAgent: Record<string, string[]> } } }} NewSpaceProposal */

/** A whole new space the architect proposed: its files, warnings and requested tools, and "Approve & create space" (POST spaces with the files, then open the space). A proposal lost to a serve restart says so. All text children. @extends {Component<{ pid: string }, { p: NewSpaceProposal | null, error: string, gone: boolean, busy: boolean }>} */
export class NewSpaceCard extends Component {
  /** @param {{ pid: string }} props */
  constructor(props) {
    super(props);
    this.state = { p: null, error: "", gone: false, busy: false };
    this.unmounted = false;
    this.approve = async () => {
      const p = /** @type {NewSpaceProposal | null} */ (this.state.p);
      if (!p || this.state.busy) return;
      this.setState({ busy: true, error: "" });
      try {
        await post("spaces", { id: p.id, files: p.files });
        if (!this.unmounted) location.hash = link("spaces", p.id);
      } catch (e) {
        if (!this.unmounted) this.setState({ busy: false, error: e instanceof Error ? e.message : String(e) });
      }
    };
  }
  componentDidMount() {
    get(`spaces/proposal/${encodeURIComponent(this.props.pid)}`).then(
      (p) => !this.unmounted && this.setState({ p }),
      (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        if (!this.unmounted) this.setState(/proposal/.test(msg) ? { gone: true } : { error: msg });
      },
    );
  }
  componentWillUnmount() {
    this.unmounted = true;
  }
  render() {
    const { error, busy, gone } = this.state;
    const p = /** @type {NewSpaceProposal | null} */ (this.state.p);
    const asked = p ? [...new Set([...p.check.requestedTools.space, ...Object.values(p.check.requestedTools.byAgent).flat()])] : [];
    const file = (/** @type {string} */ path, /** @type {string} */ text) => html`<details key=${path}><summary dir="ltr"><code>${path}</code></summary><pre dir="ltr"><code>${text}</code></pre></details>`;
    return html`<div class="proposal-card" role="group" aria-label=${t("chat.newspace.title")}>
      <p class="muted">${t("chat.newspace.title")}${p ? html`: <code dir="ltr">${p.id}</code>` : null}</p>
      ${gone ? html`<p class="error" role="alert">${t("chat.newspace.gone")}</p>` : null}
      ${p?.check.warnings.map((w) => html`<p class="muted" dir="auto">${w}</p>`)}
      ${asked.length ? html`<p class="muted">${t("chat.newspace.tools")}: <code dir="ltr">${asked.join(", ")}</code></p>` : null}
      ${p ? [file("space.yaml", p.files.space_yaml), ...p.files.agents.map((a) => file(`agents/${a.name}.md`, a.content)), ...p.files.skills.map((k) => file(`skills/${k.name}/SKILL.md`, k.content))] : null}
      ${error ? html`<p class="error" role="alert" dir="auto">${error}</p>` : null}
      ${p ? html`<button type="button" class="btn" disabled=${busy} onClick=${this.approve}>${t("chat.newspace.approve")}</button>` : null}
    </div>`;
  }
}

/** A coding agent reply's state line, ticking each second while the run streams. @extends {Component<{ reply: import("../lib/chat/reducer.js").Reply }>} */
export class AgentStatus extends Component {
  /** @type {ReturnType<typeof setInterval> | undefined} */
  timer = undefined;
  componentDidMount() { this.timer = setInterval(() => { if (this.props.reply.status === "streaming") this.forceUpdate(); }, 1000); }
  componentWillUnmount() { clearInterval(this.timer); }
  render() {
    const s = agentStatus(this.props.reply, Date.now());
    return s ? html`<p class=${`agent-status agent-${s.state}`} role="status" dir="auto">${s.text}</p>` : null;
  }
}

/** The calls of a reply: one summary line and a card per call (arguments, result summary, sources); all text children, source links http(s) only. A call still running when the reply is no longer live did not finish. @param {import("../lib/chat/reducer.js").ToolCall[]} calls @param {boolean} [live] */
export function toolCards(calls, live = true) {
  if (!calls.length) return null;
  return html`<div class="tool-cards">
    <p class="muted tool-sum">${toolSummary(calls)}</p>
    ${calls.map((c) => html`<div key=${c.id}><details class=${`tool-card${c.status === "error" || (c.status === "running" && !live) ? " tool-error" : ""}`}>
      <summary dir="ltr">${c.status === "running" ? t(live ? "chat.tool.running" : "chat.tool.stopped", { name: c.name }) : c.status === "error" ? t("chat.tool.failed", { name: c.name }) : c.name === "load_skill" ? t("chat.tool.skill", { name: String(c.summary ?? "").replace(/^skill /, "") }) : c.name}${c.label ? html` · <code>${c.label}</code>` : null}${c.summary && c.status !== "running" && c.name !== "load_skill" ? html` · <span dir="auto">${c.summary}</span>` : null}${c.ms !== undefined && c.ms >= 1000 && c.status !== "running" ? html` · <span class="muted">${durationText(c.ms)}</span>` : null}</summary>
      ${c.args ? html`<p class="muted">${t("chat.tool.args")}</p><pre dir="ltr"><code>${c.args}</code></pre>` : null}
      ${c.sources?.length ? html`<p class="muted">${t("chat.tool.sources")}</p><ol class="tool-sources">${c.sources.map((s) => html`<li key=${s.n} value=${s.n}>${httpHref(s.url) ? html`<a href=${httpHref(s.url)} target="_blank" rel="noopener noreferrer" dir="auto">${s.title}</a>` : html`<span dir="auto">${s.title}</span>`}</li>`)}</ol>` : null}
      ${c.leads?.length ? html`<p class="muted">${t("chat.tool.leads")}</p><ul class="tool-sources">${c.leads.map((s, i) => html`<li key=${i}>${httpHref(s.url) ? html`<a href=${httpHref(s.url)} target="_blank" rel="noopener noreferrer" dir="auto">${s.title}</a>` : html`<span dir="auto">${s.title}</span>`}</li>`)}</ul>` : null}
    </details>
    ${c.name === "propose_space_change" && c.status === "ok" && thread.spaceId && proposalIdOf(c.summary) ? html`<${ProposalCard} spaceId=${thread.spaceId} pid=${/** @type {string} */ (proposalIdOf(c.summary))} />` : null}
      ${c.name === "propose_new_space" && c.status === "ok" && newSpaceIdOf(c.summary) ? html`<${NewSpaceCard} pid=${/** @type {string} */ (newSpaceIdOf(c.summary))} />` : null}
    </div>`)}
  </div>`;
}

/** Money was added from a stop card; the next send forgets it. */
let addedToday = false;
/** Where each provider's credit is bought: Commons cannot buy it. */
const BILLING = [["OpenRouter", "https://openrouter.ai/settings/credits"], ["Anthropic", "https://console.anthropic.com/settings/billing"], ["OpenAI", "https://platform.openai.com/settings/organization/billing"]];

/** @param {number} usd */
async function addToday(usd) {
  try {
    await post("spend/allow", { usd });
    addedToday = true;
  } catch (e) {
    alert(/** @type {Error} */ (e).message);
  }
  notify();
}

/** Under a refused reply: what stopped it and the way on. @param {string} code @param {string} message */
function stopCard(code, message) {
  const kind = stopKind(code, message);
  if (!kind) return null;
  const why = kind === "daily" ? t("chat.stop.daily") : kind === "client" ? t("chat.stop.client") : t("chat.stop.credit");
  return html`<div class="ask-card" role="group" aria-label=${why}>
    <p dir="auto" class="ask-question">${why}</p>
    ${kind === "daily"
      ? addedToday
        ? html`<p class="muted">${t("chat.stop.added")}</p>`
        : html`<div class="ask-options">${[1, 5].map((usd) => html`<button key=${usd} type="button" class="btn" onClick=${() => void addToday(usd)}>${t("chat.stop.add", { usd })}</button>`)}</div>`
      : kind === "credit"
        ? html`<div class="ask-options">${BILLING.map(([name, url]) => html`<a key=${name} class="btn" href=${url} target="_blank" rel="noopener noreferrer">${name}</a>`)}</div>`
        : null}
  </div>`;
}

/** @param {Msg & { role: "assistant" }} m */
function replyView(m) {
  const r = m.reply;
  const streaming = r.status === "streaming";
  const hasText = r.parts.some((p) => p.type === "text" && p.text);
  const hasError = r.parts.some((p) => p.type === "error");
  return html`<article key=${m.id} class="msg msg-reply" dir="auto" lang=${langOf(replyText(r))} aria-label=${t("chat.assistant")} aria-busy=${String(streaming)}>
    ${r.agent ? html`<${AgentStatus} reply=${r} />` : null}
    ${toolCards(r.tools ?? [], streaming)}
    ${askCard(r.ask)}
    ${r.parts.map((p, i) => {
      if (p.type === "reasoning") return html`<details key=${i} class="msg-reasoning"><summary>${t("chat.reasoning")}</summary><div class="md">${renderMarkdown(p.text, cacheFor(`${m.id}:${i}`))}</div></details>`;
      if (p.type === "text") return html`<div key=${i} class="md">${renderMarkdown(p.text, cacheFor(`${m.id}:${i}`), r.sources)}</div>`;
      return html`<div key=${i}><p class="error msg-error"><strong>${t("chat.errorCode", { code: p.code })}</strong> <span dir="auto">${p.message}</span></p>${stopCard(p.code, p.message)}</div>`;
    })}
    ${streaming && !r.parts.length ? html`<p class="muted msg-wait">${t("chat.waiting")}</p>` : null}
    ${r.status === "done" && !hasText && !hasError ? html`<p class="muted">${t("chat.empty")}</p>` : null}
    ${r.status === "stopped" ? html`<p><span class="badge">${t("chat.stopped")}</span></p>` : null}
    ${streaming ? null : citeNotes(r.cites).map((x, i) => html`<p key=${`cite${i}`} class=${`cite-note ${x.warn ? "warn" : "muted"}`} dir="auto">${x.text}</p>`)}
    ${m.redact ? secretBadge(m.redact) : null}
    ${streaming ? null : footer(r, m.requestId ?? r.done?.request_id)}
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
    const kept = orig?.parts.filter((p) => p.type === "image" || p.type === "doc") ?? [];
    if ((text.trim() || kept.length) && !busy() && orig) void run({ parentId: orig.parent_id, parts: [...(text.trim() ? [{ type: /** @type {const} */ ("text"), text }] : []), ...kept] });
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
      <button type="button" class="btn btn-primary msg-btn" disabled=${busy()} onClick=${send}>${t("chat.send")}</button>
      <button type="button" class="btn btn-ghost msg-btn" onClick=${() => { thread.editing = null; notify(); }}>${t("chat.cancel")}</button>
    </div>
  </article>`;
}

/** The history column's open state after the viewport crosses 64rem: crossing into wide opens it; going narrow keeps the reader's toggle. @param {boolean} wide @param {boolean} open */
export const sideOpenAfter = (wide, open) => wide || open;

/** The thread: user messages as text, replies from their parts (exported for the XSS test). @param {Msg[]} msgs */
export function threadView(msgs) {
  return msgs.map((m) => {
    if (m.role === "assistant") return replyView(m);
    if (thread.editing?.id === m.id) return editor(m);
    return html`<article key=${m.id} class="msg msg-user" dir="auto" lang=${langOf(m.text ?? "")} aria-label=${t("chat.you")}>
      ${thumbs(m.images)}
      ${docChips(m.docs)}
      ${m.text ? html`<p>${m.text}</p>` : null}
      ${m.redact ? secretBadge(m.redact) : null}
      ${m.nav || m.canEdit
        ? html`<div class="msg-tools">
            ${m.nav ? navView(m.nav) : null}
            ${m.canEdit ? html`<button type="button" class="btn btn-ghost msg-btn" disabled=${busy()} onClick=${() => { thread.editing = { id: m.id, text: m.text }; notify(); }}>${t("chat.edit")}</button>` : null}
          </div>`
        : null}
    </article>`;
  });
}

/** @param {NonNullable<typeof thread.flag>} f */
const flagForm = (f) => html`<form onSubmit=${(/** @type {Event} */ e) => { e.preventDefault(); void saveFlag(); }}>
  <h2>${t("chat.flag")}</h2>
  <p><label>${t("chat.flagLabel")} <select class="select" value=${f.label} onChange=${(/** @type {Event} */ e) => { f.label = /** @type {HTMLSelectElement} */ (e.target).value; notify(); }}>${FLAG_LABELS.map((l) => html`<option key=${l} value=${l}>${l}</option>`)}</select></label></p>
  <p><label>${t("chat.flagNote")}<br /><textarea class="textarea" dir="auto" rows="3" maxlength="2000" value=${f.note} onInput=${(/** @type {Event} */ e) => { f.note = /** @type {HTMLTextAreaElement} */ (e.target).value; notify(); }}></textarea></label></p>
  ${f.error ? html`<p class="error" role="alert">${f.error}</p>` : null}
  <p><button type="submit" class="btn btn-primary" disabled=${f.busy}>${t("chat.flagSave")}</button> <button type="button" class="btn btn-ghost" onClick=${() => { thread.flag = null; notify(); }}>${t("chat.cancel")}</button></p>
</form>`;

/** The Space picker beside the model's: a select until the chat has a message, then its name as text (a chat's space is fixed). Hidden when there is no space and the chat is in General. */
function spaceControl() {
  if (!thread.spaces?.length && !thread.spaceId) return null;
  const name = thread.spaces?.find((s) => s.id === thread.spaceId)?.name ?? thread.spaceId ?? t("chat.space.general");
  if (thread.stored.length || thread.pending) return html`<span class="muted" dir="auto">${t("chat.space")}: ${name}</span>`;
  const pick = (/** @type {Event} */ e) => {
    thread.spaceId = /** @type {HTMLSelectElement} */ (e.target).value || null;
    thread.picked.clear();
    void loadTools();
    notify();
  };
  return html`<select class="select" dir="auto" aria-label=${t("chat.space")} value=${thread.spaceId ?? ""} onChange=${pick}>
    <option value="">${t("chat.space.general")}</option>
    ${(thread.spaces ?? []).map((s) => html`<option key=${s.id} value=${s.id}>${s.name}</option>`)}
  </select>`;
}

const NEW_PROJECT = "\u0000new"; // the "New project…" option: a value no project name holds

/** The Project picker beside the Space's: no project, the names memory holds, or a new one typed in, until the chat has a message; then its project as text (fixed, like the space), nothing when it has none. Hidden in a space, whose project is its own. Text inline: i18n.js is held by another session. */
function projectControl() {
  if (thread.spaceId) return null;
  if (thread.stored.length || thread.pending) return thread.project ? html`<span class="muted" dir="auto">Project: ${thread.project}</span>` : null;
  const set = (/** @type {string | null} */ p) => {
    Object.assign(thread, { project: p, newProject: false });
    notify();
  };
  if (thread.newProject)
    return html`<input class="select" dir="auto" aria-label="New project" placeholder="New project" maxLength="200" autoFocus
      onKeyDown=${(/** @type {KeyboardEvent} */ e) => { if (e.key === "Enter") { e.preventDefault(); /** @type {HTMLInputElement} */ (e.target).blur(); } else if (e.key === "Escape") set(thread.project); }}
      onBlur=${(/** @type {Event} */ e) => set(/** @type {HTMLInputElement} */ (e.target).value.trim() || thread.project)} />`;
  const names = [...new Set([...(thread.projects ?? []), ...(thread.project ? [thread.project] : [])])];
  const pick = (/** @type {Event} */ e) => {
    const v = /** @type {HTMLSelectElement} */ (e.target).value;
    if (v === NEW_PROJECT) {
      thread.newProject = true;
      notify();
    } else set(v || null);
  };
  return html`<select class="select" dir="auto" aria-label="Project" value=${thread.project ?? ""} onChange=${pick}>
    <option value="">No project</option>
    ${names.map((p) => html`<option key=${p} value=${p}>${p}</option>`)}
    <option value=${NEW_PROJECT}>New project…</option>
  </select>`;
}

/** The coding-agent picker (C6): "none" is a model chat; an agent and project send the chat's tasks to it. Hidden when no agent answers. */
function agentControl() {
  const ok = (thread.agents ?? []).filter((a) => a.projects);
  if (!ok.length && !thread.agent) return null;
  const pick = (/** @type {Event} */ e) => {
    const v = /** @type {HTMLSelectElement} */ (e.target).value;
    const [name, project] = v ? v.split("|") : [];
    thread.agent = name && project ? { name, project } : null;
    thread.model = thread.agent ? ok.find((a) => a.name === name)?.models[0] ?? "sonnet" : "commons-auto";
    notify();
  };
  return html`<select class="select" dir="ltr" aria-label=${t("chat.agent")} value=${thread.agent ? `${thread.agent.name}|${thread.agent.project}` : ""} onChange=${pick}>
    <option value="">${t("chat.agent.none")}</option>
    ${ok.flatMap((a) => a.projects.map((p) => html`<option key=${`${a.name}|${p}`} value=${`${a.name}|${p}`}>${a.name} · ${p}</option>`))}
  </select>`;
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
    // the history column starts open on wide screens, closed under 64rem; set once, so the reader's toggle survives re-renders
    this.sideOpen = typeof matchMedia !== "function" || matchMedia("(min-width: 64rem)").matches;
    /** @type {HTMLDetailsElement | null} */
    this.side = null;
    this.onSideRef = (/** @type {HTMLDetailsElement | null} */ el) => { this.side = el; };
    this.wideQuery = typeof matchMedia === "function" ? matchMedia("(min-width: 64rem)") : null;
    this.onWide = (/** @type {MediaQueryListEvent} */ e) => { if (this.side) this.side.open = sideOpenAfter(e.matches, this.side.open); };
    this.onRef = (/** @type {HTMLTextAreaElement | null} */ el) => { this.input = el; };
    this.onChange = (/** @type {string | undefined} */ end) => {
      if (end !== undefined) {
        this.setState({ v: this.state.v + 1, live: end, draft: thread.draft }); // a refused message came back to the draft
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
      const docs = thread.docs.flatMap((d) => (d.state === "ready" && d.file_id ? [{ type: /** @type {const} */ ("doc"), file_id: d.file_id }] : []));
      if ((!text.trim() && !thread.images.length && !docs.length) || thread.ctrl || thread.loading || thread.docs.some((d) => d.state === "uploading")) return;
      const parts = [...(text.trim() ? [{ type: /** @type {const} */ ("text"), text }] : []), ...thread.images, ...docs];
      Object.assign(thread, { draft: "", images: [], docs: [], imageError: "" });
      this.pinned = true;
      this.setState({ draft: "", live: "" });
      void run({ parentId: thread.leaf, parts });
    };
    this.onSubmit = (/** @type {Event} */ e) => {
      e.preventDefault();
      this.submit();
    };
    this.onPaste = (/** @type {ClipboardEvent} */ e) => {
      const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
      if (!files.length) return; // plain text pastes as usual
      e.preventDefault();
      void addImages(files);
    };
    this.onDragOver = (/** @type {DragEvent} */ e) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); // allow the drop
    };
    this.onDrop = (/** @type {DragEvent} */ e) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void addImages(files);
    };
    this.onPick = (/** @type {Event} */ e) => {
      const el = /** @type {HTMLInputElement} */ (e.target);
      void addImages([...(el.files ?? [])]);
      el.value = "";
    };
    this.onKey = (/** @type {KeyboardEvent} */ e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.submit();
      }
    };
    this.stop = () => {
      if (thread.agent && thread.ctrl && thread.chatId) void post("chat/agent/stop", { chat_id: thread.chatId }).catch(() => {}); // the run goes on without the page: stop it at the adapter
      thread.ctrl?.abort();
    };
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
    } else if (!id && thread.chatId && route(location.hash).state.new !== "1" && !route(location.hash).state.model) history.replaceState(null, "", link("chat", thread.chatId));
  }

  /** `new=1` and `model=` act once, then leave the hash; read from location so a stale prop never clears the thread twice. */
  applyHash() {
    const s = route(location.hash).state;
    if (s.new !== "1" && !s.model) return;
    if (s.new === "1") resetTo(null);
    if (s.model) thread.model = s.model;
    if (s.new === "1" && s.space) {
      thread.spaceId = s.space; // Builder Chat: a new chat starts in that space
      void loadTools();
    }
    history.replaceState(null, "", link("chat", thread.chatId));
    this.setState({ draft: thread.draft, model: thread.model, live: "", v: this.state.v + 1 });
    this.input?.focus();
  }

  componentDidMount() {
    this.wideQuery?.addEventListener("change", this.onWide);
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
    void loadTools(); // no list, no Search and no picker
    get("inbox").then((b) => { thread.projects = Array.isArray(b.projects) ? b.projects : []; notify(); }, () => {}); // no list: the picker offers no project and a new name
    get("spaces").then((b) => { thread.spaces = b.items.filter((/** @type {{ broken: string | null }} */ s) => !s.broken); notify(); }, () => {}); // no list, no space picker
    get("agents").then((b) => { thread.agents = b.agents; notify(); }, () => {}); // no list, no agent picker
    scrollTo(0, document.documentElement.scrollHeight);
    this.input?.focus();
  }

  componentDidUpdate() {
    this.applyHash();
    if (this.pinned) scrollTo(0, document.documentElement.scrollHeight);
  }

  componentWillUnmount() {
    this.wideQuery?.removeEventListener("change", this.onWide);
    if (listener === this.onChange) listener = null;
    removeEventListener("scroll", this.onScroll);
    if (this.frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.frame);
  }

  render() {
    const { draft, model, app, live } = this.state;
    const shown = [...displayPath(thread.stored, thread.leaf, thread.conversationId, new Map([...thread.agentReplies, ...thread.facts]), thread.fileNames), ...(thread.pending ?? [])];
    const warning = appWarning(app);
    const agent = busy() ? null : runView(thread.run, shown.at(-1)?.id ?? null, Date.now());
    const hasSearch = !!thread.toolList?.tools.some((x) => x.group === "search");
    const picker = thread.toolList?.tools.filter((x) => x.group === "tools") ?? [];
    const pickedHere = picker.filter((x) => thread.picked.has(x.name)).length; // a pick made elsewhere may not be offered in this space
    const searchWarn = searchWarning(thread.search && hasSearch, thread.toolList?.web);
    const agentModels = thread.agent ? thread.agents?.find((x) => x.name === thread.agent?.name)?.models ?? [thread.model] : null; // a coding agent offers its own models
    const choices = agentModels ?? (this.state.models.includes(model) ? this.state.models : [model, ...this.state.models]);
    // Signal Stage 2b: New chat and the chat history are a side column of this page (they left the rail); under 64rem a collapsible block above the thread
    return html`<div class="chat-layout">
      <details class="chat-side" open=${this.sideOpen} ref=${this.onSideRef}>
        <summary class="chat-side-sum">${t("chat.sideTitle")}</summary>
        <a class="btn btn-primary new-chat" href=${link("chat", null, { new: "1" })}>${t("nav.newChat")}</a>
        <${History} current=${this.props.id ?? null} />
      </details>
      <div class="chat" onKeyDown=${this.onRootKey}>
      <h1 class="sr-only">${t("page.chat")}</h1>
      ${warning ? html`<p class="warn chat-warn">${warning} <a href=${link("settings")}>${t("chat.app_fix")}</a></p>` : null}
      <div class="chat-thread">
        ${thread.loadError ? html`<p class="error">${thread.loadError} <a href=${link("chat", null, { new: "1" })}>${t("nav.newChat")}</a></p>` : null}
        ${thread.loading ? html`<p class="muted">${t("chat.loading")}</p>` : null}
        ${shown.length ? threadView(shown) : thread.loading || thread.loadError ? null : html`<p class="empty">${t("chat.start")}</p>`}
      </div>
      ${tasksPanel(thread.tasks)}
      ${thread.mems.length
        ? html`<details class="mem-panel"><summary>${t("chat.memoriesPanel")} (${thread.mems.length})</summary><ul>${thread.mems.map((m) => html`<li key=${m.id}><a href=${link("memories", m.id)} dir="auto">${m.title}</a></li>`)}</ul></details>`
        : null}
      ${searchWarn ? html`<p class="warn chat-warn">${searchWarn}</p>` : null}
      ${agent ? html`<p class=${agent.failed ? "error" : "muted"} role="status">${agent.text}</p>` : null}
      <p class="sr-only" role="status" aria-live="polite">${live}</p>
      <${Dialog} open=${!!thread.flag} label=${t("chat.flag")} onClose=${() => { thread.flag = null; notify(); }}>
        ${thread.flag ? flagForm(thread.flag) : null}
      <//>
      <form class="composer" onSubmit=${this.onSubmit} onDragOver=${this.onDragOver} onDrop=${this.onDrop}>
        <textarea ref=${this.onRef} class="textarea" dir="auto" rows="2" aria-label=${t("chat.input")} placeholder=${t("chat.placeholder")} value=${draft} onInput=${this.onInput} onKeyDown=${this.onKey} onPaste=${this.onPaste}></textarea>
        ${thread.images.length
          ? html`<div class="msg-images composer-images">${thread.images.map((im, i) => html`<span key=${i} class="thumb"><img class="msg-img" src=${im.data_url} alt=${t("chat.imageAlt", { n: i + 1 })} /><button type="button" class="btn btn-icon btn-ghost thumb-x" aria-label=${t("chat.removeImage", { n: i + 1 })} onClick=${() => { thread.images = thread.images.filter((_, j) => j !== i); notify(); }}>×</button></span>`)}</div>`
          : null}
        ${thread.docs.length ? html`<div class="composer-docs" aria-live="polite">${thread.docs.map((d) => docChipView(d, () => { thread.docs = thread.docs.filter((x) => x !== d); notify(); }))}</div>` : null}
        ${thread.imageError ? html`<p class="error" role="alert">${thread.imageError}</p>` : null}
        <div class="composer-bar">
          <label class="btn btn-ghost attach"><input type="file" class="sr-only" accept=${docAccept} multiple onChange=${this.onPick} />${t("chat.attach")}</label>
          ${hasSearch ? html`<button type="button" class="btn btn-ghost" aria-pressed=${String(thread.search)} title=${t("chat.searchTitle")} onClick=${toggleSearch}>${t("chat.search")}</button>` : thread.spaceId && thread.toolList ? html`<a class="muted" href=${link("spaces", thread.spaceId)}>${t("chat.searchNotInSpace")}</a>` : null}
          ${picker.length
            ? html`<details class="tools-picker"><summary>${t("chat.tools")}${pickedHere ? ` (${pickedHere})` : ""}</summary>
                <div class="tools-menu">${picker.map((x) => html`<label key=${x.name} title=${x.description}><input type="checkbox" checked=${thread.picked.has(x.name)} disabled=${pickedHere >= PICKED_MAX && !thread.picked.has(x.name)} onChange=${() => { thread.picked.has(x.name) ? thread.picked.delete(x.name) : thread.picked.add(x.name); notify(); }} /> <span dir="ltr">${x.name}</span></label>`)}${pickedHere >= PICKED_MAX ? html`<p class="muted" role="status">${t("chat.toolsFull", { n: PICKED_MAX })}</p>` : null}</div>
              </details>`
            : null}
          ${thread.agent ? null : spaceControl()}
          ${thread.agent ? null : projectControl()}
          ${agentControl()}
          <select class="select" dir="ltr" aria-label=${t("chat.model")} value=${agentModels ? thread.model : model} onChange=${this.onModel}>
            ${choices.map((m) => html`<option key=${m} value=${m}>${m}</option>`)}
          </select>
          ${busy()
            ? html`<button type="button" class="btn" title=${t("chat.stopTitle")} onClick=${this.stop}>${t("chat.stop")}</button>`
            : html`<button type="submit" class="btn btn-primary" disabled=${(!draft.trim() && !thread.images.length && !thread.docs.some((d) => d.state === "ready")) || thread.docs.some((d) => d.state === "uploading")}>${t("chat.send")}</button>`}
        </div>
      </form>
      </div>
    </div>`;
  }
}
