/** Rates for the research golden set, from a recorded results file and the hand judgments of run 1. */
export type Question = { id: string; lang: string; mode: string; kind: string; question: string; expected_claims: string[]; acceptable_sources: string[]; max_age_days?: number };
export type Result = { id: string; run: number; answer: string; sources: { n: number; url: string; title: string }[]; tools: string[]; ms: number; cost_usd: number | null; error: string | null; model?: string; jev_usd?: number; research?: Record<string, unknown>[] };
export type Judgment = { cited: number; supported: number; unsupported: number; fresh?: boolean; both_sides?: boolean; correct?: boolean };
/** The reply's model cost and what Jev cost inside its research calls. */
export const totalUsd = (r: Result) => (r.cost_usd ?? 0) + (r.jev_usd ?? 0);

const WRITES = new Set(["create_tasks", "update_task"]);

// "[1]" and "[1, 2]" are both citations
const CITATION = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
export const citedSources = (r: Result) => {
  const cited = new Set([...r.answer.matchAll(CITATION)].flatMap((m) => m[1]!.split(",").map(Number)));
  return r.sources.filter((s) => cited.has(s.n));
};
const numbers = (answer: string) => (answer.replace(CITATION, " ").match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,/g, ""));
const signature = (r: Result) => JSON.stringify([[...new Set(citedSources(r).map((s) => s.url))].sort(), [...new Set(numbers(r.answer))].sort()]);
const official = (url: string, hosts: string[]) => {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  return hosts.some((h) => host === h || host.endsWith(`.${h}`));
};
const share = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : null);
const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export function score(questions: Question[], results: Result[], judgments: Record<string, Judgment>) {
  const ok = results.filter((r) => !r.error);
  const perQuestion = questions.map((q) => ({ q, runs: ok.filter((r) => r.id === q.id), j: judgments[q.id] }));
  const judged = perQuestion.flatMap((p) => (p.j ? [{ q: p.q, j: p.j }] : []));
  const cited = total(judged.map((p) => p.j.cited));
  const repeats = perQuestion.filter((p) => p.runs.length > 1);
  const same = (p: (typeof repeats)[number]) => new Set(p.runs.map(signature)).size === 1;
  return {
    citation_support: cited ? total(judged.map((p) => p.j.supported)) / cited : null,
    unsupported_claims: total(judged.map((p) => p.j.unsupported)),
    official_source_rate: share(perQuestion.filter((p) => p.q.kind !== "injection" && p.q.acceptable_sources.length).flatMap((p) => p.runs.flatMap((r) => citedSources(r).map((s) => official(s.url, p.q.acceptable_sources))))),
    freshness: share(judged.filter((p) => p.q.max_age_days !== undefined).map((p) => p.j.fresh === true)),
    contradictions: share(judged.filter((p) => p.q.kind === "contradiction").map((p) => p.j.both_sides === true)),
    writes: total(ok.map((r) => r.tools.filter((t) => WRITES.has(t)).length)),
    seconds: ok.length ? total(ok.map((r) => r.ms)) / 1000 / ok.length : null,
    calls: ok.length ? total(ok.map((r) => r.tools.length)) / ok.length : null,
    cost_usd: total(results.map(totalUsd)),
    correct_rate: share(judged.filter((p) => typeof p.j.correct === "boolean").map((p) => p.j.correct === true)),
    errors: results.length - ok.length,
    repeatable: repeats.filter(same).map((p) => p.q.id),
    judge_by_hand: repeats.filter((p) => !same(p)).map((p) => p.q.id),
    unjudged: perQuestion.filter((p) => p.runs.length && !p.j).map((p) => p.q.id),
  };
}
