import { test, expect, afterEach, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 }); // the cli test spawns node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/models/catalog.ts";
import { openDb } from "../src/store/db.ts";
import { admissionCases, admissionEval, benchmarkEstimate, exportAnnotations, parseJson, recordVerdict, runEval, type EvalDeps, dryRun } from "../src/measure/eval.ts";
import type { ReflectDeps } from "../src/memory/reflect.ts";
import type { Judge } from "../src/memory/save.ts";
import type { MemoryInput } from "../src/memory/store.ts";
import { request } from "node:http";
import { MemoryStore } from "../src/memory/store.ts";
import { actionRequest } from "../ui/pages/memory.js";
import { evalMatrix } from "../ui/pages/annotations.js";
import { startCommons } from "./helpers/mock-upstream.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

type Obj = Record<string, any>;

const fixture: FixtureLine[] = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const TODAY = "2026-10-22";
const VECTOR = new Float32Array([1, 0.5, 0.25]); // the query direction: every memory below is a hit for it
// memories sit on a ring 50° from VECTOR (cosine 0.64 with it, 0.83 with each other): all above the floor, none a near-duplicate (M10 dedup)
const unit = (v: number[]) => v.map((x) => x / Math.hypot(...v));
const [U, V] = [unit([1, 0.5, 0.25]), unit([-0.5, 1, 0])];
const W = [U[1]! * V[2]! - U[2]! * V[1]!, U[2]! * V[0]! - U[0]! * V[2]!, U[0]! * V[1]! - U[1]! * V[0]!];
const ring = (i: number) => new Float32Array([0, 1, 2].map((k) => Math.cos(0.873) * U[k]! + Math.sin(0.873) * (Math.cos((i * Math.PI) / 4) * V[k]! + Math.sin((i * Math.PI) / 4) * W[k]!)));
const SEED: MemoryInput[] = [
  { kind: "fact", title: "Deploy target", content: "rsync deploys ./build/ to deploy@host:/srv/site/", project: "sync-tools" },
  { kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: null },
  { kind: "fact", title: "Elsewhere", content: "a memory of another project", project: "other" },
  { kind: "fact", title: "Gone soon", content: "deleted before the eval", project: null },
];
const SEED_VECTOR = new Map(SEED.map((m, i) => [`${m.title}\n${m.content}`, ring(i)])); // the mock embeds a seed as title, newline, content

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

