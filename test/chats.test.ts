import { test, expect } from "vitest";
import { openDb } from "../src/db.ts";
import { ChatStore, type Part } from "../src/chats.ts";
import { redactCount } from "../src/redact.ts";
import { threadMessages, THREAD_BYTES } from "../src/dashboard/chat.ts";

const store = () => {
  const db = openDb(":memory:");
  return { db, chats: new ChatStore(db, (t) => redactCount(t)) };
};
const at = (n: number) => `2026-12-14T10:00:0${n}.000Z`;
const text = (t: string): Part[] => [{ type: "text", text: t }];
const msg = (chatId: string, parentId: string | null, role: "user" | "assistant", parts: Part[]) =>
  ({ chat_id: chatId, parent_id: parentId, role, parts, request_id: null, model: null, status: "done" as const });

test("migration 9 creates chats and chat_messages", () => {
  const { db } = store();
  expect(db.prepare("select max(version) as v from schema_version").get()).toEqual({ v: 9 });
  const names = (db.prepare("select name from sqlite_master where type = 'table' and name like 'chat%'").all() as { name: string }[]).map((r) => r.name).sort();
  expect(names).toEqual(["chat_messages", "chats"]);
});

test("add masks text parts, counts them, and leaves image parts untouched", () => {
  const { chats } = store();
  chats.ensure("chat-0001", "cv_1", "m", at(0));
  const image = "data:image/png;base64,c2stYW50LWFwaTAzLQ==";
  const m = chats.add(msg("chat-0001", null, "user", [{ type: "text", text: "key sk-ant-api03-" + "a".repeat(90) }, { type: "image", data_url: image }]), at(1));
  expect(m.redact_count).toBe(1);
  const stored = chats.message(m.id)!;
  expect(JSON.stringify(stored.parts)).not.toContain("sk-ant-");
  expect(stored.parts[1]).toEqual({ type: "image", data_url: image });
});

test("branch walks root to leaf and ignores siblings", () => {
  const { chats } = store();
  chats.ensure("chat-0001", "cv_1", "m", at(0));
  const u1 = chats.add(msg("chat-0001", null, "user", text("hi")), at(1));
  const a1 = chats.add(msg("chat-0001", u1.id, "assistant", text("hello")), at(2));
  chats.add(msg("chat-0001", u1.id, "assistant", text("hello again")), at(3));
  const u2 = chats.add(msg("chat-0001", a1.id, "user", text("more")), at(4));
  expect(chats.branch(u2.id).map((m) => m.id)).toEqual([u1.id, a1.id, u2.id]);
  expect(chats.open("chat-0001")!.messages).toHaveLength(4);
});

test("remove hides a chat from open and list", () => {
  const { chats } = store();
  chats.ensure("chat-0001", "cv_1", "m", at(0));
  expect(chats.remove("chat-0001", at(1))).toBe(true);
  expect(chats.open("chat-0001")).toBeUndefined();
  expect(chats.list({ limit: 10 }).items).toEqual([]);
  expect(chats.remove("nope-0000", at(1))).toBe(false);
});

test("list pages by updated_at and searches titles literally", () => {
  const { chats } = store();
  chats.ensure("chat-0001", "cv_1", "m", at(1));
  chats.ensure("chat-0002", "cv_2", "m", at(2));
  chats.ensure("chat-0003", "cv_3", "m", at(3));
  chats.rename("chat-0001", "שלום עולם");
  chats.rename("chat-0002", "50% off");
  chats.rename("chat-0003", "500 items");
  const first = chats.list({ limit: 2 });
  expect(first.items.map((c) => c.id)).toEqual(["chat-0003", "chat-0002"]);
  expect(first.next_cursor).not.toBeNull();
  const second = chats.list({ limit: 2, cursor: first.next_cursor! });
  expect(second.items.map((c) => c.id)).toEqual(["chat-0001"]);
  expect(second.next_cursor).toBeNull();
  expect(chats.list({ q: "שלום", limit: 10 }).items.map((c) => c.id)).toEqual(["chat-0001"]);
  expect(chats.list({ q: "50%", limit: 10 }).items.map((c) => c.id)).toEqual(["chat-0002"]);
});

test("setTitleIfEmpty keeps an existing title", () => {
  const { chats } = store();
  chats.ensure("chat-0001", "cv_1", "m", at(0));
  chats.setTitleIfEmpty("chat-0001", "first");
  chats.setTitleIfEmpty("chat-0001", "second");
  expect(chats.open("chat-0001")!.chat.title).toBe("first");
});

test("threadMessages keeps the newest messages within THREAD_BYTES and 400 messages, always the new one", () => {
  const img = (i: number): Part => ({ type: "image", data_url: `data:image/png;base64,${String(i).repeat(6_000_000)}` });
  const branch = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `m${i}`, chat_id: "c", parent_id: null, role: i % 2 ? "user" : "assistant", parts: i % 2 ? [img(i)] : text(`r${i}`), redact_count: 0, request_id: null, model: null, status: "done", created_at: "" }) as const);
  const out = threadMessages([...branch], [img(7)]);
  expect(JSON.stringify(out).length).toBeLessThanOrEqual(THREAD_BYTES);
  expect(out.length).toBeLessThan(7); // the oldest images dropped
  expect(JSON.stringify(out.at(-1))).toContain("7777"); // the new message is always sent
  const many = Array.from({ length: 450 }, (_, i) => ({ ...branch[0]!, id: `x${i}`, parts: text(`t${i}`) }));
  expect(threadMessages(many, text("new"))).toHaveLength(400);
});

test("threadMessages leaves tool parts out: the reply text carries what the tools taught", () => {
  const tool = { type: "tool" as const, id: "c1", name: "search_web", args: "{}", ok: true, summary: "2 results", ms: 5 };
  const branch = [
    { id: "m1", chat_id: "c", parent_id: null, role: "user" as const, parts: [{ type: "text" as const, text: "q" }], redact_count: 0, request_id: null, model: null, status: "done" as const, created_at: "t" },
    { id: "m2", chat_id: "c", parent_id: "m1", role: "assistant" as const, parts: [tool, { type: "text" as const, text: "a [1]" }], redact_count: 0, request_id: "r", model: "m", status: "done" as const, created_at: "t" },
    { id: "m3", chat_id: "c", parent_id: "m2", role: "assistant" as const, parts: [tool], redact_count: 0, request_id: "r", model: "m", status: "stopped" as const, created_at: "t" },
  ];
  expect(threadMessages(branch, [{ type: "text", text: "more" }])).toEqual([
    { role: "user", content: "q" },
    { role: "assistant", content: "a [1]" },
    { role: "user", content: "more" },
  ]);
});
