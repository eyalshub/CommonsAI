/**
 * `research_search`: code searches and reads, Jev ranks and filters, the model gets a few passages.
 * Search, read and Jev are injected. Jev is a helper, never a gate: any failure keeps search order and BM25.
 */
import { canonicalUrl, sourceKind, spread, type SourceBook } from "../../research/evidence.ts";
import { bestParts, chunksOf } from "../../research/passages.ts";
import type { JevPost } from "../../routing/jev.ts";
import { SearchBlocked, type Page, type SearchAnswer, type SearchFilters, type SearchHit } from "../web/web.ts";

export { RESEARCH_CAP } from "../../core/tool-name.ts";

export type ResearchArgs = { question: string; queries: string[] } & SearchFilters;
export type ResearchDeps = {
  search(query: string, filters: SearchFilters): Promise<SearchAnswer>;
  read(url: string, query: string): Promise<Page>;
  ask: ((state: unknown, questions: Record<string, unknown>) => Promise<JevPost>) | null;
  hasSecret(text: string): boolean;
  mask(text: string): string;
  book: SourceBook;
};
/** `parts`: the kept passages in page order, `p` how much each helps (the cap drops the lowest first). */
export type ResearchSource = { n: number; url: string; title: string; text: string; date: string | null; parts: { text: string; p: number }[] };
export type ResearchOutcome = {
  sources: ResearchSource[];
  leads: { title: string; url: string; snippet: string }[]; // when not covered: top candidates that are no source
  notCovered: boolean;
  refused: string[]; // engines that did not answer
  stats: { queries: number; candidates: number; pagesTried: number; pagesRead: number; jevTokens: number; usd: number; ms: number; jevError: string | null; stop: "enough" | "read_all" | "no_candidates" };
};

const CANDIDATES = 20;
const SOURCES = 3;
const EXTRA_READS = 2;
const PARTS = 6;
const LEADS = 5;
const LEAD_URL_MAX = 500; // a longer address could push the leads past the cap
const PART_P = 0.5;
const ENOUGH_P = 0.5; // unmeasured guess: the Task 0 probe judged single passages only

const LEVELS = ["unrelated to the question", "same topic, but no answer", "partly answers the question", "likely answers it directly, from a good source"];

type Read = { n: number; url: string; title: string; date: string | null; chunks: string[]; best: number[] };

