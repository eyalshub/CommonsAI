/**
 * Research filter Task 0: does Jev put the right Hebrew passage first, and does BM25 alone?
 * `node scripts/research/jev-probe.ts [data file]` checks the data file (free); `--yes` calls Jev (PAID, ask the user first).
 */
import { readFileSync } from "node:fs";
import { loadConfig, loadDotEnv } from "../../src/core/config.ts";
import { tokens } from "../../src/research/tokens.ts";

const CAP_USD = 0.01;
const file = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "evals/research/jev-probe.he.json";
type Item = { question: string; right: string; wrong: string[] };
const items = JSON.parse(readFileSync(file, "utf8")) as Item[];
if (!items.every((i) => i.question && i.right && i.wrong.length === 5)) throw new Error("each item needs question, right and 5 wrong");

/** Fixed seed, so a re-run shuffles the same way. */
let seed = 1;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const shuffle = <T>(a: T[]) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
const sets = items.map((i) => ({ ...i, passages: shuffle([i.right, ...i.wrong]) }));

/** The scoring of packPassages (src/research/passages.ts), over the six passages. */
function bm25(query: string, docs: string[]): number[] {
  const words = docs.map(tokens);
  const avg = words.reduce((n, w) => n + w.length, 0) / words.length || 1;
  const score = docs.map(() => 0);
  for (const q of new Set(tokens(query))) {
    const tf = words.map((w) => w.filter((x) => x === q).length);
    const df = tf.filter(Boolean).length;
    const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
    tf.forEach((f, i) => (score[i]! += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * words[i]!.length) / avg))));
  }
  return score;
}
/** Right passage strictly above every other; a tie is a miss, so BM25 gets no luck from the order. */
const top1 = (scores: number[], right: number) => scores.every((s, i) => i === right || s < scores[right]!);

if (!process.argv.includes("--yes")) {
  console.log(`${sets.length} items, ${sets.length * 6} judgments, ${JSON.stringify(sets).length} characters. Nothing sent; --yes is paid.`);
  process.exit(0);
}

loadDotEnv(".env");
const cfg = loadConfig("commons.yaml", process.env, { allowMissingKeys: true }).routing.jev;
if (!cfg?.key) throw new Error("routing.jev with a key is needed");

let inputTokens = 0;
let usd = 0;
let jevRight = 0;
let bm25Right = 0;
const times: number[] = [];
for (const [n, set] of sets.entries()) {
  // stop before a request that could pass the cap: the next one is priced like the largest possible (every character a token)
  if (usd + (JSON.stringify(set).length * 3 * cfg.price_in_per_mtok) / 1e6 > CAP_USD) throw new Error(`cap ${CAP_USD} USD: stopped at item ${n + 1}`);
  const right = set.passages.indexOf(set.right);
  const questions = Object.fromEntries(set.passages.map((_, i) => [`p${i}`, { type: "noul", instructions: `Does \`passages[${i}]\` help answer \`question\`?` }]));
  const t0 = performance.now();
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.key}`, "content-type": "application/json" },
    body: JSON.stringify({ model: cfg.model, state: { question: set.question, passages: set.passages }, questions }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`item ${n + 1}: jev.http_${res.status}`); // the body is never read: it may echo the key
  const json = (await res.json()) as { usage: { input_tokens: number }; answers: Record<string, { noul: number }> };
  times.push(Math.round(performance.now() - t0));
  const p = set.passages.map((_, i) => json.answers[`p${i}`]?.noul);
  if (!p.every((x) => typeof x === "number") || typeof json.usage?.input_tokens !== "number") throw new Error(`item ${n + 1}: jev.unreadable`);
  inputTokens += json.usage.input_tokens;
  usd += (json.usage.input_tokens * cfg.price_in_per_mtok) / 1e6;
  const jevOk = top1(p as number[], right);
  const bmOk = top1(bm25(set.question, set.passages), right);
  jevRight += Number(jevOk);
  bm25Right += Number(bmOk);
  const bestWrong = Math.max(...(p as number[]).filter((_, i) => i !== right));
  console.log(`${n + 1}\tjev ${jevOk ? "ok" : "MISS"}\tbm25 ${bmOk ? "ok" : "MISS"}\tright ${p[right]!.toFixed(3)}\tbest wrong ${bestWrong.toFixed(3)}`);
  if (!jevOk) console.log(`  preferred (${bestWrong.toFixed(3)}): ${set.passages[(p as number[]).findIndex((x, i) => i !== right && x === bestWrong)]}`);
}
times.sort((a, b) => a - b);
const median = (times[Math.floor((times.length - 1) / 2)]! + times[Math.ceil((times.length - 1) / 2)]!) / 2;
console.log(`top-1: jev ${jevRight}/${sets.length}, bm25 ${bm25Right}/${sets.length}\ntokens ${inputTokens}, USD ${usd.toFixed(6)}, median ${median} ms`);
