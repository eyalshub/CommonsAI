/** The app chat's Wikipedia tools: `wikipedia_search` (titles) and `wikipedia_lookup` (one article at three detail levels). Talks only to `<lang>.wikipedia.org`. */
export type WikiDeps = { fetch?: typeof fetch };
export type WikiHit = { title: string; snippet: string; url: string };
export type WikiArticle = { title: string; url: string; text: string; truncated: boolean } | { title: string; disambiguation: true; options: WikiHit[] };

export const DETAIL_CHARS = { brief: 600, standard: 4000, full: 12000 } as const;
export type Detail = keyof typeof DETAIL_CHARS;
const LANG = /^[a-z]{2,3}(-x)?$/; // goes into the host name
const reason = (e: unknown) => (e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : e.message) : String(e));
const UA = { "user-agent": "commons-gateway/1 (local chat tool)" };

function host(lang: string): string {
  if (!LANG.test(lang)) throw new Error("language must be a code like en, he, de");
  return `https://${lang}.wikipedia.org`;
}

async function getJson(url: string, signal: AbortSignal, deps: WikiDeps): Promise<Record<string, any>> {
  try {
    const res = await (deps.fetch ?? fetch)(url, { headers: UA, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    if (res.status === 404) return { missing: true };
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Record<string, any>;
  } catch (e) {
    throw new Error(`Wikipedia is not available (${reason(e)})`);
  }
}

const pageUrl = (lang: string, title: string) => `${host(lang)}/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
const plain = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#039;/g, "'").replace(/\s+/g, " ").trim();

export async function wikiSearch(query: string, lang: string, limit: number, signal: AbortSignal, deps: WikiDeps = {}): Promise<WikiHit[]> {
  const q = new URLSearchParams({ action: "query", list: "search", srsearch: query, srlimit: String(limit), format: "json", srprop: "snippet" });
  const body = await getJson(`${host(lang)}/w/api.php?${q}`, signal, deps);
  const rows = (body.query?.search ?? []) as { title: string; snippet?: string }[];
  return rows.map((r) => ({ title: r.title, snippet: plain(r.snippet ?? "").slice(0, 200), url: pageUrl(lang, r.title) }));
}

/** The best article for `query`; a disambiguation page comes back as its options. `detail`: brief = the summary, standard = the intro, full = the whole text, each cut. */
export async function wikiLookup(query: string, lang: string, detail: Detail, signal: AbortSignal, deps: WikiDeps = {}): Promise<WikiArticle | null> {
  const direct = await getJson(`${host(lang)}/api/rest_v1/page/summary/${encodeURIComponent(query.replace(/ /g, "_"))}?redirect=true`, signal, deps);
  let title: string | undefined = direct.missing ? undefined : direct.title;
  let summary: string = direct.extract ?? "";
  let disambiguation = direct.type === "disambiguation";
  if (!title) {
    const [first] = await wikiSearch(query, lang, 1, signal, deps);
    if (!first) return null;
    const s = await getJson(`${host(lang)}/api/rest_v1/page/summary/${encodeURIComponent(first.title.replace(/ /g, "_"))}?redirect=true`, signal, deps);
    title = s.title ?? first.title;
    summary = s.extract ?? "";
    disambiguation = s.type === "disambiguation";
  }
  if (disambiguation) return { title: title!, disambiguation: true, options: (await wikiSearch(title!, lang, 6, signal, deps)).filter((h) => h.title !== title) };
  let text = summary;
  if (detail !== "brief") {
    const q = new URLSearchParams({ action: "query", prop: "extracts", explaintext: "1", redirects: "1", titles: title!, format: "json", ...(detail === "standard" ? { exintro: "1" } : {}) });
    const body = await getJson(`${host(lang)}/w/api.php?${q}`, signal, deps);
    const page = Object.values((body.query?.pages ?? {}) as Record<string, { extract?: string }>)[0];
    if (page?.extract) text = page.extract;
  }
  const max = DETAIL_CHARS[detail];
  return { title: title!, url: pageUrl(lang, title!), text: text.slice(0, max), truncated: text.length > max };
}
