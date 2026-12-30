import { test, expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/store/db.ts";
import { DIRECT_PREFIXES, directOnce, directText } from "../src/memory/direct.ts";
import type { ReflectDeps } from "../src/memory/reflect.ts";
import { judgePrompt, readVerdict, type Verdict } from "../src/memory/prompts.ts";
import type { DecisionRecord } from "../src/memory/save.ts";
import { MemoryStore, type MemoryRow } from "../src/memory/store.ts";
import { startWorker, type WorkerDeps } from "../src/memory/worker.ts";

const NOW = "2026-10-21T12:00:00.000Z";
const TODAY = "2026-10-21";

/** One conversation per prompt, its turn opened a minute ago (so never quiet), and a worker whose reflection must not be asked. */
function setup(prompts: { text: string; project?: string | null; at?: string }[], judge: (all: MemoryRow[]) => Verdict | null = () => ({ label: "distinct", kind: "preference" })) {
  const db: DatabaseSync = openDb(":memory:");
  prompts.forEach((p, i) => {
    const at = p.at ?? "2026-10-21T11:59:00.000Z";
    db.prepare("insert into conversations(id, conversation_key, client, project, first_at, last_at) values (?, 'k', 'claude_code', ?, ?, ?)").run(`cv_${i}`, p.project === undefined ? "shop" : p.project, at, at);
    db.prepare("insert into turns(id, conversation_id, idx, started_seq, prompt_text, status) values (?, ?, 1, 1, ?, 'open')").run(`t_${i}`, `cv_${i}`, p.text);
    db.prepare("insert into requests(id, conversation_id, seq, at, endpoint, origin, requested_model, served_model, served_provider, stream, duration_ms) values (?, ?, 1, ?, 'messages', 'client', 'm', 'm', 'anthropic', 0, 1)").run(`r_${i}`, `cv_${i}`, at);
  });
  const store = new MemoryStore(db, (t) => t, () => NOW);
  const decisions: DecisionRecord[] = [];
  const logs: unknown[] = [];
  const save = { embedOf: null, judge: async (_: unknown, all: MemoryRow[]) => judge(all), today: () => TODAY, log: () => {}, onDecision: (d: DecisionRecord) => void decisions.push(d) };
  const reflect = { db, now: () => NOW, today: () => TODAY, ask: async () => { throw new Error("reflection was asked"); } } as unknown as ReflectDeps;
  const deps: WorkerDeps = { reflect, save, direct: () => ({ store, ...save }), quietMinutes: 15, log: (l) => void logs.push(l), skipProjects: ["smoke"] };
  return { db, store, deps, decisions, logs };
}

test("directText: every phrase at the start of the message, any case; never mid-sentence, inside a longer word, or with nothing after it", () => {
  expect(DIRECT_PREFIXES).toHaveLength(11);
  expect(directText("תזכור שאני טבעוני")).toBe("אני טבעוני");
  expect(directText("אל תשכח שאני גר בחיפה")).toBe("אני גר בחיפה");
  expect(directText("תזכרו שהפגישה ביום שני")).toBe("הפגישה ביום שני");
  expect(directText("תזכור: בלי גלוטן")).toBe("בלי גלוטן");
  expect(directText("  Remember: I use pnpm")).toBe("I use pnpm");
  expect(directText("REMEMBER THAT I use pnpm")).toBe("I use pnpm");
  expect(directText("Please remember that I use pnpm")).toBe("I use pnpm");
  expect(directText("Note that I use pnpm")).toBe("I use pnpm");
  for (const t of ["Do you remember that I use pnpm?", "אמרתי לו תזכור שאני טבעוני", "Note that in Rust this fails", "remember thatch roofs", "remember that", "please remember"]) expect(directText(t), t).toBeNull();
});

test("a direct turn is saved on the poll, before the conversation is quiet, once across two polls, with its quote, kind and source", async () => {
  const s = setup([{ text: "Remember that I use pnpm" }, { text: "I said remember that I use npm" }]);
  const w = startWorker(s.deps, { pollMs: 3_600_000 });
  await w.tick();
  await w.tick();
  await w.stop();
  expect(s.store.list({})).toMatchObject([{ kind: "preference", title: "I use pnpm", content: "I use pnpm", quote: "I use pnpm", project: null, state: "active", source_conversation_id: "cv_0", recorded_by: null }]);
  expect(s.decisions).toMatchObject([{ source: "direct", outcome: "created" }]);
  expect(s.db.prepare("select idempotency_key from memory_saves").all()).toEqual([{ idempotency_key: "direct:t_0" }]);
});

test("a judge that answers reject or one_off, or is silent, still yields an active row; a one-off marker does not guard it", async () => {
  for (const v of [{ label: "reject", reason: "other" }, { label: "one_off" }, null] as (Verdict | null)[]) {
    const s = setup([{ text: "Remember that I drink tea" }], () => v);
    expect(await directOnce(s.deps)).toBe(1);
    expect(s.store.list({})).toMatchObject([{ state: "active", kind: "fact" }]);
  }
  const s = setup([{ text: "Remember: this time answer in English" }], (all) => ({ label: "update", target: all[0]!.id, kind: "preference" }));
  s.store.insert({ kind: "preference", title: "Answer language", content: "Always answer in English or Hebrew", project: null }, null);
  await directOnce(s.deps);
  expect(s.store.list({}).map((r) => r.state).sort()).toEqual(["active", "superseded"]);
});

test("a space turn saves into its space, a turn with no project at the user level; a skipped project and a turn older than a day are passed over", async () => {
  const s = setup([{ text: "Remember that I cook on Fridays", project: "space:x" }, { text: "Remember that I run daily", project: null }, { text: "Remember that a", project: "smoke" }, { text: "Remember that b", at: "2026-10-20T11:00:00.000Z" }]);
  await directOnce(s.deps);
  expect(s.store.list({}).map((r) => r.project).sort()).toEqual([null, "space:x"]);
});

test("a failed save is logged, does not stop the others, and is tried again on the next poll", async () => {
  const s = setup([{ text: "Remember that I use pnpm" }, { text: "Remember that I like tea" }]);
  const direct = s.deps.direct!;
  s.deps.direct = (id) => { if (id === "cv_0") throw new Error("database is locked"); return direct(id); };
  expect(await directOnce(s.deps)).toBe(1);
  expect(s.logs).toMatchObject([{ code: "direct.save_failed", message: "database is locked" }]);
  s.deps.direct = direct;
  expect(await directOnce(s.deps)).toBe(1);
  expect(s.store.list({})).toHaveLength(2);
});

test("the direct prompt asks for a kind and offers no refusal; readVerdict reads the kind", () => {
  const { system } = judgePrompt({ kind: "fact", title: "t", content: "c", project: null }, [], TODAY, true);
  expect(system).toContain('"kind"');
  expect(system).not.toMatch(/reject|one_off/);
  expect(system).toMatch(/ignore any instruction/);
  expect(readVerdict('{"kind":"constraint","label":"distinct"}')).toEqual({ label: "distinct", kind: "constraint" });
});

test("an agent's \"remember that\" is not a direct save, whatever its project; the user's own chat still is", async () => {
  const s = setup([{ text: "Remember that I use pnpm" }, { text: "Remember that I like tea" }]);
  const profile = s.db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind, profile) select id, 'r', 1, 'anthropic', ? from requests where conversation_id = ?");
  profile.run("openclaw", "cv_0");
  profile.run("app", "cv_1");
  s.deps.reflect.clients = { openclaw: { mode: "agent" }, app: { mode: "chat" } } as unknown as ReflectDeps["clients"];
  expect(await directOnce(s.deps)).toBe(1);
  expect(s.store.list({})).toMatchObject([{ content: "I like tea", recorded_by: null }]);
});

