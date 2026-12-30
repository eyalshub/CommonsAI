import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { openDb } from "../src/store/db.ts";
import { readRescope } from "../src/memory/prompts.ts";
import { applyReadmit, readmit } from "../src/memory/readmit.ts";
import { applyRescope, rescope } from "../src/memory/rescope.ts";
import { MemoryStore, type MemoryInput } from "../src/memory/store.ts";
import type { Judge } from "../src/memory/save.ts";

/** Each write one second after the last: readmit goes oldest first. */
const setup = () => {
  let n = 0;
  return new MemoryStore(openDb(":memory:") as DatabaseSync, (t) => t, () => new Date(Date.UTC(2026, 11, 1) + 1000 * n++).toISOString());
};
const put = (s: MemoryStore, content: string, extra: Partial<MemoryInput> = {}) => s.insert({ kind: "fact", title: content.split(" ")[0]!, content, project: "p1", ...extra }, null);
const byContent = (word: string): Judge => async (m) => (m.content.includes(word) ? { label: "reject", reason: "world_fact" } : { label: "distinct" });

test("readmit: the dry run lists every active row without a quote and changes nothing; apply takes out exactly the listed rejects, and admit brings one back", async () => {
  const s = setup();
  const rows = ["Water boils at 100", "Lives in Haifa", "Iron is a metal, boils late", "Has a dog"].map((c) => put(s, c));
  put(s, "Quoted boils row", { quote: "it boils" });
  const list = await readmit(s, byContent("boils"));
  expect(list.map((r) => [r.id, r.verdict, r.reason])).toEqual([[rows[0]!.id, "reject", "world_fact"], [rows[1]!.id, "keep", null], [rows[2]!.id, "reject", "world_fact"], [rows[3]!.id, "keep", null]]);
  expect(s.list({ state: "active" })).toHaveLength(5);
  expect(applyReadmit(s, list)).toEqual({ rejected: [rows[0]!.id, rows[2]!.id], skipped: [] });
  expect(s.get(rows[0]!.id)).toMatchObject({ state: "rejected", reject_reason: "world_fact" });
  expect(s.audit(rows[0]!.id).at(-1)).toMatchObject({ action: "rejected", reason: "world_fact" });
  expect(s.admit(rows[0]!.id)).toMatchObject({ state: "active", reject_reason: null });
});

test("readmit: of two duplicates one stays; a silent judge keeps; a row sees only its own project and global", async () => {
  const s = setup();
  const [a, b] = [put(s, "Lives in Haifa"), put(s, "Lives in Haifa, Israel")];
  const list = await readmit(s, async (_, near) => (near[0] ? { label: "duplicate", target: near[0].id } : { label: "distinct" }));
  expect(list.map((r) => [r.verdict, r.reason, r.target])).toEqual([["reject", "duplicate", b.id], ["keep", null, null]]);
  expect(list[0]!.id).toBe(a.id);
  expect((await readmit(s, async () => null)).map((r) => r.verdict)).toEqual(["silent", "silent"]);
  const other = put(s, "Space row here", { project: "space:x" });
  const seen: Record<string, string[]> = {};
  await readmit(s, async (m, near) => ((seen[m.content] = near.map((n) => n.id)), null));
  expect(seen["Space row here"]).toEqual([]);
  expect(seen["Lives in Haifa"]).toEqual([b.id]);
  expect(other.state).toBe("active");
});

test("applyReadmit: a row edited, removed or already out since the dry run is skipped", async () => {
  const s = setup();
  const [a, b] = [put(s, "Water boils at 100"), put(s, "Milk boils over")];
  const list = await readmit(s, byContent("boils"));
  s.remove(a.id, "test");
  expect(applyReadmit(s, [...list.slice(0, 1), { ...list[1]!, content: "another text" }])).toEqual({ rejected: [], skipped: [a.id, b.id] });
  expect(s.get(b.id)!.state).toBe("active");
});

