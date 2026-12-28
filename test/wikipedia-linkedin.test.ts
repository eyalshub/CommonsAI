import { expect, test } from "vitest";
import { chatTools, type ToolCtx } from "../src/app/chat-tools.ts";
import type { Config } from "../src/core/config.ts";
import { SourceBook } from "../src/research/evidence.ts";
import { getProfile, searchJobs, searchProfiles, splitTitle } from "../src/tools/web/linkedin.ts";
import { wikiLookup, wikiSearch } from "../src/tools/web/wikipedia.ts";

const signal = new AbortController().signal;
const WEB = { enabled: true, searxng_url: "http://searx.test", extract_url: "http://x.test", timeout_ms: 2000, max_chars: 5000 };
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
/** A fake network: the first matching route answers; anything else is a refused connection. */
const net = (routes: [RegExp, () => Response][], seen: string[] = []) =>
  (async (url: string | URL | Request) => {
    const u = String(url);
    seen.push(u);
    const r = routes.find(([re]) => re.test(u));
    if (!r) throw new Error("refused");
    return r[1]();
  }) as typeof fetch;

test("wikipedia: the language goes into the host, so a bad code is refused before any request", async () => {
  const seen: string[] = [];
  await expect(wikiSearch("x", "en.evil.com/", 3, signal, { fetch: net([], seen) })).rejects.toThrow(/language/);
  expect(seen).toEqual([]);
});

test("wikipedia lookup: brief is the summary, standard fetches the intro, a disambiguation returns options, a miss is null", async () => {
  const f = net([
    [/page\/summary\/Paris/, () => json({ title: "Paris", extract: "Paris is the capital.", type: "standard" })],
    [/action=query&prop=extracts/, () => json({ query: { pages: { "1": { extract: "Paris is the capital and largest city of France." } } } })],
    [/page\/summary\/Mercury/, () => json({ title: "Mercury", extract: "may refer to", type: "disambiguation" })],
    [/list=search&srsearch=Mercury/, () => json({ query: { search: [{ title: "Mercury (planet)", snippet: "the <b>planet</b>" }, { title: "Mercury", snippet: "self" }] } })],
    [/page\/summary\/Nope/, () => json({}, 404)],
    [/list=search&srsearch=Nope/, () => json({ query: { search: [] } })],
  ]);
  const brief = await wikiLookup("Paris", "en", "brief", signal, { fetch: f });
  expect(brief).toMatchObject({ title: "Paris", text: "Paris is the capital.", url: "https://en.wikipedia.org/wiki/Paris" });
  const std = await wikiLookup("Paris", "en", "standard", signal, { fetch: f });
  expect(std).toMatchObject({ text: "Paris is the capital and largest city of France." });
  const dis = await wikiLookup("Mercury", "en", "standard", signal, { fetch: f });
  expect(dis).toMatchObject({ disambiguation: true, options: [{ title: "Mercury (planet)", snippet: "the planet" }] });
  expect(await wikiLookup("Nope", "en", "brief", signal, { fetch: f })).toBeNull();
});

test("linkedin: profile search keeps only /in/ urls, splits the title, drops duplicates, and a miss carries the rate-limit note", async () => {
  const hits = [
    { url: "https://il.linkedin.com/in/dana-cohen/?trk=x", title: "Dana Cohen - Data Engineer at Wix | LinkedIn", content: "Tel Aviv" },
    { url: "https://www.linkedin.com/in/dana-cohen", title: "Dana Cohen", content: "dup" },
    { url: "https://www.linkedin.com/company/wix", title: "Wix", content: "not a person" },
  ];
  const ok = await searchProfiles(WEB, "Dana Cohen Wix", 5, signal, { fetch: net([[/searx\.test/, () => json({ results: hits })]]) });
  expect(ok).toEqual({ results: [{ url: "https://il.linkedin.com/in/dana-cohen", name: "Dana Cohen", headline: "Data Engineer at Wix", snippet: "Tel Aviv" }], source: "searxng" });
  const none = await searchProfiles(WEB, "zzz", 5, signal, { fetch: net([[/searx\.test/, () => json({ results: [] })], [/duckduckgo/, () => new Response("", { status: 200 })]]) });
  expect(none.results).toEqual([]);
  expect(none.note).toMatch(/rate-limited/);
  expect(splitTitle("\u200eAvi Levi – CTO – Acme | LinkedIn")).toEqual({ name: "Avi Levi", headline: "CTO - Acme" });
});

test("linkedin: search engines blocked and DuckDuckGo empty stops after one query", async () => {
  const seen: string[] = [];
  const routes: [RegExp, () => Response][] = [[/searx-blocked/, () => json({ results: [], unresponsive_engines: [["brave", "too many requests"]] })], [/duckduckgo/, () => new Response("", { status: 202 })]];
  const r = await searchProfiles({ ...WEB, searxng_url: "http://searx-blocked.test" }, "Dana", 5, signal, { fetch: net(routes, seen) });
  expect(r).toMatchObject({ results: [], note: expect.stringMatching(/rate-limited/) });
  expect(seen).toHaveLength(2); // one SearXNG call, one DuckDuckGo call
});