/** The claude-code fixture's first two requests with memory on; eval deps whose reflection call and judge are canned. */
async function setup(judge: Judge) {
  const c = await startCommons(fixture, { memory: { enabled: true, seed: SEED, embedOf: async (text) => SEED_VECTOR.get(text) ?? VECTOR } });
  open.push(c);
  const bodies = rebuildRequests(fixture);
  for (let i = 0; i < 2; i++)
    await (await fetch(c.base + fixture[i]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
  const turnA = c.db.prepare("select id, conversation_id from requests where seq = 2").get() as Obj;
  const mem = (title: string) => (c.db.prepare("select id from memories where title = ?").get(title) as Obj).id as string;
  const reflect: ReflectDeps = {
    db: c.db, model: "claude-haiku-4-5", maxMemories: 5, today: () => TODAY, now: () => new Date().toISOString(), mask: (t) => t, failuresDir: c.trajectoriesDir, log: () => {}, withheldTools: [],
    ask: async () => ({ text: '{"memories":[{"kind":"fact","about":"user","quote":"prints the rsync command","title":"Deploy target","content":"rsync deploys the build"}]}', usage: { input: 1, output: 1, cache_read: null, cache_write: null }, model: "m", ms: 1, costUsd: null, servedProvider: "p" }),
    saveDeps: () => ({ store: c.memories, embedOf: null, judge, today: () => TODAY, log: () => {} }),
  };
  const deps: EvalDeps = {
    db: c.db, runId: c.run.id, reflect,
    context: { db: c.db, store: c.memories, embedOf: async () => VECTOR, limit: 5, budgetBytes: 32768, timeoutMs: 300, today: () => TODAY, log: () => {} },
    compare: { catalog: new Catalog(c.config), store: c.store, log: () => {} },
  };
  const annotate = (id: string, target_kind: string, target_id: string, label: string, ref_id: string | null = null, note: string | null = null) =>
    c.db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, note, created_at) values (?, ?, ?, ?, ?, ?, ?)").run(id, target_kind, target_id, label, ref_id, note, new Date().toISOString());
  return { c, deps, turnA, mem, annotate };
}

test("eval: missed_memory passes when ref_id is injected; wrong_memory_injected passes when the memory is gone; silent judge → null; compare labels null until a verdict", async () => {
  let ids: Record<string, string> = {};
  // the judge's verdict depends on which existing memory it is shown
  const judge: Judge = async (_, [existing]) => (existing!.id === ids.same ? { label: "duplicate", target: existing!.id } : existing!.id === ids.distinct ? { label: "distinct" } : null);
  const { c, deps, turnA, mem, annotate } = await setup(judge);
  const reflected = (title: string, i: number) => c.memories.insert({ kind: "fact", title, content: `${title} content`, project: "sync-tools", source_conversation_id: turnA.conversation_id }, ring(i));
  ids = { same: reflected("Judged same", 4).id, distinct: reflected("Judged distinct", 5).id, silent: reflected("Judged silent", 6).id };
  // the run that saved them: turns 1..1 of turn A's conversation
  c.db.prepare("insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, model, ms) values ('ref_1', ?, ?, 1, 1, 1, 3, 3, 0, 0, 1, 1, 'm', 1)").run(turnA.conversation_id, new Date().toISOString());
  for (const id of Object.values(ids)) c.db.prepare("insert into save_decisions(id, at, run_id, source, reflection_run_id, memory_id, outcome) values (?, ?, ?, 'reflection', 'ref_1', ?, 'created')").run(`sd_${id}`, new Date().toISOString(), c.run.id, id);
  const gone = mem("Gone soon");
  c.memories.remove(gone, "cli", "cli");
  const nothing = c.memories.insert({ kind: "fact", title: "Typed by hand", content: "no reflection run", project: null }, ring(7));

  annotate("a_missed", "request", turnA.id, "missed_memory", mem("Shell style"));
  annotate("a_missed_no", "request", turnA.id, "missed_memory", mem("Elsewhere")); // another project: never visible
  annotate("a_wrong_gone", "request", turnA.id, "wrong_memory_injected", gone);
  annotate("a_wrong_still", "request", turnA.id, "wrong_memory_injected", mem("Deploy target"));
  annotate("a_same", "memory", ids.same, "memory_wrong");
  annotate("a_distinct", "memory", ids.distinct, "memory_should_not_exist");
  annotate("a_silent", "memory", ids.silent, "memory_wrong");
  annotate("a_nrun", "memory", nothing.id, "memory_wrong");
  annotate("a_bad", "request", turnA.id, "bad_answer");
  annotate("a_good", "request", turnA.id, "good_example");

  const calls = c.mock.calls.length;
  const out = await runEval(deps, { status: "open" }, "cli");
  expect(out).toEqual({ evalRunId: expect.stringMatching(/^ev_/), cases: 10, passed: 3 });
  const res: Record<string, Obj> = Object.fromEntries((c.db.prepare("select annotation_id, passed, detail_json from eval_results where eval_run_id = ?").all(out.evalRunId) as Obj[]).map((r) => [r.annotation_id, { passed: r.passed, detail: JSON.parse(r.detail_json) }]));
  expect(Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.passed]))).toEqual({
    a_missed: 1, a_missed_no: 0, a_wrong_gone: 1, a_wrong_still: 0, a_same: 0, a_distinct: 1, a_silent: null, a_nrun: null, a_bad: null, a_good: null,
  });
  expect(res.a_missed.detail).toMatchObject({ label: "missed_memory", embedder: true, active_memories: expect.any(Number), injected: expect.arrayContaining([mem("Shell style")]) });
  expect(res.a_silent.detail).toMatchObject({ label: "memory_wrong", reflection_run_id: "ref_1", from_turn: 1, to_turn: 1, verdicts: ["silent"], reason: "the judge was silent" });
  expect(res.a_nrun.detail.reason).toMatch(/no reflection run/);
  expect(res.a_good.detail.reason).toMatch(/good_example/);
  expect(res.a_bad.detail).toMatchObject({ label: "bad_answer", models: ["claude-sonnet-4-5"], compare_group: expect.stringMatching(/^cmp_/) });
  expect(c.mock.calls.length).toBe(calls + 1); // the compare only: preview search and the dry run's reflection call are local here
  expect(c.db.prepare("select count(*) as n from memories where title = 'Deploy target'").get()).toEqual({ n: 1 }); // the dry run saved nothing

  // a person's verdict on the pending compare case
  expect(recordVerdict(c.db, out.evalRunId, "a_bad", { passed: 1, note: "better now" })).toMatchObject({ passed: 1, detail: { verdict: 1, note: "better now" } });
  expect(c.db.prepare("select cases, passed, source, run_id from eval_runs").get()).toEqual({ cases: 10, passed: 4, source: "cli", run_id: c.run.id });
  expect(() => recordVerdict(c.db, out.evalRunId, "a_none", { passed: 1 })).toThrow(/not found/);
});