export async function research(args: ResearchArgs, deps: ResearchDeps): Promise<ResearchOutcome> {
  if (args.queries.some((q) => deps.hasSecret(q))) throw new Error("the query holds a secret; rephrase it without it");
  const t0 = performance.now();
  const stats: ResearchOutcome["stats"] = { queries: 0, candidates: 0, pagesTried: 0, pagesRead: 0, jevTokens: 0, usd: 0, ms: 0, jevError: null, stop: "read_all" };

  const filters: SearchFilters = { ...(args.language ? { language: args.language } : {}), ...(args.time_range ? { time_range: args.time_range } : {}) };
  const found: SearchHit[] = [];
  const refused = new Set<string>();
  for (const query of args.queries) {
    try {
      const answer = await deps.search(query, filters);
      stats.queries++;
      found.push(...answer.hits);
      for (const engine of answer.refused) refused.add(engine);
    } catch (e) {
      if (!found.length) throw e;
      refused.add(e instanceof SearchBlocked ? "the engines blocked a later query" : "a later query failed");
      break;
    }
  }
  let candidates = spread(found).slice(0, CANDIDATES);
  stats.candidates = candidates.length;
  const question = deps.mask(args.question);

  /** The answers, or null: Jev is off, or failed once and is not asked again. */
  const ask = async (state: object, questions: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    if (stats.jevError) return null;
    const r = deps.ask ? await deps.ask({ question, ...state }, questions) : null;
    if (!r?.ok) {
      stats.jevError = r ? r.error : "jev.off";
      return null;
    }
    stats.jevTokens += r.inputTokens;
    stats.usd += r.costUsd;
    return r.answers;
  };
  /** One number per question, in order; null (and Jev off) when any is missing. */
  const values = (answers: Record<string, unknown> | null, ids: string[], field: "score" | "noul"): number[] | null => {
    if (!answers) return null;
    const out = ids.map((id) => (answers[id] as Record<string, unknown> | undefined)?.[field]);
    if (out.every((v) => typeof v === "number" && Number.isFinite(v))) return out as number[];
    stats.jevError = "jev.unreadable";
    return null;
  };

  if (candidates.length) {
    const ids = candidates.map((_, i) => `c${i}`);
    const scores = values(
      await ask(
        { candidates: candidates.map((c) => ({ title: deps.mask(c.title), snippet: deps.mask(c.snippet), kind: sourceKind(c.url), date: c.date ?? null })) },
        Object.fromEntries(ids.map((id, i) => [id, { type: "score", instructions: `How well would the page \`candidates[${i}]\` answer \`question\`? Judge its title, snippet, site kind and date.`, criteria: LEVELS }])),
      ),
      ids,
      "score",
    );
    if (scores) candidates = candidates.map((c, i) => ({ c, score: scores[i]! })).sort((a, b) => b.score - a.score).map((x) => x.c);
  } else stats.stop = "no_candidates";

  const about = `${args.question} ${args.queries.join(" ")}`;
  let next = 0;
  /** The next `want` readable pages in rank order; a page that fails or copies another is replaced. */
  const readPages = async (want: number): Promise<Read[]> => {
    const out: Read[] = [];
    while (out.length < want && next < candidates.length) {
      const batch = candidates.slice(next, next + want - out.length);
      next += batch.length;
      stats.pagesTried = next;
      // the queries, not the question: a second reader may send them on, and only they passed the secret check
      const pages = await Promise.allSettled(batch.map((c) => deps.read(c.url, args.queries.join(" "))));
      pages.forEach((r, i) => {
        if (r.status === "rejected") return;
        stats.pagesRead++;
        const page = r.value;
        const n = deps.book.number(page.url);
        if (deps.book.repeats(n, page.text) !== null) return;
        const chunks = chunksOf(page.text);
        const matched = bestParts(page.text, about, PARTS);
        // no shared word (a page in another language): its first parts, and Jev judges them
        out.push({ n, url: page.url, title: page.title, date: page.date ?? batch[i]!.date ?? null, chunks, best: matched.length ? matched : chunks.slice(0, PARTS).map((_, k) => k) });
      });
    }
    return out;
  };

  /** Each page's parts that help, in page order; without Jev, BM25's parts. A page with none is dropped. */
  const filter = async (pages: Read[]): Promise<ResearchSource[]> => {
    const all = pages.flatMap((page) => page.best.map((i) => ({ page, i })));
    const ids = all.map((_, k) => `p${k}`);
    const ps = all.length
      ? values(
          await ask(
            { parts: all.map((x) => ({ text: deps.mask(x.page.chunks[x.i]!) })) },
            Object.fromEntries(ids.map((id, k) => [id, { type: "noul", instructions: `Does \`parts[${k}].text\` help answer \`question\`?` }])),
          ),
          ids,
          "noul",
        )
      : null;
    return pages.flatMap((page) => {
      const parts = all
        .map((x, k) => ({ ...x, p: ps ? ps[k]! : 1 - page.best.indexOf(x.i) / PARTS }))
        .filter((x) => x.page === page && (!ps || x.p >= PART_P))
        .sort((a, b) => a.i - b.i)
        .map((x) => ({ text: page.chunks[x.i]!, p: x.p }));
      const { n, url, title, date } = page;
      return parts.length ? [{ n, url, title, date, parts, text: parts.map((x) => x.text).join("\n\n") }] : [];
    });
  };
  let judged = false; // Jev has answered "do these cover it": a later failure does not take that back
  const enough = async (sources: ResearchSource[]): Promise<boolean> => {
    if (!sources.length) return false;
    const p = values(
      await ask({ parts: sources.flatMap((s) => s.parts.map((x) => ({ text: deps.mask(x.text) }))) }, { enough: { type: "noul", instructions: "Do `parts` answer `question`?" } }),
      ["enough"],
      "noul",
    );
    judged ||= p !== null;
    return p !== null && p[0]! >= ENOUGH_P;
  };

  let sources = await filter(await readPages(SOURCES));
  let covered = await enough(sources);
  if (!covered && !stats.jevError) {
    const more = await readPages(EXTRA_READS);
    const added = more.length ? await filter(more) : [];
    // Jev failed on the extra pages: they were never judged, so the judged sources stay as they are
    if (more.length && !stats.jevError) {
      const best = (s: ResearchSource) => Math.max(...s.parts.map((x) => x.p));
      const both = [...sources, ...added];
      const keep = new Set([...both].sort((a, b) => best(b) - best(a)).slice(0, SOURCES));
      sources = both.filter((s) => keep.has(s));
      covered = await enough(sources);
    }
  }
  if (covered) stats.stop = "enough";
  stats.ms = Math.round(performance.now() - t0);
  // nothing to read from is not covered, whatever Jev did; no candidates at all is "no results"
  const notCovered = candidates.length > 0 && (!sources.length || (!covered && judged));
  const given = new Set(sources.map((s) => canonicalUrl(s.url)));
  const leads = notCovered
    ? candidates.filter((c) => !given.has(canonicalUrl(c.url)) && c.url.length <= LEAD_URL_MAX).slice(0, LEADS).map((c) => ({ title: c.title, url: c.url, snippet: c.snippet }))
    : [];
  return { sources, leads, notCovered, refused: [...refused], stats };
}

