import type { Config } from "../../core/config.ts";
import { assertPublicUrl, type Lookup } from "../scrape/scrape.ts";

/** The app chat's two web tools (G4): search on the local SearXNG, page text from the extract service. Config: `tools.web`. */
export type WebConfig = NonNullable<Config["tools"]["web"]>;
export type WebDeps = { fetch?: typeof fetch; lookup?: Lookup; now?: () => number };
export type SearchHit = { title: string; url: string; snippet: string };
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
const cache = new Map<string, { at: number; hits: SearchHit[] }>();

/** The names in SearXNG's `unresponsive_engines` ([name, reason][]); anything else is none. */
const refusing = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((e) => (Array.isArray(e) && typeof e[0] === "string" ? [e[0].slice(0, 40)] : [])).slice(0, 8) : []);

/** SearXNG's JSON answer as at most `limit` hits with an http(s) url. Throws a plain reason (down, slow, not JSON), or SearchBlocked. An answer with hits is kept for 10 minutes. */
export async function searchWeb(cfg: WebConfig, query: string, limit: number, signal: AbortSignal, deps: WebDeps = {}, filters: SearchFilters = {}): Promise<SearchHit[]> {
  const now = deps.now ?? Date.now;
  const params = { ...(filters.language ? { language: filters.language } : {}), ...(filters.time_range ? { time_range: filters.time_range } : {}) };
  const key = JSON.stringify([cfg.searxng_url, query.trim().replace(/\s+/g, " ").toLowerCase(), params]);
  const kept = cache.get(key);
  if (kept && now() - kept.at < CACHE_MS) return kept.hits.slice(0, limit);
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
  const hits: SearchHit[] = [];
  for (const r of results as Record<string, unknown>[]) {
    if (typeof r?.url !== "string" || !/^https?:\/\//i.test(r.url)) continue;
    hits.push({ title: String(r.title ?? r.url).slice(0, 200), url: r.url, snippet: String(r.content ?? "").slice(0, 300) });
  }
  const refused = hits.length ? [] : refusing((body as { unresponsive_engines?: unknown }).unresponsive_engines);
  if (refused.length) {
    // only some engines can filter by time, so this says nothing about the rest
    if (filters.time_range) throw new SearchBlocked(`no results, but these search engines refused to answer: ${refused.join(", ")}. This is not evidence that nothing exists. Search once more without time_range, open a known URL, or tell the user that search is blocked.`);
    const row = block.row + 1;
    blocks.set(cfg.searxng_url, row < 2 ? { row, until: 0 } : { row: 0, until: now() + PAUSE_MS });
    throw new SearchBlocked(`no results, but these search engines refused to answer: ${refused.join(", ")}. This is not evidence that nothing exists. Try at most one plainer query, open a known URL, or tell the user that search is blocked.`);
  }
  blocks.delete(cfg.searxng_url);
  if (hits.length) {
    cache.delete(key); // a renewed entry goes to the end of the line
    cache.set(key, { at: now(), hits });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return hits.slice(0, limit);
}

/** The article text of one public page from the extract service. Throws a plain reason. */
export async function fetchUrl(cfg: WebConfig, rawUrl: string, signal: AbortSignal, deps: WebDeps = {}): Promise<{ url: string; title: string; text: string }> {
  const url = await checkUrl(rawUrl, deps.lookup);
  let body: unknown;
  try {
    const res = await (deps.fetch ?? fetch)(cfg.extract_url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ urls: [url.href] }), signal: within(signal, cfg.timeout_ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    throw new Error(`the page could not be read (${reason(e)})`);
  }
  const page = (Array.isArray(body) ? body[0] : undefined) as { page_content?: unknown; metadata?: { title?: unknown } } | undefined;
  if (typeof page?.page_content !== "string") throw new Error("the page could not be read (unexpected answer)");
  return { url: url.href, title: typeof page.metadata?.title === "string" ? page.metadata.title : url.href, text: page.page_content };
}
