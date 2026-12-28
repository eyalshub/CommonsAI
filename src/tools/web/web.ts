import type { Config } from "../../core/config.ts";
import { spread } from "../../research/evidence.ts";
import { assertPublicUrl, type Lookup } from "../scrape/scrape.ts";

/** The app chat's two web tools (G4): search on the local SearXNG, page text from the extract service. Config: `tools.web`. */
export type WebConfig = NonNullable<Config["tools"]["web"]>;
export type WebDeps = { fetch?: typeof fetch; lookup?: Lookup; now?: () => number };
export type SearchHit = { title: string; url: string; snippet: string; date?: string };
/** `refused`: engines that did not answer, so the hits are only part of what is out there. */
export type SearchAnswer = { hits: SearchHit[]; refused: string[] };
export type SearchFilters = { language?: "he" | "en"; time_range?: "day" | "month" | "year" };

/** The page URL a model may ask for: http(s), no credentials, a public host (the scrape family's own address check). Throws a plain reason. */
export async function checkUrl(raw: string, lookup?: Lookup): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http and https URLs are fetched");
  if (u.username || u.password) throw new Error("a URL with credentials is refused");
  await assertPublicUrl(u.href, lookup);
  return u;
}

const within = (signal: AbortSignal, ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
const reason = (e: unknown) => (e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : String(e));

/** No hits while some engines refused to answer: not the same as "nothing exists". */
export class SearchBlocked extends Error {}
const PAUSE_MS = 60_000;
/** Per SearXNG address: blocked answers in a row, and until when it is left alone. Two in a row, not one: some engine is nearly always refusing, and a rare name can truly have no hits.
 * shortcut: one timer for every engine, replaced by one per engine in the scheduler (plan 2026-12-27-search-fix.md, Task 3). */
const blocks = new Map<string, { row: number; until: number }>();

const CACHE_MS = 600_000;
const CACHE_MAX = 200;
/** Answers with hits, by SearXNG address, query and filters; oldest first. In memory only. */
const cache = new Map<string, { at: number; hits: SearchHit[]; refused: string[] }>();

/** The names in SearXNG's `unresponsive_engines` ([name, reason][]); anything else is none. */
const refusing = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((e) => (Array.isArray(e) && typeof e[0] === "string" ? [e[0].slice(0, 40)] : [])).slice(0, 8) : []);

