import type { Config } from "../../core/config.ts";
import { assertPublicUrl, type Lookup } from "../scrape/scrape.ts";

/** The app chat's two web tools (G4): search on the local SearXNG, page text from the extract service. Config: `tools.web`. */
export type WebConfig = NonNullable<Config["tools"]["web"]>;
export type WebDeps = { fetch?: typeof fetch; lookup?: Lookup };
export type SearchHit = { title: string; url: string; snippet: string };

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

/** SearXNG's JSON answer as at most `limit` hits with an http(s) url. Throws a plain reason (down, slow, not JSON). */
export async function searchWeb(cfg: WebConfig, query: string, limit: number, signal: AbortSignal, deps: WebDeps = {}): Promise<SearchHit[]> {
  let body: unknown;
  try {
    const res = await (deps.fetch ?? fetch)(`${cfg.searxng_url}/search?${new URLSearchParams({ q: query, format: "json" })}`, { signal: within(signal, cfg.timeout_ms) });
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
    if (hits.length >= limit) break;
  }
  return hits;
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
