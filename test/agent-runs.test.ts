import { test, expect } from "vitest";
import { openDb } from "../src/store/db.ts";
import { AgentRunStore } from "../src/app/agent-runs.ts";

const setup = () => {
  const db = openDb(":memory:");
  db.prepare("insert into chats(id, conversation_id, title, created_at, updated_at) values ('chat-1', 'cv_1', 't', 'now', 'now')").run();
  const store = new AgentRunStore(db, (t) => t.replaceAll("sk-secret-123", "[masked]"));
  store.begin({ id: "ar_1", chatId: "chat-1", agent: "claude-code", project: "commons", model: "sonnet" });
  return { db, store };
};

test("schema 18: agent_runs and agent_events exist", () => {
  const { db } = setup();
  expect((db.prepare("select max(version) v from schema_version").get() as { v: number }).v).toBe(20); // 18 made them; 19 and 20 are memory scopes'
});

test("an event is stored once per seq; lastSeq and events read back in order", () => {
  const { store } = setup();
  expect(store.event("ar_1", { seq: 1, type: "started", branch: "agent/claude-code/chat-1" })).toBe(true);
  expect(store.event("ar_1", { seq: 2, type: "step", text: "hi" })).toBe(true);
  expect(store.event("ar_1", { seq: 2, type: "step", text: "again" })).toBe(false);
  expect(store.lastSeq("ar_1")).toBe(2);
  expect(store.events("chat-1").map((e) => [e.seq, e.type])).toEqual([[1, "started"], [2, "step"]]);
  expect(store.open()).toEqual([{ id: "ar_1", chatId: "chat-1" }]);
});

test("finish writes the done fields and closes the run", () => {
  const { db, store } = setup();
  store.event("ar_1", { seq: 1, type: "started", branch: "agent/claude-code/chat-1" });
  store.event("ar_1", { seq: 2, type: "changed", files: [{ path: "a", added: 1, removed: 0 }, { path: "b", added: 2, removed: 1 }] });
  store.finish("ar_1", { seq: 3, type: "done", outcome: "success", summary: "ok", duration_ms: 1200, turns: 4, usage: { input_tokens: 5 }, cost_usd: 0.02, model: "claude-sonnet" });
  const row = db.prepare("select * from agent_runs where id = 'ar_1'").get() as Record<string, unknown>;
  expect(row).toMatchObject({ status: "done", duration_ms: 1200, turns: 4, cost_usd: 0.02, files_changed: 2, summary: "ok", branch: "agent/claude-code/chat-1" });
  expect(JSON.parse(row.usage_json as string)).toEqual({ input_tokens: 5 });
  expect(store.open()).toEqual([]);
  store.finish("ar_1", { seq: 0, type: "done", outcome: "lost" });
});

test("a secret in an event text is stored masked", () => {
  const { store } = setup();
  store.event("ar_1", { seq: 1, type: "step", text: "key sk-secret-123 here" });
  expect(JSON.stringify(store.events("chat-1"))).not.toContain("sk-secret-123");
});

test("runs: the chat's finished runs with their status, times and events; a running one is left out", () => {
  const { store } = setup();
  store.event("ar_1", { seq: 1, type: "started", branch: "b" });
  store.event("ar_1", { seq: 2, type: "done", outcome: "success", summary: "ok" });
  expect(store.runs("chat-1")).toEqual([]); // still running
  store.finish("ar_1", { seq: 2, type: "done", outcome: "success", summary: "ok" });
  const [run] = store.runs("chat-1");
  expect(run).toMatchObject({ id: "ar_1", status: "done", started_at: expect.any(String), finished_at: expect.any(String) });
  expect(run!.events.map((e) => e.type)).toEqual(["started", "done"]);
});
