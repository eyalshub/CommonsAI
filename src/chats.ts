import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** One part of a chat message (spec G3, G8): text, or an image as a data URL. */
export type Part =
  | { type: "text"; text: string }
  | { type: "image"; data_url: string }
  // a tool call the engine ran for this reply (written by the engine only; the result text is not kept, just a summary and the sources)
  | { type: "tool"; id: string; name: string; args: string; ok: boolean; summary: string; ms: number; sources?: { n: number; url: string; title: string }[] };
export type ChatRow = { id: string; conversation_id: string; title: string | null; created_at: string; updated_at: string; last_model: string | null };
export type ChatMessage = {
  id: string; chat_id: string; parent_id: string | null; role: "user" | "assistant"; parts: Part[]; redact_count: number;
  request_id: string | null; model: string | null; status: "done" | "stopped" | "error"; created_at: string;
};
type MessageRow = Omit<ChatMessage, "parts"> & { parts_json: string };

const CHAT_COLS = "id, conversation_id, title, created_at, updated_at, last_model";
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

  /** Creates the chat once; every call moves `updated_at` and `last_model`. */
  ensure(id: string, conversationId: string, model: string, now: string): void {
    this.db
      .prepare(
        `insert into chats(id, conversation_id, created_at, updated_at, last_model) values (?, ?, ?, ?, ?)
         on conflict(id) do update set updated_at = excluded.updated_at, last_model = excluded.last_model`,
      )
      .run(id, conversationId, now, now, model);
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
  open(chatId: string): { chat: ChatRow; messages: ChatMessage[] } | undefined {
    const chat = this.db.prepare(`select ${CHAT_COLS} from chats where id = ? and deleted_at is null`).get(chatId) as ChatRow | undefined;
    if (!chat) return undefined;
    const rows = this.db.prepare(`select ${MSG_COLS} from chat_messages where chat_id = ? order by created_at, rowid`).all(chatId) as MessageRow[];
    return { chat, messages: rows.map(toMessage) };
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
    return this.db.prepare("update chats set deleted_at = ? where id = ? and deleted_at is null").run(now, id).changes > 0;
  }

  setTitleIfEmpty(id: string, title: string): void {
    this.db.prepare("update chats set title = ? where id = ? and title is null").run(this.mask(title).text, id);
  }
}
