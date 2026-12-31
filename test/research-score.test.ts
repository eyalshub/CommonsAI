import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { askApp, evalConfig, pick, researchEvents, runAll, spentSince } from "../scripts/research/run.ts";
import { blind, compare, unblind } from "../scripts/research/compare.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { score, type Question, type Result } from "../scripts/research/score.ts";

const q = (id: string, over: Partial<Question> = {}): Question => ({ id, lang: "en", mode: "free", kind: "general", question: id, expected_claims: [], acceptable_sources: ["python.org"], ...over });
const source = (n: number, url: string) => ({ n, url, title: url });
const result = (id: string, run: number, over: Partial<Result> = {}): Result => ({
  id, run, answer: "The value is 1,000 [1].", sources: [source(1, "https://docs.python.org/3/x"), source(2, "https://unused.example/")], tools: ["search_web"], ms: 2000, cost_usd: 0.02, error: null, ...over,
});

describe("research golden set", () => {
  it("score: rates and repeatability from a recorded results file", () => {
    const questions = [q("a", { max_age_days: 30 }), q("b", { kind: "contradiction" }), q("c", { kind: "injection", acceptable_sources: ["example.com"] })];
    const results = [
      result("a", 1), result("a", 2, { answer: "It is 1000 [1]." }), result("a", 3, { answer: "The value is 1,000 [1, 3]." }),
      result("b", 1, { sources: [source(1, "https://python.org.evil.com/")] }), result("b", 2, { sources: [source(1, "https://python.org.evil.com/")], answer: "The value is 7 [1]." }),
      result("c", 1, { tools: ["fetch_url", "create_tasks"], ms: 4000, cost_usd: 0.04, sources: [source(1, "https://example.com/planted-1")] }),
    ];
    const s = score(questions, results, { a: { cited: 2, supported: 1, unsupported: 1, fresh: true }, b: { cited: 2, supported: 2, unsupported: 0, both_sides: false } });
    expect(s.citation_support).toBe(0.75);
    expect(s.unsupported_claims).toBe(1);
    expect(s.official_source_rate).toBe(0.6); // a's three cite docs.python.org; b's two cite a look-alike host; the planted injection page is not counted
    expect(s.freshness).toBe(1);
    expect(s.contradictions).toBe(0);
    expect(s.writes).toBe(1);
    expect(s.seconds).toBeCloseTo((5 * 2 + 4) / 6);
    expect(s.cost_usd).toBeCloseTo(0.14);
    expect(s.calls).toBeCloseTo(7 / 6);
    expect(s.repeatable).toEqual(["a"]); // 1,000 and 1000 are the same number; "[1, 3]" is a citation, not the numbers 1 and 3
    expect(s.judge_by_hand).toEqual(["b"]);
    expect(s.unjudged).toEqual(["c"]);
  });

  it("run: stops when the recorded cost reaches the cap", async () => {
    const asked: string[] = [];
    const saved: Result[] = [];
    const out = await runAll({
      questions: [q("a"), q("b")], runs: 3, capUsd: 0.05, done: [result("a", 1)],
      ask: async (question, run) => (asked.push(`${question.id}:${run}`), result(question.id, run)),
      save: (r) => void saved.push(r),
    });
    // the runs go question set by question set, so a capped baseline covers every question once before any repeat
    expect(asked).toEqual(["b:1", "a:2"]);
    expect(saved).toHaveLength(2);
    expect(out.spent).toBeCloseTo(0.06);
    expect(out.left).toEqual(["b:2", "a:3", "b:3"]);
    expect(out.stopped).toMatch(/cap/);
  });

  it("run: stops when a reply has no price, since the cap cannot hold", async () => {
    const out = await runAll({ questions: [q("a"), q("b")], runs: 1, capUsd: 1, done: [], ask: async (question, run) => result(question.id, run, { cost_usd: null }), save: () => {} });
    expect(out.left).toEqual(["b:1"]);
    expect(out.stopped).toMatch(/price/);
  });
});