test("rescope: a preference goes to the user level, a WordJam fact to WordJam; apply moves them and skips a row edited since (Review Focus 5)", async () => {
  const s = setup();
  const pref = put(s, "Answer in Hebrew", { kind: "preference", project: "personal" });
  const fact = put(s, "WordJam uses SQLite", { project: "personal" });
  const late = put(s, "WordJam ships Friday", { project: "personal" });
  put(s, "Elsewhere row", { project: "shop" });
  put(s, "Space row", { project: "space:x" });
  const seen: string[][] = [];
  const list = await rescope(s, async (row, projects) => (seen.push(projects), row.content.startsWith("Answer") ? { level: "user" } : { level: "project", project: "WordJam" }), ["personal"]);
  expect(list.map((r) => [r.id, r.from, r.to, r.why])).toEqual([[pref.id, "personal", null, "model"], [fact.id, "personal", "WordJam", "model"], [late.id, "personal", "WordJam", "model"]]);
  expect(seen[0]).toEqual(["shop"]);
  expect(s.get(pref.id)!.project).toBe("personal");
  s.merge(late.id, { content: "WordJam ships Monday", confidenceDelta: 0, material: true }, "test");
  expect(applyRescope(s, list, ["personal"])).toEqual({ moved: [pref.id, fact.id], skipped: [late.id] });
  expect([s.get(pref.id)!.project, s.get(fact.id)!.project, s.get(late.id)!.project]).toEqual([null, "WordJam", "personal"]);
  expect(applyRescope(s, list, ["personal"]).moved).toEqual([]); // the project changed since the list was written
});

test("rescope: a silent or unusable answer is silent, and apply moves it only once the person names a usable target", async () => {
  const s = setup();
  const rows = ["One", "Two", "Three", "Four"].map((c) => put(s, c, { project: "personal" }));
  const answers = [null, { level: "project" }, { level: "project", project: "space:x" }, { level: "project", project: "personal" }] as const;
  let n = 0;
  const list = await rescope(s, async () => answers[n++]!, ["personal"]);
  expect(list.map((r) => [r.to, r.why])).toEqual(Array(4).fill([null, "silent"]));
  expect(applyRescope(s, list, ["personal"])).toEqual({ moved: [], skipped: rows.map((r) => r.id) });
  const edited = [{ ...list[0]!, to: "shop" }, { ...list[1]!, why: "model" as const }, { ...list[2]!, to: "space:x" }, { ...list[3]!, to: "personal" }];
  expect(applyRescope(s, edited, ["personal"])).toEqual({ moved: [rows[0]!.id, rows[1]!.id], skipped: [rows[2]!.id, rows[3]!.id] });
});

test("applyRescope: a hand-typed word for the user level is skipped, never a project name", async () => {
  const s = setup();
  const rows = ["One", "Two", "Three"].map((c) => put(s, c, { project: "personal" }));
  const list = await rescope(s, async () => ({ level: "user" }), ["personal"]);
  const edited = ["User", "GLOBAL", "null"].map((to, i) => ({ ...list[i]!, to }));
  expect(applyRescope(s, edited, ["personal"])).toEqual({ moved: [], skipped: rows.map((r) => r.id) });
});

test("readRescope: the JSON answer anywhere in the text, null without a known level", () => {
  expect(readRescope('ok {"level":"project","project":"WordJam"}')).toEqual({ level: "project", project: "WordJam" });
  expect(readRescope('{"level":"user"}')).toEqual({ level: "user" });
  expect(readRescope('{"level":"here"}')).toBeNull();
});

test("rescope: a scheduled row with no live row is listed and moved; one waiting on a listed row follows it", async () => {
  const s = setup();
  const live = put(s, "Deploy day Monday", { project: "personal" });
  const next = s.schedule(live.id, { kind: "fact", title: "Deploy", content: "Deploy day Friday", project: "personal", valid_from: "2027-01-05" }, null, "conflict");
  const later = s.insert({ kind: "fact", title: "Ship", content: "Ships in March", project: "personal", valid_from: "2027-03-01" }, null, "scheduled");
  const list = await rescope(s, async () => ({ level: "project", project: "WordJam" }), ["personal"]);
  expect(list.map((r) => r.id)).toEqual([live.id, later.id]);
  expect(applyRescope(s, list, ["personal"])).toEqual({ moved: [live.id, later.id], skipped: [] });
  expect([live, next, later].map((r) => s.get(r.id)!.project)).toEqual(["WordJam", "WordJam", "WordJam"]);
});

test("applyRescope: a name with spaces around it is trimmed before it is checked and moved", async () => {
  const s = setup();
  const [a, b] = ["One", "Two"].map((c) => put(s, c, { project: "personal" }));
  const list = await rescope(s, async () => ({ level: "project", project: "WordJam" }), ["personal"]);
  expect(applyRescope(s, [{ ...list[0]!, to: "  WordJam " }, { ...list[1]!, to: " personal " }], ["personal"])).toEqual({ moved: [a!.id], skipped: [b!.id] });
  expect(s.get(a!.id)!.project).toBe("WordJam");
});
