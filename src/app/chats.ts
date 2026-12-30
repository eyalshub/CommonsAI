import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Source } from "../research/evidence.ts";

/** One part of a chat message (spec G3, G8): text, or an image as a data URL. */
export type Part =
  | { type: "text"; text: string }
  | { type: "image"; data_url: string }
  | { type: "doc"; file_id: string } // a file attached in this chat (schema 16); its text lives in chat_files
  // a tool call the engine ran for this reply (written by the engine only; the result text is not kept, just a summary and the sources)
  | { type: "tool"; id: string; name: string; args: string; ok: boolean; summary: string; ms: number; sources?: Source[]; leads?: { url: string; title: string }[] }
  // what the reply's citations came to (src/research/verify.ts), written by the engine when it used the web; `earlier`: cited pages an earlier reply opened
  | { type: "cites"; pages: number; sites: number; earlier: Source[]; unknown: number[]; missing: { n: number[]; values: string[] }[] };
/** One @read run of the agent (schema 10). */
export type RunRow = { id: string; parent_id: string | null; request_id: string | null; status: "running" | "done" | "failed"; started_at: string; finished_at: string | null; error: string | null };
/** One task of a chat (schema 11). */
export type TaskRow = { id: string; title: string; status: "open" | "done" };
export const TASKS_MAX = 100;
/** One attached file without its text (schema 16). */
export type FileRow = { id: string; chat_id: string; name: string; kind: string; bytes: number; chars: number; pages: number | null; sha256: string; created_at: string };
export type ChatRow = { id: string; conversation_id: string; title: string | null; created_at: string; updated_at: string; last_model: string | null; space_id: string | null; project: string | null };
export type ChatMessage = {
  id: string; chat_id: string; parent_id: string | null; role: "user" | "assistant"; parts: Part[]; redact_count: number;
  request_id: string | null; model: string | null; status: "done" | "stopped" | "error"; created_at: string;
};
type MessageRow = Omit<ChatMessage, "parts"> & { parts_json: string };

const CHAT_COLS = "id, conversation_id, title, created_at, updated_at, last_model, space_id, project";
const MSG_COLS = "id, chat_id, parent_id, role, parts_json, redact_count, request_id, model, status, created_at";
const toMessage = ({ parts_json, ...r }: MessageRow): ChatMessage => ({ ...r, parts: JSON.parse(parts_json) as Part[] });

/** The Commons App chat store (schema 9). Text parts are masked before they are stored (D1); image data never passes the masker. */
export class ChatStore {
  readonly db: DatabaseSync;
  private readonly mask: (text: string) => { text: string; count: number };
  // no parameter properties: node's type stripping refuses them
  constructor(db: DatabaseSync, mask: (text: string) => { text: string; count: number }) {
    this.db = db;
    this.mask = mask;
  }

  /** Creates the chat once; every call moves `updated_at`, `last_model` and `project`. `spaceId` is written on insert only: a chat's space is fixed. */
  ensure(id: string, conversationId: string, model: string, now: string, spaceId: string | null = null, project: string | null = null): void {
    this.db
      .prepare(
        `insert into chats(id, conversation_id, created_at, updated_at, last_model, space_id, project) values (?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set updated_at = excluded.updated_at, last_model = excluded.last_model, project = excluded.project`,
      )
      .run(id, conversationId, now, now, model, spaceId, project);
  }

  /** The chat's project (schema 19), null for none, undefined when there is no such chat. */
  projectOf(chatId: string): string | null | undefined {
    const r = this.db.prepare("select project from chats where id = ?").get(chatId) as { project: string | null } | undefined;
    return r ? r.project : undefined;
  }

  /** The chat's space id, null for General, undefined when there is no such chat. */
  spaceOf(chatId: string): string | null | undefined {
    const r = this.db.prepare("select space_id from chats where id = ?").get(chatId) as { space_id: string | null } | undefined;
    return r ? r.space_id : undefined;
  }