test("linkedin: a profile url must be linkedin.com/in (no other host is ever requested); a 429 is filled from search", async () => {
  const seen: string[] = [];
  expect(await getProfile(WEB, "https://evil.com/in/x", signal, { fetch: net([], seen) })).toHaveProperty("error");
  expect(await getProfile(WEB, "https://www.linkedin.com.evil.com/in/x", signal, { fetch: net([], seen) })).toHaveProperty("error");
  expect(seen).toEqual([]);
  const f = net([
    [/www\.linkedin\.com\/in\/dana/, () => new Response("", { status: 429 })],
    [/searx\.test/, () => json({ results: [{ url: "https://www.linkedin.com/in/dana", title: "Dana Cohen - CTO | LinkedIn", content: "hello" }] })],
  ]);
  const p = await getProfile(WEB, "https://www.linkedin.com/in/dana/", signal, { fetch: f });
  expect(p).toMatchObject({ url: "https://www.linkedin.com/in/dana", name: "Dana Cohen", headline: "CTO", sources: ["searxng"] });
  expect(String(p.warning)).toMatch(/429/);
  const page = `<script type="application/ld+json">{"@graph":[{"@type":"Person","name":"Dana Cohen","jobTitle":"CTO","worksFor":[{"name":"Wix"}],"address":{"addressLocality":"Tel Aviv"}}]}</script>`;
  const q = await getProfile(WEB, "https://www.linkedin.com/in/dana", signal, { fetch: net([[/linkedin\.com\/in\/dana/, () => new Response(page)]]) });
  expect(q).toMatchObject({ name: "Dana Cohen", headline: "CTO", companies: ["Wix"], location: "Tel Aviv", sources: ["linkedin"] });
});

test("linkedin jobs: the guest api cards are parsed; when it is blocked the search fallback keeps /jobs/view urls", async () => {
  const card = `<ul><li><a class="base-card__full-link x" href="https://il.linkedin.com/jobs/view/123?trk=a&amp;b=1"></a><h3 class="base-search-card__title">Data Scientist</h3><h4 class="base-search-card__subtitle"><a>Wix</a></h4><span class="job-search-card__location">Tel Aviv</span><time datetime="2026-12-01"></time></li></ul>`;
  const ok = await searchJobs(WEB, "data scientist", "Tel Aviv", 5, signal, { fetch: net([[/seeMoreJobPostings/, () => new Response(card)]]) });
  expect(ok).toEqual({ results: [{ url: "https://il.linkedin.com/jobs/view/123", title: "Data Scientist", company: "Wix", location: "Tel Aviv", posted: "2026-12-01" }], source: "linkedin_jobs" });
  const fb = await searchJobs(WEB, "wix", "", 5, signal, { fetch: net([[/seeMoreJobPostings/, () => new Response("", { status: 429 })], [/searx\.test/, () => json({ results: [{ url: "https://www.linkedin.com/jobs/view/9", title: "Dev | LinkedIn", content: "s" }, { url: "https://example.com/", title: "x", content: "" }] })]]) });
  expect(fb).toEqual({ results: [{ url: "https://www.linkedin.com/jobs/view/9", title: "Dev", snippet: "s" }], source: "searxng" });
});

test("chatTools offers wikipedia always and linkedin only with tools.web; a bad argument is a tool error, not a throw", async () => {
  const cfg = (enabled: boolean) => ({ tools: { web: { ...WEB, enabled } } }) as unknown as Config;
  expect(chatTools({ config: cfg(false) }).map((t) => t.name)).toEqual(expect.arrayContaining(["wikipedia_lookup", "wikipedia_search", "ask_user"]));
  expect(chatTools({ config: cfg(false) }).some((t) => t.name.startsWith("linkedin_"))).toBe(false);
  const tools = chatTools({ config: cfg(true), web: { fetch: net([[/en\.wikipedia\.org\/api\/rest_v1\/page\/summary\/Paris/, () => json({ title: "Paris", extract: "capital", type: "standard" })]]) } });
  expect(tools.filter((t) => t.name.startsWith("linkedin_")).map((t) => t.name)).toEqual(["linkedin_search_profiles", "linkedin_get_profile", "linkedin_search_jobs"]);
  const ctx: ToolCtx = { signal, client: "app", chatId: "c", spaceId: null, ask: async () => "", book: new SourceBook(), topic: "" };
  const lookup = tools.find((t) => t.name === "wikipedia_lookup")!;
  const r = await lookup.run({ query: "Paris", detail: "brief" }, ctx);
  expect(r).toMatchObject({ ok: true, summary: "Paris", sources: [{ n: 1, url: "https://en.wikipedia.org/wiki/Paris" }] });
  expect((await lookup.run({ query: "" }, ctx)).ok).toBe(false);
  expect((await lookup.run({ query: "x", language: "bad/host" }, ctx)).ok).toBe(false);
});

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LIBRARY, listSkills, listTemplates, validateProposedSpace } from "../src/app/spaces.ts";

test("the research template passes the space gate, its skills load, and every tool it asks for exists", () => {
  const dir = join(LIBRARY, "templates", "research");
  expect(listTemplates().map((t) => t.id)).toContain("research");
  const files = { spaceYaml: readFileSync(join(dir, "space.yaml"), "utf8"), agents: readdirSync(join(dir, "agents")).map((f) => ({ name: f.replace(/\.md$/, ""), content: readFileSync(join(dir, "agents", f), "utf8") })) };
  const r = validateProposedSpace(files, "research");
  expect(r).toMatchObject({ ok: true, errors: [], warnings: [] });
  const offered = chatTools({ config: { tools: { web: { ...WEB } } } as unknown as Config, tools: { mounted: { reach: true, cookbook: false, scrape: true }, callTool: async () => ({ status: 200, body: {} }) } as never }).map((t) => t.name);
  for (const t of r.requestedTools.space) expect(offered).toContain(t);
  expect(listSkills(join(LIBRARY, "templates"), "research").skills.map((s) => s.name)).toEqual(["geo-research", "linkedin-research"]);
});