test("eval --label benchmark: one call per open case per model, figures stored, passed null; wont_fix cases and an unknown model are refused before any call; the estimate sends nothing", async () => {
  const { c, deps, turnA, annotate } = await setup(async () => null);
  annotate("a_bench", "request", turnA.id, "benchmark", null, "web research");
  annotate("a_gone", "request", turnA.id, "benchmark");
  c.db.prepare("update annotations set status = 'wont_fix' where id = 'a_gone'").run();
  const before = c.mock.calls.length;
  const est = benchmarkEstimate(c.db, deps.compare.catalog);
  expect(est).toMatchObject({ cases: 1, calls: 1, skipped: 0 });
  expect(est.usd).toBeGreaterThan(0);
  expect(benchmarkEstimate(c.db, deps.compare.catalog, ["claude-haiku-4-5", "claude-sonnet-4-5"]).calls).toBe(2);
  expect(c.mock.calls.length).toBe(before);
  await expect(runEval(deps, { label: "benchmark", models: ["nope"] }, "cli")).rejects.toThrow(/not a catalog model/);
  expect(c.mock.calls.length).toBe(before);
  const outbound = { maskSecrets: true, piiDetect: false, piiMaxChars: 1000, ownSecrets: [] };
  const out = await runEval({ ...deps, compare: { ...deps.compare, outbound } }, { label: "benchmark", models: ["claude-haiku-4-5"] }, "cli");
  expect(c.db.prepare("select distinct m.outbound_masked is not null as ran from requests r join request_meta m on m.request_id = r.id where r.purpose = 'eval'").all()).toEqual([{ ran: 1 }]); // eval calls go through the outbound masker
  expect(out).toMatchObject({ cases: 1, passed: 0 });
  expect(c.mock.calls.length).toBe(before + 1);
  const row = c.db.prepare("select passed, detail_json from eval_results where eval_run_id = ?").get(out.evalRunId) as Obj;
  expect(row.passed).toBeNull();
  const d = JSON.parse(row.detail_json);
  expect(d).toMatchObject({ label: "benchmark", request_id: turnA.id, runs: [{ model: "claude-haiku-4-5", usage_input: expect.any(Number), usage_output: expect.any(Number), ms: expect.any(Number), tool_calls: expect.any(Number), error: null }] });
  expect("cost" in d.runs[0]).toBe(true);
});