  add(m: Omit<ChatMessage, "id" | "redact_count" | "created_at">, now: string): ChatMessage {
    let redact_count = 0;
    const parts = m.parts.map((p): Part => {
      if (p.type !== "text") return p;
      const masked = this.mask(p.text);
      redact_count += masked.count;
      return { type: "text", text: masked.text };
    });
    const msg: ChatMessage = { ...m, id: randomUUID(), parts, redact_count, created_at: now };
    this.db
      .prepare(`insert into chat_messages(${MSG_COLS}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(msg.id, msg.chat_id, msg.parent_id, msg.role, JSON.stringify(parts), redact_count, msg.request_id, msg.model, msg.status, now);
    return msg;
  }

  message(id: string): ChatMessage | undefined {
    const r = this.db.prepare(`select ${MSG_COLS} from chat_messages where id = ?`).get(id) as MessageRow | undefined;
    return r && toMessage(r);
  }

  /** The messages from the root to `messageId`, in order; [] for an unknown id. */
  branch(messageId: string): ChatMessage[] {
    const rows = this.db
      .prepare(
        `with recursive up(id, depth) as (select ?, 0 union all select m.parent_id, up.depth + 1 from chat_messages m join up on m.id = up.id where m.parent_id is not null)
         select ${MSG_COLS.split(", ").map((c) => `m.${c}`).join(", ")} from up join chat_messages m on m.id = up.id order by up.depth desc`,
      )
      .all(messageId) as MessageRow[];
    return rows.map(toMessage);
  }

  /** The chat and its whole message tree, oldest first; undefined when unknown or deleted. */
  open(chatId: string, now: string = new Date().toISOString(), runTimeoutS = 900): { chat: ChatRow; messages: ChatMessage[]; run: RunRow | null } | undefined {
    const chat = this.db.prepare(`select ${CHAT_COLS} from chats where id = ? and deleted_at is null`).get(chatId) as ChatRow | undefined;
    if (!chat) return undefined;
    const rows = this.db.prepare(`select ${MSG_COLS} from chat_messages where chat_id = ? order by created_at, rowid`).all(chatId) as MessageRow[];
    return { chat, messages: rows.map(toMessage), run: this.latestRun(chatId, now, runTimeoutS) };
  }

  /** Messages whose text contains `q` (case-folded), in live chats of `spaceId` only (null = chats outside any space), newest first; text parts only, `q` literal. */
  searchText(q: string, limit: number, spaceId: string | null): { chat_id: string; title: string | null; message_id: string; role: "user" | "assistant"; snippet: string; created_at: string }[] {
    const needle = q.toLowerCase();
    limit = Math.min(Math.max(1, Math.trunc(limit)), 20);
    // the column holds JSON, so look for q as JSON writes it, then check the real text below (a hit inside a tool or image part does not count)
    const like = `%${JSON.stringify(q).slice(1, -1).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(`select m.id, m.chat_id, c.title, m.role, m.parts_json, m.created_at from chat_messages m join chats c on c.id = m.chat_id
        where c.deleted_at is null and c.space_id is ? and m.parts_json like ? escape '\\' order by m.created_at desc, m.rowid desc`) // shortcut: scans parts_json; upgrade to FTS past ~10k messages
      .iterate(spaceId, like) as Iterable<{ id: string; chat_id: string; title: string | null; role: "user" | "assistant"; parts_json: string; created_at: string }>;
    const out: ReturnType<ChatStore["searchText"]> = [];
    for (const r of rows) {
      for (const p of JSON.parse(r.parts_json) as Part[]) {
        if (p.type !== "text") continue;
        const at = p.text.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        const from = Math.max(0, at - 80);
        const to = Math.min(p.text.length, at + needle.length + 120);
        out.push({ chat_id: r.chat_id, title: r.title, message_id: r.id, role: r.role, snippet: `${from > 0 ? "…" : ""}${p.text.slice(from, to)}${to < p.text.length ? "…" : ""}`, created_at: r.created_at });
        break;
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  /** The newest branch of a live chat of `spaceId` (null = outside any space) as plain text (images and tool parts left out), oldest first, cut to `maxChars` in all; undefined when unknown, deleted or in another space. */
  view(chatId: string, maxChars: number, spaceId: string | null): { title: string | null; messages: { role: string; text: string; created_at: string }[]; truncated: boolean } | undefined {
    const chat = this.db.prepare("select title from chats where id = ? and deleted_at is null and space_id is ?").get(chatId, spaceId) as { title: string | null } | undefined;
    if (!chat) return undefined;
    const leaf = this.db.prepare("select id from chat_messages where chat_id = ? order by created_at desc, rowid desc limit 1").get(chatId) as { id: string } | undefined;
    const messages: { role: string; text: string; created_at: string }[] = [];
    let left = maxChars;
    let truncated = false;
    for (const m of leaf ? this.branch(leaf.id).filter((x) => x.chat_id === chatId) : []) { // the walk follows parent ids: never past this chat
      const text = m.parts.filter((p): p is Extract<Part, { type: "text" }> => p.type === "text").map((p) => p.text).join("\n");
      if (!text) continue;
      if (text.length > left) {
        if (left > 0) messages.push({ role: m.role, text: text.slice(0, left), created_at: m.created_at });
        truncated = true;
        break;
      }
      messages.push({ role: m.role, text, created_at: m.created_at });
      left -= text.length;
    }
    return { title: chat.title, messages, truncated };
  }

  /** The tasks of a chat, oldest first; empty for an unknown or deleted chat. */
  tasks(chatId: string): TaskRow[] {
    if (this.state(chatId) === "deleted") return [];
    return this.db.prepare("select id, title, status from chat_tasks where chat_id = ? order by created_at, rowid").all(chatId) as TaskRow[];
  }

  /** New open tasks (titles masked). A chat that is not stored yet is fine (its first reply is still running); a deleted one or a 101st task throws. */
  addTasks(chatId: string, titles: string[], now: string): TaskRow[] {
    if (this.state(chatId) === "deleted") throw new Error("chat not found");
    const have = (this.db.prepare("select count(*) as n from chat_tasks where chat_id = ?").get(chatId) as { n: number }).n;
    if (have + titles.length > TASKS_MAX) throw new Error(`a chat holds at most ${TASKS_MAX} tasks`);
    const add = this.db.prepare("insert into chat_tasks(id, chat_id, title, status, created_at, updated_at) values (?, ?, ?, 'open', ?, ?)");
    return titles.map((t) => {
      const row: TaskRow = { id: `tk_${randomBytes(9).toString("hex").slice(0, 12)}`, title: this.mask(t).text, status: "open" };
      add.run(row.id, chatId, row.title, now, now);
      return row;
    });
  }

  /** Changes one task; undefined when the id is unknown, belongs to another chat, or the chat is deleted. */
  setTask(chatId: string, id: string, patch: { status?: "open" | "done"; title?: string }, now: string): TaskRow | undefined {
    if (this.state(chatId) === "deleted") return undefined;
    const title = patch.title === undefined ? null : this.mask(patch.title).text;
    const n = this.db.prepare("update chat_tasks set title = coalesce(?, title), status = coalesce(?, status), updated_at = ? where id = ? and chat_id = ?").run(title, patch.status ?? null, now, id, chatId).changes;
    return n ? (this.db.prepare("select id, title, status from chat_tasks where id = ?").get(id) as TaskRow) : undefined;
  }

  /** Stores an attached file's text, masked first; the same chat and sha256 return the existing row. `chars` is the masked text's length. */
  addFile(f: { chat_id: string; name: string; kind: string; bytes: number; chars: number; pages: number | null; sha256: string; text: string }, now = new Date().toISOString()): FileRow {
    const cols = "id, chat_id, name, kind, bytes, chars, pages, sha256, created_at";
    const have = this.db.prepare(`select ${cols} from chat_files where chat_id = ? and sha256 = ?`).get(f.chat_id, f.sha256) as FileRow | undefined;
    if (have) return have;
    const text = this.mask(f.text).text;
    const row: FileRow = { id: `fl_${randomBytes(9).toString("hex")}`, chat_id: f.chat_id, name: f.name, kind: f.kind, bytes: f.bytes, chars: text.length, pages: f.pages, sha256: f.sha256, created_at: now };
    this.db.prepare("insert into chat_files(id, chat_id, name, kind, bytes, chars, pages, sha256, text, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(row.id, row.chat_id, row.name, row.kind, row.bytes, row.chars, row.pages, row.sha256, text, now);
    return row;
  }

  /** A file of this chat with its text; null for an unknown id or one of another chat. */
  getFile(chatId: string, id: string): (FileRow & { text: string }) | null {
    return (this.db.prepare("select id, chat_id, name, kind, bytes, chars, pages, sha256, created_at, text from chat_files where chat_id = ? and id = ?").get(chatId, id) as (FileRow & { text: string }) | undefined) ?? null;
  }

  /** The files of a chat without their text, oldest first (the page names the doc parts from it). */
  filesList(chatId: string): FileRow[] {
    return this.db.prepare("select id, chat_id, name, kind, bytes, chars, pages, sha256, created_at from chat_files where chat_id = ? order by created_at, rowid").all(chatId) as FileRow[];
  }

  /** The files among `ids` that belong to this chat; an id of another chat is simply absent. */
  filesOf(chatId: string, ids: string[]): Map<string, { name: string; pages: number | null; text: string }> {
    const out = new Map<string, { name: string; pages: number | null; text: string }>();
    if (!ids.length) return out;
    const rows = this.db.prepare(`select id, name, pages, text from chat_files where chat_id = ? and id in (${ids.map(() => "?").join(",")})`).all(chatId, ...ids) as { id: string; name: string; pages: number | null; text: string }[];
    for (const r of rows) out.set(r.id, { name: r.name, pages: r.pages, text: r.text });
    return out;
  }

  /** Newest `updated_at` first; `q` matches title substrings literally; the cursor is `updated_at|id` of the last row. */
  list(p: { q?: string; cursor?: string; limit: number }): { items: ChatRow[]; next_cursor: string | null } {
    const where = ["deleted_at is null"];
    const args: string[] = [];
    if (p.q) {
      where.push("title like ? escape '\\'");
      args.push(`%${p.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (p.cursor) {
      const [updated, id] = p.cursor.split("|");
      where.push("(updated_at < ? or (updated_at = ? and id < ?))");
      args.push(updated ?? "", updated ?? "", id ?? "");
    }
    const rows = this.db
      .prepare(`select ${CHAT_COLS} from chats where ${where.join(" and ")} order by updated_at desc, id desc limit ?`)
      .all(...args, p.limit + 1) as ChatRow[];
    const items = rows.slice(0, p.limit);
    const last = items.at(-1);
    return { items, next_cursor: rows.length > p.limit && last ? `${last.updated_at}|${last.id}` : null };
  }

  /** Whether the chat id is free, in use, or soft-deleted (a deleted id is never reused). */
  state(id: string): "none" | "live" | "deleted" {
    const r = this.db.prepare("select deleted_at from chats where id = ?").get(id) as { deleted_at: string | null } | undefined;
    return !r ? "none" : r.deleted_at ? "deleted" : "live";
  }

  rename(id: string, title: string): boolean {
    return this.db.prepare("update chats set title = ? where id = ? and deleted_at is null").run(this.mask(title).text, id).changes > 0;
  }

  remove(id: string, now: string): boolean {
    const gone = this.db.prepare("update chats set deleted_at = ? where id = ? and deleted_at is null").run(now, id).changes > 0;
    if (gone) this.db.prepare("delete from chat_files where chat_id = ?").run(id);
    return gone;
  }

  setTitleIfEmpty(id: string, title: string): void {
    this.db.prepare("update chats set title = ? where id = ? and title is null").run(this.mask(title).text, id);
  }

  /** A new run in `running`; returns its id. */
  startRun(chatId: string, parentId: string | null, now: string): string {
    const id = randomUUID();
    this.db.prepare("insert into chat_runs(id, chat_id, parent_id, status, started_at) values (?, ?, ?, 'running', ?)").run(id, chatId, parentId, now);
    return id;
  }

  finishRun(id: string, status: "done" | "failed", error: string | null, requestId: string | null, now: string): void {
    this.db.prepare("update chat_runs set status = ?, error = ?, request_id = ?, finished_at = ? where id = ? and status = 'running'").run(status, error, requestId, now, id);
  }

  /** The newest run of a chat; a `running` one older than `timeoutS` is reported failed (read-only: a GET never writes). */
  latestRun(chatId: string, now: string, timeoutS: number): RunRow | null {
    const r = this.db.prepare("select id, parent_id, request_id, status, started_at, finished_at, error from chat_runs where chat_id = ? order by started_at desc, rowid desc limit 1").get(chatId) as RunRow | undefined;
    if (!r) return null;
    if (r.status === "running" && Date.parse(now) - Date.parse(r.started_at) > timeoutS * 1000) return { ...r, status: "failed", error: "the agent did not finish in time" };
    return r;
  }

  /** Marks every `running` run started at or before `now - timeoutS` failed; serve start passes 0 (nothing survives a restart). Returns how many. */
  reapRuns(now: string, timeoutS: number): number {
    const cutoff = new Date(Date.parse(now) - timeoutS * 1000).toISOString();
    return Number(this.db.prepare("update chat_runs set status = 'failed', error = ?, finished_at = ? where status = 'running' and started_at <= ?").run(timeoutS === 0 ? "serve restarted while the agent was working" : "the agent did not finish in time", now, cutoff).changes);
  }

  /** A run that was refused before it began: its run and user message go, and the chat too when nothing else is in it. */
  discardRun(runId: string, chatId: string, userMessageId: string | null): void {
    this.db.prepare("delete from chat_runs where id = ?").run(runId);
    if (userMessageId) this.db.prepare("delete from chat_messages where id = ?").run(userMessageId);
    this.db.prepare("delete from chats where id = ? and not exists (select 1 from chat_messages where chat_id = ?) and not exists (select 1 from chat_runs where chat_id = ?)").run(chatId, chatId, chatId);
    this.db.prepare("delete from chat_files where chat_id = ? and not exists (select 1 from chats where id = ?)").run(chatId, chatId);
  }
}
