/** Do the numbers and quotes of a reply stand in the pages it cites? No model call, and no judgment of meaning: a value that is missing may also be rounded or computed. */
export type Missing = { n: number[]; values: string[] };
export type Verdict = { cited: number[]; unknown: number[]; missing: Missing[] };

const CITE = /(?<!\w)\[(\d{1,3}(?:\s*,\s*\d{1,3})*)\]/g;
const SCALE: [RegExp, number][] = [[/^(k|thousand|אלף|אלפים)$/i, 1e3], [/^(M|million|מיליון|מליון)$/, 1e6], [/^(B|billion|מיליארד)$/, 1e9]];
const NUMBER = /([$€£₪]\s?)?(\d+(?:[.,]\d+)*)(\s?%|(?:\s|-)?(?:thousand|million|billion|אלפים|אלף|מיליון|מליון|מיליארד)(?!\p{L})|[kMB](?![\p{L}\p{N}]))?/gu;
/** A quotation with its citation right behind it: other words in quotes are often the model's own (a headline it proposes). A mark inside a word (ש"ח) opens nothing. */
const QUOTED = /(?:(?<![\p{L}\p{N}])"([^"\n]{12,300})"|“([^”\n]{12,300})”|«([^»\n]{12,300})»)[\s.,;:!?]{0,3}(?=\[\d)/gu;
type Num = { raw: string; key: string; value: number | null; slack: number; marked: boolean };

/** A number as a value: `1,000` is 1000, `3,5` is 3.5, `12 אלף` is 12000; `22.18.0` stays a text. */
function numbers(text: string): Num[] {
  return [...text.matchAll(NUMBER)].map((m) => {
    const digits = m[2]!;
    const plain = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(digits) ? digits.replace(/,/g, "") : digits.replace(",", ".");
    const unit = (m[3] ?? "").trim().replace(/^-/, "");
    const by = SCALE.find(([re]) => re.test(unit))?.[1] ?? 1;
    const value = /^\d+(\.\d+)?$/.test(plain) ? Number(plain) * by : null;
    const decimals = plain.split(".")[1]?.length ?? 0;
    return { raw: m[0].trim(), key: digits, value, slack: by === 1 ? 1e-9 : (by * 10 ** -decimals) / 2, marked: !!m[1] || !!m[3] || digits !== String(Number(digits)) };
  });
}

const flat = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Sentences and lines; a citation that follows the full stop stays with the sentence before it. */
function claims(answer: string): string[] {
  const text = answer.replace(/```[\s\S]*?(```|$)/g, "\n").replace(/`[^`\n]*`/g, " ").replace(/https?:\/\/\S+/g, " ");
  return text.split("\n").flatMap((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").replace(/([.!?])((?:\s*\[\d[\d\s,]*\])+)/g, "$2$1").split(/(?<=[.!?])\s+/));
}

/**
 * @param read the text of each page as the model got it, by number
 * @param known every number the reply may cite; one without a text (opened for an earlier reply) is not judged
 * @param leads the search snippets: a number with no citation that only they hold was never read on a page
 */
export function verifyReply(answer: string, read: Map<number, string>, known: Set<number>, leads: string): Verdict {
  const cited = new Set<number>();
  const unknown = new Set<number>();
  const missing: Missing[] = [];
  const parsed = new Map([...read].map(([n, t]) => [n, { nums: numbers(t), flat: flat(t) }]));
  const holds = (nums: Num[], x: Num) => nums.some((y) => y.key === x.key || (x.value !== null && y.value !== null && Math.abs(x.value - y.value) <= x.slack));
  const everyRead = [...parsed.values()].flatMap((p) => p.nums);
  const leadNums = numbers(leads);
  for (const claim of claims(answer)) {
    const ns = [...new Set([...claim.matchAll(CITE)].flatMap((m) => m[1]!.split(",").map(Number)))];
    for (const n of ns) (known.has(n) ? cited : unknown).add(n);
    const body = claim.replace(CITE, " ");
    const nums = numbers(body).filter((x) => x.marked || x.value === null || x.value > 12); // a bare small count is wording, not a fact to look up
    if (!ns.length) {
      const values = nums.filter((x) => (x.marked || (x.value ?? 0) >= 2100) && holds(leadNums, x) && !holds(everyRead, x)).map((x) => x.raw);
      if (values.length) missing.push({ n: [], values });
      continue;
    }
    const mine = ns.filter((n) => known.has(n));
    if (!mine.length || mine.some((n) => !parsed.has(n))) continue;
    const pages = mine.map((n) => parsed.get(n)!);
    const quotes = [...claim.matchAll(QUOTED)].map((m) => (m[1] ?? m[2] ?? m[3])!.trim()).filter((q) => q.includes(" "));
    const values = [...nums.filter((x) => !pages.some((p) => holds(p.nums, x))).map((x) => x.raw), ...quotes.filter((q) => !pages.some((p) => p.flat.includes(flat(q))))];
    if (values.length) missing.push({ n: mine, values });
  }
  return { cited: [...cited].sort((a, b) => a - b), unknown: [...unknown].sort((a, b) => a - b), missing };
}