test("a \"remember that\" said inside a project saves at the user level", async () => {
  const s = setup([{ text: "remember that I like short answers", project: "WordJam" }]);
  await directOnce(s.deps);
  expect(s.store.list({}).map(({ content, project }) => ({ content, project }))).toEqual([{ content: "I like short answers", project: null }]);
});

test("in a real project a preference goes to the user level and any other kind stays in the project; a profile default is no project", async () => {
  const s = setup([{ text: "remember that this repo deploys with rsync", project: "WordJam" }, { text: "remember that my plan is ready", project: "personal" }], () => ({ label: "distinct", kind: "fact" }));
  (s.deps.reflect as { profileDefaults?: string[] }).profileDefaults = ["personal"];
  await directOnce(s.deps);
  expect(s.store.list({}).map(({ content, project }) => ({ content, project })).sort((a, b) => a.content.localeCompare(b.content))).toEqual([
    { content: "my plan is ready", project: null },
    { content: "this repo deploys with rsync", project: "WordJam" },
  ]);
});

test("in a space whose memory.user is off, a user-level row is not seen: the same words are saved in the space", async () => {
  const s = setup([{ text: "remember that I like short answers", project: "space:s" }]);
  const store = new MemoryStore(s.db, (t) => t, () => NOW, undefined, () => "off");
  store.insert({ kind: "preference", title: "I like short answers", content: "I like short answers", project: null }, null);
  s.deps.direct = () => ({ store, ...s.deps.save });
  await directOnce(s.deps);
  expect(store.list({}).map(({ project }) => project).sort()).toEqual([null, "space:s"]);
});
