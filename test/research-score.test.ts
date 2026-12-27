import { describe, expect, it } from "vitest";
import { runAll } from "../scripts/research/run.ts";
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