/** Why the result does not answer, with how much was actually read. */
function uncovered(o: ResearchOutcome): string {
  const read = `not covered: ${o.stats.pagesRead} of ${o.stats.pagesTried} pages could be read`;
  if (o.sources.length) return `${read}, and they do not answer the question; say what is missing`;
  return `${read}${o.stats.pagesRead ? ", and none holds a passage that answers" : ""}; nothing here is a source, say what is missing`;
}

const notes = (o: ResearchOutcome): string =>
  [
    o.notCovered ? uncovered(o) : "",
    o.leads.length ? ["[Leads only, not sources: open one with fetch_url before you state or cite anything from it.]", ...o.leads.map((l) => `- ${l.title}\n${l.url}\n${l.snippet}`)].join("\n") : "",
    o.refused.length ? `[Partial coverage: ${o.refused.join(", ")}. Something missing here is not evidence that it does not exist.]` : "",
    o.stats.jevError ? "[ranked without Jev]" : "",
  ].filter(Boolean).join("\n");

/** One block per source, at most an even share of `cap` each, whole parts only: what the model reads of that page. */
export function sourceBlocks(o: ResearchOutcome, cap: number): string[] {
  const share = Math.floor((cap - notes(o).length) / (o.sources.length || 1)) - 2; // 2: the blank line between blocks
  return o.sources.map((s) => {
    const head = [`[${s.n}] ${s.title}`, s.url, [s.date ? `Published: ${s.date}` : "Published: no date found", sourceKind(s.url)].filter(Boolean).join(" · ")].join("\n");
    let left = share - head.length;
    const kept = new Set<number>();
    for (const [i, part] of s.parts.map((x, i) => [i, x] as const).sort((a, b) => b[1].p - a[1].p)) {
      if (part.text.length + 2 > left) continue;
      kept.add(i);
      left -= part.text.length + 2;
    }
    return [head, ...s.parts.filter((_, i) => kept.has(i)).map((x) => x.text)].join("\n\n").slice(0, share);
  });
}

export function packageText(o: ResearchOutcome, cap: number): string {
  return [...sourceBlocks(o, cap), notes(o)].filter(Boolean).join("\n\n") || "No results.";
}