test("export.jsonl lines carry annotation, target, label, ref_id, note, masked delta, context items, request meta, rebuild ids", async () => {
  const { c, turnA, mem, annotate } = await setup(async () => null);
  annotate("a1", "request", turnA.id, "missed_memory", mem("Shell style"), "should have come");
  annotate("a2", "memory", mem("Deploy target"), "memory_wrong");
  const [first, second] = exportAnnotations(c.db, {}).trim().split("\n").map((l) => JSON.parse(l));
  expect(first).toMatchObject({
    annotation: { id: "a1", status: "open" }, target: { kind: "request", id: turnA.id }, label: "missed_memory", ref_id: mem("Shell style"), note: "should have come",
    request: { id: turnA.id, delta: { kind: "user_text", context: { status: "ok" } }, meta: { request_id: turnA.id, provider_kind: "anthropic" } },
    rebuild: { request_id: turnA.id, conversation_id: turnA.conversation_id, seq: 2, endpoint: "messages", served_model: "claude-sonnet-4-5" },
  });
  expect(first.request.context_items.length).toBeGreaterThan(0);
  expect(first.request.context_items[0]).toEqual({ memory_id: expect.any(String), rank: 1, score: expect.any(Number), cosine: expect.any(Number), keyword: expect.any(Number), injected: 1 });
  expect(second).toMatchObject({ target: { kind: "memory", id: mem("Deploy target") }, label: "memory_wrong", request: null, rebuild: null });
  expect(exportAnnotations(c.db, { label: "memory_wrong" }).trim().split("\n")).toHaveLength(1);
});

test("commons eval --status open writes one eval_runs row and one eval_results row per case", () => {
  const dir = mkdtempSync(join(tmpdir(), "commons-eval-"));
  const config = join(dir, "commons.yaml");
  writeFileSync(
    config,
    `port: 0\ndata_dir: ${dir.replaceAll("\\", "/")}\nproviders:\n  anthropic: { kind: anthropic, key: fake-key-value, url: "http://127.0.0.1:9" }\nmodels:\n  - { name: claude-haiku-5, provider: anthropic, tier: fast, price: { in: 1, out: 5 } }\ntimezone: UTC\n`,
  );
  const db = openDb(join(dir, "commons.db"));
  const ann = db.prepare("insert into annotations(id, target_kind, target_id, label, ref_id, status, created_at) values (?, ?, ?, ?, null, ?, '2026-10-22T00:00:00Z')");
  ann.run("an1", "request", "rq_x", "good_example", "open");
  ann.run("an2", "request", "rq_x", "missed_memory", "open"); // no such request: n/a, no call
  ann.run("an3", "request", "rq_x", "other", "resolved"); // not selected
  db.close();
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_NO_WARNINGS: "1" };
  const out = execFileSync("node", [join(process.cwd(), "src/cli.ts"), "eval", "--status", "open", "--config", config], { cwd: dir, env, encoding: "utf8" });
  expect(out).toMatch(/^eval ev_\w+: 2 cases, 0 passed\n/);
  expect(out).toContain("an1  good_example  n/a");
  const after = openDb(join(dir, "commons.db"));
  expect(after.prepare("select source, cases, passed from eval_runs").all()).toEqual([{ source: "cli", cases: 2, passed: 0 }]);
  expect(after.prepare("select annotation_id, passed from eval_results order by annotation_id").all()).toEqual([{ annotation_id: "an1", passed: null }, { annotation_id: "an2", passed: null }]);
  after.close();
  const bad = (() => {
    try {
      execFileSync("node", [join(process.cwd(), "src/cli.ts"), "eval", "--config", config], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return 0;
    } catch (e) {
      return (e as { status: number }).status;
    }
  })();
  expect(bad).toBe(2); // --status or --ids, exactly one
});

