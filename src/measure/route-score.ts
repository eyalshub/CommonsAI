import type { Label } from "./route-set.ts";
import { rungOf } from "../routing/smart-route.ts";

/**
 * Prompt versions spec §4.3: scores one prompt version's answers on the labeled set. Pure: `scripts/route-eval.ts --set` makes the calls
 * and passes the rows here. Every metric is over the answered rows; a failed call (timeout, unreadable) is counted in `failed`, never as wrong.
 * How to read each number: docs/routing-prompts/AGENTS.md ("Reading the scores").
 */

export type Got = { family: string; score: number; confidence: number | null; rung: 1 | 2 | 3 };
/** One labeled item and what the version answered (`rung` after the production policy: `jevRung` or `rungOf`). */
export type EvalRow = { id: string; label: Label; got: Got | { failed: string } };
export type Metrics = {
  n: number; failed: number;
  familyAcc: number | null; familyAccBy: Record<string, number | null>;
  complexityExact: number | null; complexityWithin1: number | null;
  rung3Share: number | null; overRouted: number | null; underRouted: number | null;
  unclearShare: number | null; meanConfidence: number | null;
  byThreshold: { t: number; above: { n: number; familyAcc: number | null }; below: { n: number; familyAcc: number | null } }[];
};

/** The rung the label implies: the classifiers' own score → rung map at full confidence; `unclear` → 2 (the middle, where an unsure chat goes). */
export function labelRung(label: Label): 1 | 2 | 3 {
  return label.family === "unclear" ? 2 : rungOf(label.family, label.complexity, 1, 0);
}

const share = (xs: boolean[]): number | null => (xs.length ? xs.filter(Boolean).length / xs.length : null);
const answered = (rows: EvalRow[]) => rows.filter((r): r is EvalRow & { got: Got } => !("failed" in r.got));

export function scoreRun(rows: EvalRow[], thresholds: number[] = [0.5, 0.6, 0.7, 0.85]): Metrics {
  const ok = answered(rows);
  const right = (r: EvalRow & { got: Got }) => r.got.family === r.label.family;
  const families = [...new Set(ok.map((r) => r.label.family))].sort();
  const confs = ok.map((r) => r.got.confidence).filter((c): c is number => c !== null);
  return {
    n: rows.length,
    failed: rows.length - ok.length,
    familyAcc: share(ok.map(right)),
    familyAccBy: Object.fromEntries(families.map((f) => [f, share(ok.filter((r) => r.label.family === f).map(right))])),
    complexityExact: share(ok.map((r) => Math.round(r.got.score) === r.label.complexity)),
    complexityWithin1: share(ok.map((r) => Math.abs(r.got.score - r.label.complexity) <= 1)),
    rung3Share: share(ok.map((r) => r.got.rung === 3)),
    overRouted: share(ok.map((r) => r.got.rung > labelRung(r.label))),
    underRouted: share(ok.map((r) => r.got.rung < labelRung(r.label))),
    unclearShare: share(ok.map((r) => r.got.family === "unclear")),
    meanConfidence: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null,
    // a row with no confidence counts as below every threshold: an unsure answer is the one a threshold must catch
    byThreshold: thresholds.map((t) => {
      const above = ok.filter((r) => r.got.confidence !== null && r.got.confidence >= t);
      const below = ok.filter((r) => !(r.got.confidence !== null && r.got.confidence >= t));
      return { t, above: { n: above.length, familyAcc: share(above.map(right)) }, below: { n: below.length, familyAcc: share(below.map(right)) } };
    }),
  };
}

const show = (r: EvalRow) => ("failed" in r.got ? `failed ${r.got.failed}` : `${r.got.family}/${Math.round(r.got.score)} r${r.got.rung}`);

/** The rows (matched by id) whose answer differs between two runs: ids and labels only, never message text. */
export function compareRuns(a: EvalRow[], b: EvalRow[]): { flips: { id: string; label: string; a: string; b: string }[] } {
  const byId = new Map(b.map((r) => [r.id, r]));
  const flips = a.flatMap((ra) => {
    const rb = byId.get(ra.id);
    if (!rb || show(ra) === show(rb)) return [];
    return [{ id: ra.id, label: `${ra.label.family}/${ra.label.complexity}`, a: show(ra), b: show(rb) }];
  });
  return { flips };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);

/** A markdown table in the scoreboard's columns (docs/routing-prompts/AGENTS.md); `name` is "<version> <split>". Date and cost are added by the CLI. */
export function formatMetrics(name: string, m: Metrics): string {
  const [version, split = "all"] = name.split(" ");
  const head = "| version | split | n | family acc | complexity ±1 | over-routed | rung-3 share | unclear | failed | mean confidence |";
  const row = `| ${version} | ${split} | ${m.n} | ${pct(m.familyAcc)} | ${pct(m.complexityWithin1)} | ${pct(m.overRouted)} | ${pct(m.rung3Share)} | ${pct(m.unclearShare)} | ${m.failed} | ${m.meanConfidence === null ? "n/a" : m.meanConfidence.toFixed(2)} |`;
  const by = Object.entries(m.familyAccBy).map(([f, v]) => `${f} ${pct(v)}`).join(", ");
  const th = m.byThreshold.map((t) => `≥${t.t}: ${t.above.n} rows, ${pct(t.above.familyAcc)} right; below: ${t.below.n}, ${pct(t.below.familyAcc)}`).join("\n- ");
  return `${head}\n|---|---|---|---|---|---|---|---|---|---|\n${row}\n\nFamily accuracy by label: ${by || "n/a"}. Complexity exact: ${pct(m.complexityExact)}. Under-routed: ${pct(m.underRouted)}.\n\nConfidence thresholds (family accuracy above / below):\n- ${th}\n`;
}