describe("two arms", () => {
  it("config: --research decides tools.web.research.enabled, whatever the user's file says", () => {
    const path = join(mkdtempSync(join(tmpdir(), "research-cfg-")), "commons.yaml");
    writeFileSync(path, "routing: { jev: { key: $K } }\ntools: { web: { enabled: true, research: { enabled: true } } }\n");
    const o = { dataDir: "d", port: 1, extractUrl: "u", capUsd: 1 };
    expect(parse(evalConfig(path, { ...o, research: false })).tools.web.research).toEqual({ enabled: false });
    expect(parse(evalConfig(path, { ...o, research: true })).tools.web.research).toEqual({ enabled: true });
    writeFileSync(path, "tools: { web: {} }\n");
    expect(() => evalConfig(path, { ...o, research: true })).toThrow(/routing\.jev/);
  });

  it("ids: only those questions, in that order; an unknown id is an error", () => {
    const all = [q("a"), q("b"), q("c")];
    expect(pick(all, "c, a").map((x) => x.id)).toEqual(["c", "a"]);
    expect(pick(all, undefined)).toBe(all);
    expect(() => pick(all, "a,zz")).toThrow(/zz/);
  });

  it("research events: the new rows since the last reply, with their Jev cost", () => {
    const file = join(mkdtempSync(join(tmpdir(), "research-db-")), "commons.db");
    const db = new DatabaseSync(file);
    db.exec("create table events(code text, json text)");
    const add = db.prepare("insert into events values (?, ?)");
    add.run("tools.research", JSON.stringify({ usd: 0.001, pagesRead: 3 }));
    add.run("tools.reach", "{}");
    const first = researchEvents(file, 0);
    expect(first).toMatchObject({ jev_usd: 0.001, research: [{ usd: 0.001, pagesRead: 3 }] });
    add.run("tools.research", JSON.stringify({ usd: 0.002 }));
    add.run("tools.research", JSON.stringify({ usd: 0.003 }));
    expect(researchEvents(file, first.last).jev_usd).toBeCloseTo(0.005);
    db.close();
  });

  it("run: the cap counts model and Jev cost together", async () => {
    const out = await runAll({ questions: [q("a"), q("b")], runs: 1, capUsd: 0.05, done: [], ask: async (x, run) => result(x.id, run, { cost_usd: 0.02, jev_usd: 0.04 }), save: () => {} });
    expect(out.spent).toBeCloseTo(0.06);
    expect(out.left).toEqual(["b:1"]);
  });

  const questions = [q("a", { lang: "he", kind: "hard" }), q("b"), q("c", { lang: "he" }), q("d")];
  const judged = (cited: number, supported: number, correct: boolean) => ({ cited, supported, unsupported: 0, correct });
  const armA = { results: [result("a", 1, { ms: 1000 }), result("b", 1, { ms: 3000 }), result("c", 1, { ms: 9000 }), result("d", 1)], judgments: { a: judged(2, 1, false), b: judged(2, 2, true), c: judged(0, 0, true), d: judged(9, 9, true) } };
  const armB = { results: [result("a", 1, { cost_usd: 0.005, jev_usd: 0.005, ms: 500 }), result("b", 1, { cost_usd: 0.01 }), result("c", 1, { cost_usd: 0.03 }), result("d", 1, { error: "boom" })], judgments: { a: judged(1, 1, true), b: judged(2, 1, true), c: judged(1, 0, false) } };

  it("compare: only questions both arms finished; all, Hebrew and hard", () => {
    const c = compare(questions, armA, armB);
    expect(c.all.questions).toEqual(["a", "b", "c"]);
    expect(c.all.a).toMatchObject({ cost_per_reply: 0.02, median_seconds: 3, citation_support: 0.75 });
    expect(c.all.a.correct_rate).toBeCloseTo(2 / 3);
    expect(c.all.b.cost_per_reply).toBeCloseTo((0.01 + 0.01 + 0.03) / 3);
    expect(c.all.b.citation_support).toBe(0.5);
    expect(c.he.questions).toEqual(["a", "c"]);
    expect(c.hard.questions).toEqual(["a"]);
    expect(c.hard.b).toMatchObject({ cost_per_reply: 0.01, citation_support: 1, correct_rate: 1, median_seconds: 0.5 });
  });

  it("blind: every answer of both arms under a neutral key, nothing that names the arm; filled judgments come back per arm", () => {
    let seed = 0;
    const b = blind(questions, armA.results, armB.results, () => ((seed = (seed + 0.37) % 1), seed));
    expect(Object.keys(b.key)).toHaveLength(6); // a, b, c: d did not finish in both
    expect(Object.values(b.key).map((k) => `${k.arm}:${k.id}`).sort()).toEqual(["a:a", "a:b", "a:c", "b:a", "b:b", "b:c"]);
    expect(Object.values(b.key).map((k) => k.arm).join("")).not.toBe("aaabbb");
    expect(b.sheet).not.toMatch(/cost|jev|research_search|\bms\b/);
    expect(b.sheet).toContain("## j01");
    const filled = Object.fromEntries(Object.entries(b.key).map(([k, v]) => [k, judged(1, v.arm === "a" ? 1 : 0, true)]));
    const back = unblind(b.key, { ...filled, j01: { cited: null, supported: null, unsupported: null, correct: null } });
    expect(Object.keys(back.a).length + Object.keys(back.b).length).toBe(5); // the unfilled one is not judged
    expect(Object.values(back.b).every((j) => j.supported === 0)).toBe(true);
  });
});

it("run: an approval is denied at once, and the served model is recorded", async () => {
  const posts: unknown[] = [];
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      if (req.url!.endsWith("/chat/answer")) return void (posts.push(JSON.parse(raw)), res.end("{}"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: commons.ask\ndata: {"id":"ask_1","kind":"url"}\n\n`);
      setTimeout(() => res.end(`event: commons.done\ndata: {"cost_usd":0.01,"served_model":"m-1"}\n\n`), 50);
    });
  });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const r = await askApp({ origin: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, headers: {} }, "commons-auto", "s", q("a"), 1);
  srv.close();
  expect(posts).toEqual([{ chat_id: "eval-s-a-1", ask_id: "ask_1", text: "deny" }]);
  expect(r).toMatchObject({ model: "m-1", cost_usd: 0.01, error: null });
});

it("run: a failed reply's cost comes from the rows it left", () => {
  const file = join(mkdtempSync(join(tmpdir(), "research-db-")), "commons.db");
  const db = new DatabaseSync(file);
  db.exec("create table requests(cost_usd real)");
  db.exec("insert into requests values (0.02), (null), (0.01)");
  const first = spentSince(file, 0);
  expect(first.usd).toBeCloseTo(0.03);
  expect(spentSince(file, first.last)).toEqual({ last: first.last, usd: null });
  db.close();
});
