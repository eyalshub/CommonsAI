import { test, expect } from "vitest";
import { compareRuns, formatMetrics, labelRung, scoreRun, type EvalRow } from "../src/measure/route-score.ts";
import type { Label } from "../src/measure/route-set.ts";

const L = (id: string, family: Label["family"], complexity: Label["complexity"]): Label => ({ id, family, complexity, note: "" });
const got = (family: string, score: number, rung: 1 | 2 | 3, confidence: number | null = 0.9) => ({ family, score, confidence, rung });

test("labelRung: unclear is 2", () => {
  expect(labelRung(L("a", "unclear", 1))).toBe(2);
  expect(labelRung(L("a", "chat", 1))).toBe(1);
  expect(labelRung(L("a", "deep", 4))).toBe(2);
  expect(labelRung(L("a", "deep", 5))).toBe(3);
});

test("scoreRun: accuracy, ±1 and over/under-routing", () => {
  const rows: EvalRow[] = [
    { id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1) }, // right
    { id: "2", label: L("2", "chat", 3), got: got("deep", 3, 2) }, // wrong family
    { id: "3", label: L("3", "code", 3), got: got("code", 4, 2) }, // complexity off by 1
    { id: "4", label: L("4", "chat", 1), got: got("chat", 5, 3) }, // label rung 1, got rung 3: over-routed
  ];
  const m = scoreRun(rows);
  expect(m.n).toBe(4);
  expect(m.failed).toBe(0);
  expect(m.familyAcc).toBe(0.75);
  expect(m.familyAccBy.chat).toBeCloseTo(2 / 3);
  expect(m.complexityExact).toBe(0.5);
  expect(m.complexityWithin1).toBe(0.75);
  expect(m.overRouted).toBe(0.25);
  expect(m.underRouted).toBe(0);
  expect(m.rung3Share).toBe(0.25);
});

test("scoreRun: failures are counted apart", () => {
  const ok: EvalRow = { id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1) };
  const bad: EvalRow = { id: "2", label: L("2", "deep", 5), got: { failed: "jev.timeout" } };
  const m = scoreRun([ok, bad]);
  expect(m.n).toBe(2);
  expect(m.failed).toBe(1);
  expect(m.familyAcc).toBe(scoreRun([ok]).familyAcc);
});

test("scoreRun: threshold table splits by confidence", () => {
  const rows: EvalRow[] = [
    { id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1, 0.9) },
    { id: "2", label: L("2", "chat", 2), got: got("deep", 2, 1, 0.4) },
    { id: "3", label: L("3", "chat", 2), got: got("chat", 2, 1, null) }, // no confidence: below every threshold
  ];
  const t = scoreRun(rows, [0.5]).byThreshold[0]!;
  expect(t).toEqual({ t: 0.5, above: { n: 1, familyAcc: 1 }, below: { n: 2, familyAcc: 0.5 } });
});

test("scoreRun: unclear share and mean confidence over answered rows", () => {
  const m = scoreRun([
    { id: "1", label: L("1", "unclear", 1), got: got("unclear", 1, 2, 0.6) },
    { id: "2", label: L("2", "chat", 1), got: got("chat", 1, 1, 0.8) },
  ]);
  expect(m.unclearShare).toBe(0.5);
  expect(m.meanConfidence).toBeCloseTo(0.7);
  expect(m.familyAccBy.unclear).toBe(1);
});

test("compareRuns lists only changed rows", () => {
  const a: EvalRow[] = [
    { id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1) },
    { id: "2", label: L("2", "chat", 3), got: got("deep", 3, 2) },
  ];
  const b: EvalRow[] = [
    { id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1) },
    { id: "2", label: L("2", "chat", 3), got: got("chat", 3, 2) },
  ];
  expect(compareRuns(a, b).flips).toEqual([{ id: "2", label: "chat/3", a: "deep/3 r2", b: "chat/3 r2" }]);
});

test("formatMetrics: a markdown scoreboard row with the AGENTS.md columns", () => {
  const out = formatMetrics("jev:v1 hold", scoreRun([{ id: "1", label: L("1", "chat", 2), got: got("chat", 2, 1) }]));
  expect(out).toContain("| version | split | n | family acc | complexity ±1 | over-routed | rung-3 share | unclear |");
  expect(out).toContain("| jev:v1 | hold | 1 | 100% | 100% | 0% | 0% | 0% |");
});
