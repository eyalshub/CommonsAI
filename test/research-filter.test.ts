import { expect, test, vi } from "vitest";
import { chatTools, type ChatTool } from "../src/app/chat-tools.ts";
import type { Config } from "../src/core/config.ts";
import { runRounds } from "../src/app/chat-loop.ts";
import { emptyReply } from "../ui/lib/chat/reducer.js";
import { footerModel, toolSummary } from "../ui/lib/chat/view.js";
import { SourceBook } from "../src/research/evidence.ts";
import type { JevPost } from "../src/routing/jev.ts";
import { packageText, research, sourceBlocks, type ResearchDeps } from "../src/tools/research/research.ts";
import { SearchBlocked, type Page } from "../src/tools/web/web.ts";

const hit = (i: number) => ({ title: `T${i}`, url: `https://site${i}.example/p`, snippet: `snippet ${i} about lemons` });
const HITS = Array.from({ length: 8 }, (_, i) => hit(i + 1));
/** A page of its own words, so no two count as copies. */
const page = (url: string, paragraphs = 1): Page => {
  const site = /site\d+/.exec(url)![0];
  return { url, title: `Page ${site}`, date: "2026-01-02", text: Array.from({ length: paragraphs }, (_, p) => `lemons ${site} part ${p} ` + Array.from({ length: 60 }, (_, w) => `${site}w${p}x${w}`).join(" ")).join("\n\n") };
};
/** Jev as fakes: `score` per candidate title, `part` for every passage, `enough` for the set. */
function jev(o: { score?: (title: string) => number; part?: number; enough?: number } = {}) {
  return vi.fn(async (state: unknown, questions: Record<string, unknown>): Promise<JevPost> => {
    const s = state as { candidates?: { title: string }[] };
    const answers = Object.fromEntries(
      Object.keys(questions).map((k, i) => [k, k === "enough" ? { type: "noul", noul: o.enough ?? 0.9 } : s.candidates ? { type: "score", score: o.score?.(s.candidates[i]!.title) ?? 1 } : { type: "noul", noul: o.part ?? 0.9 }]),
    );
    return { ok: true, answers, inputTokens: 100, costUsd: 0.001, model: "j", ms: 1 };
  });
}
const deps = (over: Partial<ResearchDeps> = {}) =>
  ({
    search: vi.fn(async () => ({ hits: HITS, refused: [] as string[] })),
    read: vi.fn(async (url: string) => page(url)),
    ask: jev(),
    hasSecret: () => false,
    mask: (t: string) => t,
    book: new SourceBook(),
    ...over,
  }) satisfies ResearchDeps;
const args = { question: "how much water do lemons need?", queries: ["lemons water", "lemons summer"] };

test("ranking decides what is read", async () => {
  const d = deps({ ask: jev({ score: (t) => (t === "T5" ? 3 : 1) }) });
  const o = await research(args, d);
  expect(vi.mocked(d.read).mock.calls[0]![0]).toBe("https://site5.example/p");
  expect(o.sources.map((s) => s.url)).toEqual(["https://site5.example/p", "https://site1.example/p", "https://site2.example/p"]);
  expect(o.stats).toMatchObject({ queries: 2, candidates: 8, pagesRead: 3, jevTokens: 300, stop: "enough", jevError: null });
  expect(o.notCovered).toBe(false);
});

test("without Jev the search order holds", async () => {
  const ask = vi.fn(async (): Promise<JevPost> => ({ ok: false, error: "jev.http_401", ms: 1 }));
  const o = await research(args, deps({ ask }));
  expect(o.sources.map((s) => s.url)).toEqual(HITS.slice(0, 3).map((h) => h.url));
  expect(o.stats.jevError).toBe("jev.http_401");
  expect(packageText(o, 10_000)).toContain("ranked without Jev");
  expect(o.notCovered).toBe(false);
  expect(ask).toHaveBeenCalledTimes(1);
});

test("blocked engines: a later query keeps what was found, the first one is the error", async () => {
  const search = vi.fn().mockResolvedValueOnce({ hits: HITS, refused: [] }).mockRejectedValue(new SearchBlocked("blocked"));
  const o = await research(args, deps({ search }));
  expect(o.sources).toHaveLength(3);
  expect(packageText(o, 10_000)).toContain("Partial coverage");
  await expect(research(args, deps({ search: vi.fn().mockRejectedValue(new SearchBlocked("blocked")) }))).rejects.toThrow(SearchBlocked);
});

