import { SearchBlocked, searchWeb, type SearchHit, type WebConfig, type WebDeps } from "./web.ts";

/**
 * The app chat's LinkedIn tools (a port of the Open WebUI LinkedIn Toolkit 3.1.0): profile search and job search, one public profile.
 * No login and no cookies: LinkedIn's terms forbid automated logged-in access. Hosts are fixed (linkedin.com, DuckDuckGo, the SearXNG of `tools.web`).
 */
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const PROFILE_URL = /^https?:\/\/(?:[a-z]{2,3}\.|www\.)?linkedin\.com\/in\/([^/?#\s]+)\/?/i;
const JOB_URL = /^https?:\/\/(?:[a-z]{2,3}\.|www\.)?linkedin\.com\/jobs\/view\//i;
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g; // direction marks LinkedIn puts around Hebrew-locale titles
export const NO_RESULTS_NOTE = "Nothing found. If this repeats, the search engines are probably rate-limited: do not retry the same search; use fetch_url on a known URL instead.";

const clean = (s: string) => s.replace(BIDI, "").replace(/\s+/g, " ").trim();
const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const stripTags = (s: string) => clean(unescapeHtml(s.replace(/<[^>]+>/g, " ")));
const cleanUrl = (u: string) => u.split("?")[0]!.split("#")[0]!.replace(/\/+$/, "");

export function splitTitle(title: string): { name: string; headline?: string } {
  const t = clean(title).replace(/\s*[|\-–]\s*LinkedIn\s*$/, "").trim();
  const parts = t.split(/\s+[-–]\s+/).map((p) => p.trim()).filter(Boolean);
  return { name: parts[0] ?? t, ...(parts.length > 1 ? { headline: parts.slice(1).join(" - ") } : {}) };
}

type Fetched = { status: number; text: string };
/** GET; a network error is status 0. */
async function get(url: string, headers: Record<string, string>, signal: AbortSignal, deps: WebDeps, ms: number): Promise<Fetched> {
  try {
    const res = await (deps.fetch ?? fetch)(url, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) });
    return { status: res.status, text: res.ok ? (await res.text()).slice(0, 2_000_000) : "" };
  } catch {
    return { status: 0, text: "" };
  }
}

/** SearXNG first; DuckDuckGo HTML when SearXNG is down or empty. */
async function search(cfg: WebConfig, q: string, count: number, signal: AbortSignal, deps: WebDeps): Promise<{ items: SearchHit[]; source: string; blocked: boolean }> {
  let blocked = false;
  try {
    const { hits: items } = await searchWeb(cfg, q, count, signal, deps);
    if (items.length) return { items, source: "searxng", blocked };
  } catch (e) {
    blocked = e instanceof SearchBlocked; // fall through to DuckDuckGo
  }
  const { status, text } = await get(`https://html.duckduckgo.com/html/?${new URLSearchParams({ q })}`, { "user-agent": UA }, signal, deps, cfg.timeout_ms);
  const items: SearchHit[] = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)<\/a>(.*?)(?=<a[^>]+class="result__a"|$)/gs;
  for (const m of status === 200 ? text.matchAll(re) : []) {
    let href = unescapeHtml(m[1]!);
    if (href.includes("uddg=")) href = new URL(href, "https://duckduckgo.com").searchParams.get("uddg") ?? href;
    const snip = /class="result__snippet"[^>]*>(.*?)<\/a>/s.exec(m[3]!);
    items.push({ url: href, title: stripTags(m[2]!), snippet: snip ? stripTags(snip[1]!) : "" });
  }
  return { items: items.slice(0, count), source: "duckduckgo", blocked: blocked && !items.length };
}

export async function searchProfiles(cfg: WebConfig, query: string, count: number, signal: AbortSignal, deps: WebDeps = {}): Promise<Record<string, unknown>> {
  const q = clean(query);
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];
  let source = "searxng";
  const queries = [`site:linkedin.com/in ${q}`, `linkedin.com/in "${q}"`, `${q} linkedin`]; // each only when the one before found nothing
  for (const [i, sq] of queries.entries()) {
    const r = await search(cfg, sq, count * 2, signal, deps);
    if (r.blocked) break; // more queries would only add to the block
    if (r.items.length) source = r.source;
    for (const it of r.items) {
      const m = PROFILE_URL.exec(it.url);
      if (!m || seen.has(m[1]!.toLowerCase())) continue;
      seen.add(m[1]!.toLowerCase());
      out.push({ url: cleanUrl(it.url), ...splitTitle(it.title), snippet: clean(it.snippet) });
      if (out.length >= count) break;
    }
    if (out.length >= count || (i === 0 && out.length)) break;
  }
  return out.length ? { results: out, source } : { results: [], note: NO_RESULTS_NOTE };
}