/** SearXNG's JSON answer as at most `limit` hits with an http(s) url, each page once and no site filling the list. Throws a plain reason (down, slow, not JSON), or SearchBlocked. An answer with hits is kept for 10 minutes. */
export async function searchWeb(cfg: WebConfig, query: string, limit: number, signal: AbortSignal, deps: WebDeps = {}, filters: SearchFilters = {}): Promise<SearchAnswer> {
  const now = deps.now ?? Date.now;
  const params = { ...(filters.language ? { language: filters.language } : {}), ...(filters.time_range ? { time_range: filters.time_range } : {}) };
  const key = JSON.stringify([cfg.searxng_url, query.trim().replace(/\s+/g, " ").toLowerCase(), params]);
  const kept = cache.get(key);
  if (kept && now() - kept.at < CACHE_MS) return { hits: kept.hits.slice(0, limit), refused: kept.refused };
  const block = blocks.get(cfg.searxng_url) ?? { row: 0, until: 0 };
  if (now() < block.until) throw new SearchBlocked("the search engines are blocking requests right now. Do not search again in this reply: open a known URL, or tell the user that search is blocked.");
  let body: unknown;
  try {
    const res = await (deps.fetch ?? fetch)(`${cfg.searxng_url}/search?${new URLSearchParams({ q: query, format: "json", ...params })}`, { signal: within(signal, cfg.timeout_ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new Error(`search is not available (${reason(e)})`);
  }
  const results = (body as { results?: unknown })?.results;
  if (!Array.isArray(results)) throw new Error("search is not available (unexpected answer)");
  const found: SearchHit[] = [];
  for (const r of results as Record<string, unknown>[]) {
    if (typeof r?.url !== "string" || !/^https?:\/\//i.test(r.url)) continue;
    const date = /^\d{4}-\d{2}-\d{2}/.exec(String(r.publishedDate ?? ""))?.[0];
    found.push({ title: String(r.title ?? r.url).slice(0, 200), url: r.url, snippet: String(r.content ?? "").slice(0, 300), ...(date ? { date } : {}) });
  }
  const hits = spread(found);
  const refused = refusing((body as { unresponsive_engines?: unknown }).unresponsive_engines);
  if (!hits.length && refused.length) {
    // only some engines can filter by time, so this says nothing about the rest
    if (filters.time_range) throw new SearchBlocked(`no results, but these search engines refused to answer: ${refused.join(", ")}. This is not evidence that nothing exists. Search once more without time_range, open a known URL, or tell the user that search is blocked.`);
    const row = block.row + 1;
    blocks.set(cfg.searxng_url, row < 2 ? { row, until: 0 } : { row: 0, until: now() + PAUSE_MS });
    throw new SearchBlocked(`no results, but these search engines refused to answer: ${refused.join(", ")}. This is not evidence that nothing exists. Try at most one plainer query, open a known URL, or tell the user that search is blocked.`);
  }
  blocks.delete(cfg.searxng_url);
  if (hits.length) {
    cache.delete(key); // a renewed entry goes to the end of the line
    cache.set(key, { at: now(), hits, refused });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return { hits: hits.slice(0, limit), refused };
}

export type Page = { url: string; title: string; text: string; date: string | null };
/** The page was asked for and gave no text to stand on; `retry`: another reader may still get it. */
export class PageUnreadable extends Error {
  readonly retry: boolean;
  constructor(message: string, retry: boolean) {
    super(message);
    this.retry = retry;
  }
}
const TEXT_MIN = 200;
const WALL = /captcha|enter the characters|verify (that )?you are (a )?human|are you a robot|checking your browser|unusual traffic|enable javascript and cookies|access denied|אינך רובוט/i;

/** Why a page's text cannot be a source, null when it can: the extract service's own note, a robot check (only a short text is one: a long page may write about them), or next to nothing. */
export function unreadable(text: string): string | null {
  const t = text.trim();
  const note = /^\[Page not available: ([^\]]*?)\.? Use another source\.\]$/.exec(t);
  if (note) return note[1]!;
  if (t.length < 2000 && WALL.test(t)) return "the page shows a robot check or refuses readers";
  return t.length < TEXT_MIN ? "the page has almost no text" : null;
}

const PAGE_MS = 1_800_000;
const PAGE_MAX = 50;
/** Pages read, whole, by extract address and URL; oldest first. In memory only: a second question about a page makes no request. */
const pages = new Map<string, { at: number; page: Page }>();
function keepPage(cfg: WebConfig, page: Page, now: () => number): Page {
  const key = `${cfg.extract_url} ${page.url}`;
  pages.delete(key);
  pages.set(key, { at: now(), page });
  if (pages.size > PAGE_MAX) pages.delete(pages.keys().next().value!);
  return page;
}

/** The article text of one public page from the extract service. Throws a plain reason, or PageUnreadable. */
export async function fetchUrl(cfg: WebConfig, rawUrl: string, signal: AbortSignal, deps: WebDeps = {}): Promise<Page> {
  const url = await checkUrl(rawUrl, deps.lookup);
  const now = deps.now ?? Date.now;
  const kept = pages.get(`${cfg.extract_url} ${url.href}`);
  if (kept && now() - kept.at < PAGE_MS) return kept.page;
  let body: unknown;
  try {
    const res = await (deps.fetch ?? fetch)(cfg.extract_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ urls: [url.href] }), signal: within(signal, cfg.timeout_ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new Error(`the page could not be read (${reason(e)})`);
  }
  const page = (Array.isArray(body) ? body[0] : undefined) as { page_content?: unknown; metadata?: { title?: unknown; date?: unknown } } | undefined;
  if (typeof page?.page_content !== "string") throw new Error("the page could not be read (unexpected answer)");
  const why = unreadable(page.page_content);
  if (why) throw new PageUnreadable(`the page could not be read (${why}). It is not a source; use another page`, !/HTTP 4(04|10)|refused|PDF/.test(why));
  const { title, date } = page.metadata ?? {};
  return keepPage(cfg, { url: url.href, title: typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 300) : url.href, text: page.page_content, date: typeof date === "string" ? (/^\d{4}-\d{2}-\d{2}/.exec(date)?.[0] ?? null) : null }, now);
}