test("a secret query leaves nothing", async () => {
  const d = deps({ hasSecret: (t) => t.includes("sk-live") });
  await expect(research({ question: "q", queries: ["fine", "sk-live-123 price"] }, d)).rejects.toThrow(/holds a secret/);
  expect(d.search).not.toHaveBeenCalled();
  expect(d.read).not.toHaveBeenCalled();
  expect(d.ask).not.toHaveBeenCalled();
});

test("the question is masked before Jev", async () => {
  const d = deps({ mask: (t) => t.replaceAll("sk-live-123", "[secret]") });
  await research({ question: "is sk-live-123 still valid for lemons?", queries: ["lemons"] }, d);
  expect(vi.mocked(d.ask!).mock.calls.length).toBe(3);
  for (const [state] of vi.mocked(d.ask!).mock.calls) {
    expect((state as { question: string }).question).toBe("is [secret] still valid for lemons?");
    expect(JSON.stringify(state)).not.toContain("sk-live-123");
  }
  for (const [, query] of vi.mocked(d.read).mock.calls as unknown as [string, string][]) expect(query).not.toContain("sk-live-123");
});

test("not enough reads two more once", async () => {
  const d = deps({ ask: jev({ enough: 0.1 }) });
  const o = await research(args, d);
  expect(d.read).toHaveBeenCalledTimes(5);
  expect(o.sources).toHaveLength(3);
  expect(o.notCovered).toBe(true);
  expect(o.stats).toMatchObject({ pagesRead: 5, stop: "read_all" });
  expect(packageText(o, 10_000)).toContain("not covered:");
});

test("a page that fails or only copies another is replaced by the next", async () => {
  const read = vi.fn(async (url: string) => {
    if (url.includes("site1.")) throw new Error("robot check");
    return url.includes("site3.") ? { ...page("https://site2.example/p"), url } : page(url);
  });
  const o = await research(args, deps({ read }));
  expect(o.sources.map((s) => s.url)).toEqual([2, 4, 5].map((i) => `https://site${i}.example/p`));
});

test("a part Jev rejects is left out, and a page with none is dropped", async () => {
  const d = deps({ ask: jev({ part: 0.2, enough: 0.1 }) });
  const o = await research(args, d);
  expect(o.sources).toEqual([]);
  expect(o.notCovered).toBe(true);
});

test("package fits the cap, and each source block holds only its own page", async () => {
  const o = await research(args, deps({ read: vi.fn(async (url: string) => page(url, 30)) }));
  const text = packageText(o, 10_000);
  expect(text.length).toBeLessThanOrEqual(10_000);
  for (const s of o.sources) expect(text).toContain(`[${s.n}] ${s.title}`);
  const blocks = sourceBlocks(o, 10_000);
  expect(blocks[0]).toContain("site1w");
  expect(blocks[0]).not.toContain("site2w");
  expect(blocks[0]).toContain("Published: 2026-01-02");
});

test("each source is verified against its own text", async () => {
  const tool: ChatTool = {
    name: "research_search", description: "", parameters: {}, group: "search",
    run: async () => ({ ok: true, text: "[1] A\n42 litres\n\n[2] B\nno number", summary: "2 sources", sources: [{ n: 1, url: "https://a.example/", title: "A", text: "[1] A\n42 litres" }, { n: 2, url: "https://b.example/", title: "B", text: "[2] B\nno number" }] }),
  };
  const rounds = [{ text: "", tool_calls: [{ id: "c1", name: "research_search", arguments: "{}" }] }, { text: "It takes 42 litres [2].", tool_calls: [] }];
  const emit = vi.fn();
  await runRounds({
    messages: [], tools: [tool], maxRounds: 3, client: "app", chatId: "c1", spaceId: null, ask: async () => "", signal: new AbortController().signal, mask: (t) => t, emit, separate: () => {},
    round: async (_m, _t, n) => ({ refusal: null, done: { ...rounds[n - 1]!, usage: { input: 1, output: 1, cache_read: null, cache_write: null }, cost_usd: 0, duration_ms: 1, fallback: null, error: null } as never }),
  });
  const cites = emit.mock.calls.find(([name]) => name === "commons.cites")![1];
  expect(cites.missing).toEqual([{ n: [2], values: ["42"] }]);
});

test("a research card counts as a search", () => {
  const call = { id: "1", name: "research_search", status: "ok" as const, args: "{}", summary: "", ms: 1 };
  const view = footerModel({ ...emptyReply(), searchOn: true, status: "done", tools: [call] });
  expect(view.items).not.toContain("Search was on, not used");
  expect(toolSummary([call])).toBe("Searched the web");
});