function personFromJsonLd(page: string): Record<string, unknown> {
  for (const m of page.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)) {
    let doc: any;
    try {
      doc = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    const nodes: any[] = Array.isArray(doc) ? doc : doc && typeof doc === "object" ? doc["@graph"] ?? [doc] : [];
    for (const n of nodes) {
      if (n?.["@type"] !== "Person") continue;
      const works = [n.worksFor ?? []].flat().filter((w: any) => w?.name).map((w: any) => w.name);
      const jt = Array.isArray(n.jobTitle) ? n.jobTitle[0] : n.jobTitle;
      const fields = { name: n.name, headline: n.description || jt, companies: works.length ? works : undefined, location: n.address?.addressLocality };
      return Object.fromEntries(Object.entries(fields).filter(([, v]) => v));
    }
  }
  return {};
}

const meta = (page: string, prop: string) => {
  const m = new RegExp(`<meta[^>]+(?:name|property)="${prop}"[^>]+content="([^"]*)"`, "i").exec(page);
  return m ? clean(unescapeHtml(m[1]!)) : undefined;
};

export async function getProfile(cfg: WebConfig, url: string, signal: AbortSignal, deps: WebDeps = {}): Promise<Record<string, unknown>> {
  const m = PROFILE_URL.exec(url.trim());
  if (!m) return { error: "not a LinkedIn profile URL (https://www.linkedin.com/in/<name>)" };
  const slug = m[1]!;
  const canon = `https://www.linkedin.com/in/${slug}`;
  const profile: Record<string, unknown> = { url: canon };
  const sources: string[] = [];
  const { status, text: page } = await get(canon, { "user-agent": UA, "accept-language": "en-US,en;q=0.8", accept: "text/html" }, signal, deps, cfg.timeout_ms);
  if (status === 200 && page) {
    const data = personFromJsonLd(page);
    const h1 = /<h1[^>]*>(.*?)<\/h1>/s.exec(page);
    data.name ??= splitTitle(meta(page, "og:title") ?? "").name || (h1 ? stripTags(h1[1]!) : undefined);
    const about = meta(page, "description") ?? meta(page, "og:description");
    if (about) data.about = about.slice(0, 800);
    Object.assign(profile, Object.fromEntries(Object.entries(data).filter(([, v]) => v)));
    sources.push("linkedin");
  } else if (status === 403 || status === 429 || status === 999) {
    profile.warning = `LinkedIn refused the page (HTTP ${status}); filled from search results`;
  }
  if (!profile.name) {
    const r = await search(cfg, `site:linkedin.com/in ${slug}`, 5, signal, deps);
    const hit = r.items.find((it) => PROFILE_URL.exec(it.url)?.[1]?.toLowerCase() === slug.toLowerCase());
    if (hit) {
      Object.assign(profile, splitTitle(hit.title), { snippet: clean(hit.snippet) });
      sources.push(r.source);
    }
  }
  return sources.length ? { ...profile, sources } : { ...profile, error: "nothing public found for this profile" };
}

function parseJobs(page: string): Record<string, string>[] {
  const jobs: Record<string, string>[] = [];
  for (const card of page.split(/<li[\s>]/).slice(1)) {
    const link = /class="base-card__full-link[^"]*"[^>]*href="([^"]+)"/.exec(card) ?? /href="(https:\/\/[^"]*linkedin\.com\/jobs\/view\/[^"]+)"/.exec(card);
    const title = /class="base-search-card__title[^"]*"[^>]*>(.*?)<\/h3>/s.exec(card);
    if (!link || !title) continue;
    const company = /class="base-search-card__subtitle[^"]*"[^>]*>(.*?)<\/h4>/s.exec(card);
    const place = /class="job-search-card__location[^"]*"[^>]*>(.*?)<\/span>/s.exec(card);
    const when = /<time[^>]*datetime="([^"]+)"/.exec(card);
    const job = { url: cleanUrl(unescapeHtml(link[1]!)), title: stripTags(title[1]!), company: company ? stripTags(company[1]!) : "", location: place ? stripTags(place[1]!) : "", posted: when?.[1] ?? "" };
    jobs.push(Object.fromEntries(Object.entries(job).filter(([, v]) => v)));
  }
  return jobs;
}

export async function searchJobs(cfg: WebConfig, keywords: string, location: string, count: number, signal: AbortSignal, deps: WebDeps = {}): Promise<Record<string, unknown>> {
  const q = new URLSearchParams({ keywords, location, start: "0" });
  const { status, text } = await get(`https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${q}`, { "user-agent": UA, "accept-language": "en-US,en;q=0.8" }, signal, deps, cfg.timeout_ms);
  const jobs = status === 200 ? parseJobs(text) : [];
  if (jobs.length) return { results: jobs.slice(0, count), source: "linkedin_jobs" };
  const r = await search(cfg, `site:linkedin.com/jobs/view ${keywords} ${location}`.trim(), count * 2, signal, deps);
  const found = r.items.filter((it) => JOB_URL.test(it.url)).map((it) => ({ url: cleanUrl(it.url), title: it.title.replace(/\s*\|\s*LinkedIn\s*$/, ""), snippet: it.snippet }));
  return found.length ? { results: found.slice(0, count), source: r.source } : { results: [], note: `no jobs found (LinkedIn HTTP ${status}). ${NO_RESULTS_NOTE}` };
}