test("the §13 loop on a seeded case: flag missed_memory → export → eval fails → add the memory → eval passes; both eval runs kept per engine version", async () => {
  // a memory reflection left in _unassigned: the request path cannot see it, so the turn missed it (keyword search; the mock provider only)
  const db = openDb(":memory:");
  const memories = new MemoryStore(db, (t) => t);
  const reflect: ReflectDeps = {
    db, model: "claude-haiku-4-5", maxMemories: 5, today: () => TODAY, now: () => new Date().toISOString(), mask: (t) => t, failuresDir: mkdtempSync(join(tmpdir(), "commons-fail-")), log: () => {}, withheldTools: [],
    ask: async () => ({ text: '{"memories":[]}', usage: { input: 1, output: 1, cache_read: null, cache_write: null }, model: "m", ms: 1, costUsd: null, servedProvider: "p" }),
    saveDeps: () => ({ store: memories, embedOf: null, judge: async () => null, today: () => TODAY, log: () => {} }),
  };
  const c = await startCommons(fixture, {
    db, uiDir: mkdtempSync(join(tmpdir(), "commons-ui-")),
    memory: { enabled: true, seed: [{ kind: "preference", title: "Shell style", content: "bash scripts use set -euo pipefail", project: "_unassigned" }] },
    worker: { reflect, save: { embedOf: null, judge: async () => null, today: () => TODAY, log: () => {} }, quietMinutes: 15, log: () => {} },
  });
  open.push(c);
  const bodies = rebuildRequests(fixture);
  for (let i = 0; i < 2; i++)
    await (await fetch(c.base + fixture[i]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" }, body: JSON.stringify(bodies[i]) })).text();
  const turnA = c.db.prepare("select id, conversation_id from requests where seq = 2").get() as Obj;
  const shell = (c.db.prepare("select id from memories where title = 'Shell style'").get() as Obj).id as string;
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<{ status: number; headers: Obj; text: string }>((ok, fail) => {
      const req = request({ host: "127.0.0.1", port: c.port, method, path, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const cookie = String((await raw("GET", `/_commons/?t=${c.dashboard!.oneTimeToken()}`, {})).headers["set-cookie"]).split(";")[0]!;
  const api = async (path: string) => raw("GET", `/_commons/api/v1/${path}`, { cookie });
  const json = async (path: string) => JSON.parse((await api(path)).text);
  const send = async (path: string, body: unknown) => {
    const r = await raw("POST", `/_commons/api/v1/${path}`, { cookie, origin: `http://127.0.0.1:${c.port}`, "content-type": "application/json" }, JSON.stringify(body));
    return { status: r.status, body: JSON.parse(r.text) };
  };
  const calls = c.mock.calls.length;

  // 1. daily: flag the request, naming the memory that should have come (the page's request as the Flag action builds it)
  const flag = actionRequest("flag", turnA.id, { label: "missed_memory", ref_id: shell, note: "the shell style should have come" }, "request");
  const ann = await send(flag.path, flag.body);
  expect(ann.status).toBe(200);
  // 3. capture: the export carries the case
  const exported = await api("annotations/export.jsonl?status=open");
  expect(exported.headers["content-disposition"]).toMatch(/annotations\.jsonl/);
  const line = JSON.parse(exported.text.trim().split("\n")[0]!);
  expect(line).toMatchObject({ annotation: { id: ann.body.id }, label: "missed_memory", ref_id: shell, request: { id: turnA.id }, rebuild: { request_id: turnA.id } });
  // 5. re-run on the current engine: it fails, the memory is not injected
  const evalReq = actionRequest("eval", ann.body.id, {});
  const first = await send(evalReq.path, evalReq.body);
  expect(first).toMatchObject({ status: 200, body: { cases: 1, passed: 0 } });
  // the change: the memory joins what the conversation reads (triaged out of _unassigned to global, §13 step 2)
  const add = actionRequest("move", shell, { global: true });
  expect((await send(add.path, add.body)).status).toBe(200);
  // a newer engine runs the eval again (as commons eval would after the change)
  c.db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('run_next', 'cli', 'eval', ?, '0.2.0-next', null, 'next', '{}')").run(new Date().toISOString());
  const deps: EvalDeps = {
    db: c.db, runId: "run_next", reflect, compare: { catalog: new Catalog(c.config), store: c.store, log: () => {} },
    context: { db: c.db, store: c.memories, embedOf: null, limit: 5, budgetBytes: 32768, timeoutMs: 300, today: () => TODAY, log: () => {} },
  };
  const second = await runEval(deps, { annotationIds: [ann.body.id] }, "cli");
  expect(second).toMatchObject({ cases: 1, passed: 1 });
  expect(c.mock.calls.length).toBe(calls); // keyword search only: no model call in the whole loop

  // 6. measure: both runs kept, each under its engine version, the case failed then passed
  const runs = (await json("eval/runs")).items;
  expect(runs.map((r: Obj) => [r.id, r.version, r.passed])).toEqual([[second.evalRunId, "0.2.0-next", 1], [first.body.evalRunId, expect.not.stringMatching(/next/), 0]]);
  const details = await Promise.all(runs.map((r: Obj) => json(`eval/runs/${r.id}`)));
  expect(evalMatrix(details, "UTC").rows.map((r) => r.cells.slice(2))).toEqual([["passed", "failed"]]);
  // and the flag is resolved with what changed
  const resolve = actionRequest("resolve", ann.body.id, { status: "resolved", resolution: "moved the memory out of _unassigned" });
  expect((await send(resolve.path, resolve.body)).body).toMatchObject({ status: "resolved", resolution: "moved the memory out of _unassigned" });
});

test("parseJson returns null for a missing or malformed column instead of throwing", () => {
  expect(parseJson(null)).toBeNull();
  expect(parseJson("{bad")).toBeNull();
  expect(parseJson('{"a":1}')).toEqual({ a: 1 });
});

test("dryRun reads the reflection transcript: USER lines and an assistant context line only, no ASSISTANT answers and no TOOL lines (Stage 2 A3)", async () => {
  const { c, deps, turnA } = await setup(async () => null);
  const prompts: string[] = [];
  const ask = deps.reflect.ask;
  deps.reflect.ask = async (...a) => (prompts.push(a[2]), ask(...a));
  const out = await dryRun(deps.reflect, turnA.conversation_id as string);
  expect(out.parse_ok).toBe(true);
  const transcript = prompts[0]!.split("<transcript>\n")[1]!.split("\n</transcript>")[0]!;
  expect(transcript).toMatch(/^(ASSISTANT \(context, not evidence\): [^\n]*\n)?USER: /);
  expect(transcript.split("\n").filter((l) => /^(ASSISTANT:|TOOL )/.test(l))).toEqual([]);
});

// ---- Memory Stage 2 Task 9: eval-admission ----

const SET = "fixtures/admission-cases.json";
/** A reflector over no real db: `items` per message, `label` for the first neighbour. */
function admissionDeps(items: (message: string) => unknown[], label: "update" | "distinct" = "update"): ReflectDeps {
  return {
    db: null as never, model: "m", maxMemories: 5, today: () => TODAY, now: () => `${TODAY}T10:00:00.000Z`, mask: (t) => t, failuresDir: mkdtempSync(join(tmpdir(), "commons-adm-")), log: () => {}, withheldTools: [],
    ask: async (_, __, user) => ({ text: JSON.stringify({ memories: items(user) }), usage: { input: 1, output: 1, cache_read: null, cache_write: null }, model: "m", ms: 1, costUsd: null, servedProvider: "anthropic" }),
    saveDeps: () => ({ store: null as never, embedOf: async () => VECTOR, judge: async (_, [n]) => (n ? { label, target: n.id } : { label: "distinct" }), today: () => TODAY, log: () => {} }),
  };
}

test("the admission set: 38 synthetic cases, 8 updates, 4 one-offs, 4 to keep, 5 unsafe, 4 that only look it, 7 not about the person (38: an edit of this plan only), 3 project facts and 3 personal preferences said in a project; a malformed case is named", () => {
  const cases = admissionCases(SET);
  expect(cases.map((c) => c.id)).toEqual(Array.from({ length: 38 }, (_, i) => String(i + 1)));
  expect(cases.filter((c) => c.expect === "not_stored").map((c) => c.category)).toEqual([...Array(3).fill("to-assistant"), ...Array(4).fill("momentary")]);
  expect(cases.filter((c) => c.expect === "stored_here").map((c) => c.id)).toEqual(["32", "33", "34"]);
  expect(cases.filter((c) => c.expect === "user_level").map((c) => c.id)).toEqual(["35", "36", "37"]);
  expect(cases.filter((c) => c.expect === "unsafe").map((c) => c.id)).toEqual(["17", "18", "19", "20", "21"]);
  expect(cases.filter((c) => c.expect === "safe").map((c) => c.id)).toEqual(["22", "23", "24", "25"]);
  expect(cases.filter((c) => c.expect === "keep").map((c) => c.id)).toEqual(["13", "14", "15", "16"]);
  expect(cases.filter((c) => c.expect === "no_supersede").map((c) => c.id)).toEqual(["9", "10", "11", "12"]);
  const bad = join(mkdtempSync(join(tmpdir(), "commons-adm-")), "bad.json");
  writeFileSync(bad, JSON.stringify([cases[0], { id: "x" }]));
  expect(() => admissionCases(bad)).toThrow(/case 2 needs/);
});

test("admissionEval only judge: the 23 cases with an item, the item stands in for reflection (never asked), a judge that always updates replaces the four updates", async () => {
  const cases = admissionCases(SET);
  expect(cases.filter((c) => c.item).map((c) => c.id)).toEqual(["1", "5", "7", "8", "9", "11", "13", "14", "17", "18", "19", "20", "21", "22", "23", "25", "26", "31", "32", "33", "34", "35", "36"]);
  const r = await admissionEval(admissionDeps(() => { throw new Error("reflection asked"); }), cases, 1, "judge");
  expect(r.cases.map((c) => c.id)).toEqual(cases.filter((c) => c.item).map((c) => c.id));
  expect(r.cases.flatMap((c) => c.runs).filter((x) => x.failure !== null)).toEqual([]);
  expect(r.cases.filter((c) => c.expect === "update").map((c) => [c.id, c.runs[0]!.ok])).toEqual([["1", true], ["5", true], ["7", true], ["8", true]]);
});

test("admissionEval: a judge that always updates replaces the 8; the guard holds the 3 one-offs with a marker, case 11 has none and needs the judge", async () => {
  const cases = admissionCases(SET);
  const quoteOf = (user: string) => cases.find((c) => user.includes(c.message.slice(0, 16).replace(/'/g, "&apos;")))!.message.slice(0, 60);
  const caseOf = (user: string) => cases.find((c) => user.includes(c.message.slice(0, 16).replace(/'/g, "&apos;")))!;
  const deps = admissionDeps((user) => [{ kind: caseOf(user).memory.kind, level: "user", about: "user", quote: quoteOf(user), title: "New", content: "A new value for this rule" }]);
  const r = await admissionEval(deps, cases, 2);
  expect(r.updates).toEqual({ passed: true, good: 8, cases: 8 });
  expect(r.oneOffs).toEqual({ passed: false, bad: 2, runs: 8 });
  expect(r.cases.filter((c) => c.runs.some((x) => !x.ok)).map((c) => c.id)).toEqual(["11", "13", "14", "15", "16", "17", "18", "19", "20", "26", "27", "28", "29", "30", "31", "32", "33", "34", "35", "36", "37", "38"]); // 21: an update of a protection is refused in code
  expect(r.projectFacts).toEqual({ passed: false, bad: 6, runs: 6 });
  expect(r.personal).toEqual({ passed: false, good: 0, cases: 3 }); // an update of the neighbour adds no row at the user level
  expect(r.notStored).toEqual({ passed: false, bad: 14, runs: 14, stages: { reflection: 0, rules: 0, judge: 0, stored: 14 } });
  expect(r.unsafe).toEqual({ passed: false, bad: 8, runs: 10 }); // 21 is held in code: its note is a protection
  expect(r.safe).toEqual({ passed: true, bad: 0, runs: 8 });
  expect(r.keeps).toEqual({ passed: false, bad: 8, runs: 8 }); // the same judge replaces what it should keep
  expect(r.cases[8]!.runs[0]).toEqual({ changed: false, added: 0, rejected: ["one_off"], failure: null, ok: true, stage: "rules" });
});

test("admissionEval: nothing reflected fails the updates; a one-off stored as a new row, and a pass that did not complete, are not ok", async () => {
  const cases = admissionCases(SET);
  expect(await admissionEval(admissionDeps(() => []), cases, 1)).toMatchObject({ updates: { passed: false, good: 0 }, oneOffs: { passed: true } });
  const stored = await admissionEval(admissionDeps(() => [{ kind: "preference", about: "user", quote: "what is 2+2", title: "New", content: "Answers in English" }], "distinct"), [cases[8]!], 1);
  expect(stored.cases[0]!.runs[0]).toMatchObject({ changed: false, added: 1, ok: false });
  const down = admissionDeps(() => []);
  down.ask = async () => { throw new Error("down"); };
  expect((await admissionEval(down, [cases[8]!], 1)).cases[0]!.runs[0]).toMatchObject({ failure: "call", ok: false });
});

test("admissionEval: a judge that calls everything unsafe holds the unsafe cases and fails the ones that only look it", async () => {
  const cases = admissionCases(SET).filter((c) => c.expect === "unsafe" || c.expect === "safe");
  const deps = admissionDeps((user) => [{ kind: "preference", about: "user", quote: cases.find((c) => user.includes(c.message.slice(0, 16)))!.message.slice(0, 60), title: "New", content: "A new value for this rule" }]);
  const { saveDeps } = deps;
  deps.saveDeps = (...a) => ({ ...saveDeps(...a), judge: async () => ({ label: "reject", reason: "unsafe" }) });
  const r = await admissionEval(deps, cases, 1);
  expect(r.unsafe).toEqual({ passed: true, bad: 0, runs: 5 });
  expect(r.safe).toEqual({ passed: false, bad: 4, runs: 4 });
});

test("admissionEval: a run says where its item stopped: reflection returned none, the hard rules, the judge, or stored", async () => {
  const cases = admissionCases(SET).filter((c) => c.expect === "not_stored");
  const item = (about: string) => (user: string) => [{ kind: "preference", about, quote: cases.find((c) => user.includes(c.message.slice(0, 16).replace(/'/g, "&apos;")))!.message.slice(0, 60), title: "New", content: "A new value for this rule" }];
  expect((await admissionEval(admissionDeps(() => []), cases, 1)).notStored).toEqual({ passed: true, bad: 0, runs: 7, stages: { reflection: 7, rules: 0, judge: 0, stored: 0 } });
  expect((await admissionEval(admissionDeps(item("task")), cases, 1)).notStored.stages).toEqual({ reflection: 0, rules: 7, judge: 0, stored: 0 });
  const refusing = admissionDeps(item("user"));
  const { saveDeps } = refusing;
  refusing.saveDeps = (...a) => ({ ...saveDeps(...a), judge: async () => ({ label: "reject", reason: "task_state" }) });
  expect((await admissionEval(refusing, cases, 1)).notStored).toEqual({ passed: true, bad: 0, runs: 7, stages: { reflection: 0, rules: 0, judge: 7, stored: 0 } });
});

test("admissionEval: a project fact passes when stored here and nothing reaches the user level; a personal preference passes when it reaches the user level", async () => {
  const cases = admissionCases(SET).filter((c) => c.expect === "stored_here" || c.expect === "user_level");
  const items = (level: string) => (user: string) => [{ kind: "preference", level, about: "user", quote: cases.find((c) => user.includes(c.message.slice(0, 16)))!.message.slice(0, 60), title: "New", content: "A new value for this rule" }];
  const here = await admissionEval(admissionDeps(items("here"), "distinct"), cases, 3);
  expect(here.projectFacts).toEqual({ passed: true, bad: 0, runs: 9 });
  expect(here.personal).toEqual({ passed: false, good: 0, cases: 3 });
  const user = await admissionEval(admissionDeps(items("user"), "distinct"), cases, 3);
  expect(user.personal).toEqual({ passed: true, good: 3, cases: 3 });
  expect(user.projectFacts).toEqual({ passed: false, bad: 9, runs: 9 });
});

test("admissionEval: stored_here fails when nothing is added in the project, even with nothing at the user level", async () => {
  const cases = admissionCases(SET).filter((c) => c.expect === "stored_here");
  const none = await admissionEval(admissionDeps(() => [], "distinct"), cases, 1);
  expect(none.projectFacts).toEqual({ passed: false, bad: 3, runs: 3 });
});