test("research_search has no language parameter", () => {
  const jev = { key: "k", model: "m", url: "http://jev.test", timeout_ms: 1000, price_in_per_mtok: 0.042 };
  const web = { enabled: true, searxng_url: "http://127.0.0.1:1", extract_url: "http://127.0.0.1:1", timeout_ms: 2000, max_chars: 12000, research: { enabled: true } };
  const tool = chatTools({ config: { tools: { web }, routing: { jev } } as unknown as Config }).find((t) => t.name === "research_search")!;
  expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual(["question", "queries", "time_range"]);
  expect(tool.description).toContain("in more than one language");
});

test("a page no query word matches keeps its first parts", async () => {
  const german = Array.from({ length: 8 }, (_, i) => `Absatz ${i}: Zitronenbäume brauchen im Sommer viel Wasser. ` + "Gießen Sie regelmäßig und gründlich. ".repeat(12)).join("\n\n");
  const o = await research({ question: "how much water do lemons need?", queries: ["lemon watering"] }, deps({ read: async (url) => ({ url, title: "Zitronen", date: null, text: german }), search: async () => ({ hits: [hit(1)], refused: [] }) }));
  expect(o.sources.map((s) => s.url)).toEqual(["https://site1.example/p"]);
  expect(o.sources[0]!.parts).toHaveLength(6);
  expect(o.sources[0]!.text).toContain("Absatz 0:");
});

const asLeads = (n: number) => HITS.slice(0, n).map((h) => ({ title: h.title, url: h.url, snippet: h.snippet }));

test("no page could be read: the result says so and lists leads", async () => {
  const o = await research(args, deps({ read: async () => { throw new Error("robot check"); } }));
  const text = packageText(o, 10_000);
  expect(text).toContain("not covered: 0 of 8 pages could be read");
  expect(text).not.toContain("these pages");
  expect(text).toContain("- T1\nhttps://site1.example/p\nsnippet 1 about lemons");
  expect(o.leads).toEqual(asLeads(5));
});

test("Jev keeps no part, or says not enough: leads are the candidates not given as sources", async () => {
  const none = await research(args, deps({ ask: jev({ part: 0.2 }) }));
  expect(packageText(none, 10_000)).toContain("not covered: 5 of 5 pages could be read");
  expect(none.leads).toEqual(asLeads(5));
  const weak = await research(args, deps({ ask: jev({ enough: 0.1 }) }));
  expect(weak.leads.map((l) => l.url)).toEqual(HITS.slice(3, 8).map((h) => h.url));
  expect((await research(args, deps())).leads).toEqual([]);
});

test("the tool returns the leads of an uncovered result", async () => {
  const jevCfg = { key: "k", model: "m", url: "http://jev.test", timeout_ms: 1000, price_in_per_mtok: 0.042 };
  const web = { enabled: true, searxng_url: "http://searx.leads.test", extract_url: "http://extract.leads.test", timeout_ms: 2000, max_chars: 12000, research: { enabled: true } };
  const fetch = (async (url: string) => (String(url).startsWith(web.searxng_url) ? new Response(JSON.stringify({ results: [{ title: "A", url: "https://a.example/p", content: "alpha" }] })) : new Response("no", { status: 500 }))) as unknown as typeof globalThis.fetch;
  const jevFetch = (async () => new Response("no", { status: 401 })) as unknown as typeof globalThis.fetch;
  const tool = chatTools({ config: { tools: { web }, routing: { jev: jevCfg } } as unknown as Config, web: { fetch, lookup: async () => ["93.184.216.34"] }, jevFetch }).find((t) => t.name === "research_search")!;
  const r = await tool.run({ question: "q", queries: ["alpha leads"] }, { signal: new AbortController().signal, client: "app", chatId: "c1", spaceId: null, ask: async () => "", book: new SourceBook(), topic: "" });
  expect(r.leads).toEqual([{ title: "A", url: "https://a.example/p" }]);
  expect(r.sources).toEqual([]);
});

test("Jev failing on the extra reads keeps the judged sources and the not-enough verdict", async () => {
  const working = jev({ enough: 0.1, part: 0.6 });
  let calls = 0; // 1 rank, 2 parts, 3 enough, 4 the extra pages' parts
  const ask = vi.fn(async (state: unknown, questions: Record<string, unknown>): Promise<JevPost> => (++calls > 3 ? { ok: false, error: "jev.timeout", ms: 1 } : working(state, questions)));
  const o = await research(args, deps({ ask }));
  expect(o.sources.map((s) => s.url)).toEqual(HITS.slice(0, 3).map((h) => h.url));
  expect(o.notCovered).toBe(true);
  expect(o.stats.jevError).toBe("jev.timeout");
});
