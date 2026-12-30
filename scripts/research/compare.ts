/** Two arms of the golden set side by side (same questions, same model), and the sheet they are judged on without knowing the arm. */
import { totalUsd, type Judgment, type Question, type Result } from "./score.ts";

export type Arm = { results: Result[]; judgments: Record<string, Judgment> };
export type Key = Record<string, { arm: "a" | "b"; id: string }>;
type Filled = Record<string, { [K in keyof Judgment]: Judgment[K] | null }>;

/** Questions both arms finished, in the golden set's order. */
const finished = (questions: Question[], a: Result[], b: Result[]) => {
  const ok = (rs: Result[], id: string) => rs.some((r) => r.id === id && !r.error);
  return questions.filter((q) => ok(a, q.id) && ok(b, q.id));
};

const total = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const median = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length ? (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2 : null;
};
const isCited = (j: Judgment | undefined) => typeof j?.cited === "number" && typeof j.supported === "number";

function group(questions: Question[], a: Arm, b: Arm) {
  const ids = questions.map((q) => q.id);
  // judged rates count a question only when both arms have that judgment, so the two are over the same set
  const cited = ids.filter((id) => isCited(a.judgments[id]) && isCited(b.judgments[id]));
  const marked = ids.filter((id) => typeof a.judgments[id]?.correct === "boolean" && typeof b.judgments[id]?.correct === "boolean");
  const rates = (arm: Arm) => {
    const replies = arm.results.filter((r) => !r.error && ids.includes(r.id));
    const all = total(cited.map((id) => arm.judgments[id]!.cited));
    return {
      cost_per_reply: replies.length ? total(replies.map(totalUsd)) / replies.length : null,
      citation_support: all ? total(cited.map((id) => arm.judgments[id]!.supported)) / all : null,
      correct_rate: marked.length ? marked.filter((id) => arm.judgments[id]!.correct).length / marked.length : null,
      median_seconds: replies.length ? median(replies.map((r) => r.ms))! / 1000 : null,
    };
  };
  return { questions: ids, judged_citations: cited.length, judged_correct: marked.length, a: rates(a), b: rates(b) };
}

export function compare(questions: Question[], a: Arm, b: Arm) {
  const both = finished(questions, a.results, b.results);
  return { all: group(both, a, b), he: group(both.filter((q) => q.lang === "he"), a, b), hard: group(both.filter((q) => q.kind === "hard"), a, b) };
}

/** Run 1 of both arms, shuffled under keys that say nothing, with a judgment skeleton to fill. No cost, time or tool name: they give the arm away. */
export function blind(questions: Question[], a: Result[], b: Result[], random: () => number = Math.random) {
  const items = finished(questions, a, b).flatMap((q) =>
    (["a", "b"] as const).flatMap((arm) => {
      const r = (arm === "a" ? a : b).find((x) => x.id === q.id && x.run === 1 && !x.error);
      return r ? [{ arm, q, r }] : [];
    }),
  );
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  const key: Key = {};
  const judgments: Filled = {};
  const sheet = items.map(({ arm, q, r }, i) => {
    const name = `j${String(i + 1).padStart(2, "0")}`;
    key[name] = { arm, id: q.id };
    judgments[name] = { cited: null, supported: null, unsupported: null, correct: null, ...(q.max_age_days === undefined ? {} : { fresh: null }), ...(q.kind === "contradiction" ? { both_sides: null } : {}) };
    const expected = q.expected_claims.length ? q.expected_claims.join("; ") : "(none listed: judge by hand)";
    const sources = r.sources.map((s) => `[${s.n}] ${s.title} ${s.url}`).join("\n");
    return `## ${name}\n\n**Question:** ${q.question}\n\n**Expected:** ${expected}\n\n${r.answer}\n\n**Sources:**\n\n${sources || "(none)"}\n`;
  });
  return { key, judgments, sheet: sheet.join("\n---\n\n") };
}

/** The filled sheet back as each arm's judgments; an item without `correct` or a citation count is left unjudged. */
export function unblind(key: Key, filled: Filled): { a: Record<string, Judgment>; b: Record<string, Judgment> } {
  const out: { a: Record<string, Judgment>; b: Record<string, Judgment> } = { a: {}, b: {} };
  for (const [name, { arm, id }] of Object.entries(key)) {
    const j = filled[name];
    if (j && (j.cited !== null || j.correct !== null)) out[arm][id] = j as Judgment;
  }
  return out;
}
