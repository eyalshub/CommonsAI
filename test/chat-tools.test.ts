import { afterEach, expect, test, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chatSystem, CITE_SYSTEM } from "../src/app/chat-loop.ts";
import { chatTools, loadSkillTool, proposeNewSpaceTool, proposeSpaceChangeTool, toolDefinitions, type ToolCtx } from "../src/app/chat-tools.ts";
import { NewSpaceStore, ProposalStore } from "../src/app/proposals.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import { openapiDocument, type Tools } from "../src/tools/server.ts";
import { SourceBook } from "../src/research/evidence.ts";
import { checkUrl } from "../src/tools/web/web.ts";

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
});
async function serve(handler: (url: string, body: string) => { status?: number; body: string }): Promise<string> {
  const s = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = handler(req.url ?? "", body);
      res.writeHead(r.status ?? 200, { "content-type": "application/json" });
      res.end(r.body);
    });
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const WEB = { enabled: true, searxng_url: "http://127.0.0.1:1", extract_url: "http://127.0.0.1:1", timeout_ms: 2000, max_chars: 300 };
const config = (web: Partial<typeof WEB> = {}) => ({ tools: { web: { ...WEB, ...web } } }) as unknown as Config;
const ctx = (): ToolCtx => {
  return { signal: new AbortController().signal, client: "app", chatId: "c1", spaceId: null, ask: async () => "yes", book: new SourceBook(), topic: "" };
};
const PUBLIC = async () => ["93.184.216.34"]; // a DNS answer for tests: no lookup leaves the machine

test("checkUrl refuses loopback, private, link-local, metadata, IPv6, IPv4-mapped, file:, ftp:, credentials and hosts resolving privately", async () => {
  for (const bad of [
    "http://127.0.0.1:4000/_commons/", "http://localhost/", "http://10.1.2.3/", "http://192.168.0.9/", "http://172.20.0.1/", "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://2130706433/", "file:///etc/passwd", "ftp://example.com/x", "http://user:pass@example.com/", "not a url", "http://app.internal/",
  ])
    await expect(checkUrl(bad, PUBLIC), bad).rejects.toThrow();
  await expect(checkUrl("https://rebind.example/", async () => ["10.0.0.5"])).rejects.toThrow(/non-public/);
  await expect(checkUrl("https://down.example/", async () => { throw new Error("nxdomain"); })).rejects.toThrow(/does not resolve/);
  expect((await checkUrl("https://93.184.216.34/page?a=1", PUBLIC)).href).toBe("https://93.184.216.34/page?a=1");
  expect((await checkUrl("https://example.com/x", PUBLIC)).hostname).toBe("example.com");
});

test("search_web gives leads with no number and drops a hit that does not fit; fetch_url is one numbered source, the same number when read again", async () => {
  const searxng = await serve(() => ({ body: JSON.stringify({ results: [{ title: "A", url: "https://a.example/", content: "x".repeat(400) }, { title: "B", url: "javascript:alert(1)", content: "bad" }, { title: "C", url: "https://c.example/", content: "c" }] }) }));
  const extract = await serve((_, body) => ({ body: JSON.stringify([{ page_content: "page text ".repeat(100), metadata: { title: "The page", source: JSON.parse(body).urls[0] } }]) }));
  const tools = chatTools({ config: config({ searxng_url: searxng, extract_url: extract, max_chars: 600 }), web: { lookup: PUBLIC } });
  const search = tools.find((t) => t.name === "search_web")!;
  const c = ctx();
  const r = await search.run({ query: "hello" }, c);
  expect(r.ok).toBe(true);
  expect(r.sources).toBeUndefined();
  expect(r.leads).toEqual([{ url: "https://a.example/", title: "A" }, { url: "https://c.example/", title: "C" }]); // the javascript: hit is dropped
  expect(r.text).toMatch(/Leads only/);
  expect(r.text).toContain("- A\nhttps://a.example/");
  expect(r.text).not.toMatch(/\[\d+\]/);
  const page = await tools.find((t) => t.name === "fetch_url")!.run({ url: "https://example.com/p" }, c);
  expect(page).toMatchObject({ ok: true, summary: "The page", sources: [{ n: 1, url: "https://example.com/p", title: "The page" }] });
  expect(page.text.length).toBeLessThanOrEqual(601);
  expect((await tools.find((t) => t.name === "fetch_url")!.run({ url: "https://example.com/p#x" }, c)).sources![0]!.n).toBe(1);
  const small = chatTools({ config: config({ searxng_url: searxng, max_chars: 200 }) }).find((t) => t.name === "search_web")!;
  expect((await small.run({ query: "hello" }, ctx())).leads).toEqual([]); // the first hit is over the room
});

test("fetch_url refuses a private address before any request is made", async () => {
  const hit = vi.fn(() => ({ body: "[]" }));
  const extract = await serve(hit);
  const fetchTool = chatTools({ config: config({ extract_url: extract }) }).find((t) => t.name === "fetch_url")!;
  const r = await fetchTool.run({ url: "http://127.0.0.1:4000/_commons/" }, ctx());
  expect(r).toMatchObject({ ok: false });
  expect(r.text).toMatch(/non-public|not a public/);
  expect(hit).not.toHaveBeenCalled();
});

test("search_web: SearXNG down, 500 or garbage gives ok false with a plain reason, never a throw", async () => {
  const garbage = await serve(() => ({ body: "<html>nope</html>" }));
  const broken = await serve(() => ({ status: 500, body: "{}" }));
  for (const url of ["http://127.0.0.1:1", garbage, broken]) {
    const r = await chatTools({ config: config({ searxng_url: url }) }).find((t) => t.name === "search_web")!.run({ query: "q" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/^Error: search is not available/);
  }
});

/** A search_web over a fake SearXNG whose answers are given in order (the last one repeats). */
function blockable(answers: { results?: object[]; unresponsive_engines?: unknown }[]) {
  let calls = 0;
  const asked: URLSearchParams[] = [];
  const clock = { now: 1_000_000 };
  const fake = (async (u: string | URL | Request) => {
    asked.push(new URL(String(u)).searchParams);
    return new Response(JSON.stringify({ results: [], ...answers[Math.min(calls++, answers.length - 1)] }));
  }) as typeof fetch;
  const url = `http://searx-${Math.random()}.test`; // the pause is kept per SearXNG address
  const tool = chatTools({ config: config({ searxng_url: url }), web: { fetch: fake, now: () => clock.now } }).find((t) => t.name === "search_web")!;
  return { clock, asked, calls: () => calls, search: (args: Record<string, unknown> = {}) => tool.run({ query: "q", ...args }, ctx()) };
}
const DEAD = [["brave", "Suspended: too many requests"], ["duckduckgo", "Suspended: access denied"]];
const HIT = { title: "A", url: "https://a.example/", content: "a" };

test("search_web: no hits and a blocked engine is an error that names the engines, not \"No results\"", async () => {
  const r = await blockable([{ unresponsive_engines: DEAD }]).search();
  expect(r.ok).toBe(false);
  expect(r.sources).toBeUndefined();
  expect(r.text).toMatch(/brave, duckduckgo/);
  expect(r.text).toMatch(/not evidence that nothing exists/);
});

test("search_web: no hits with every engine answering is No results; hits with a blocked engine are returned; a garbled engine list is ignored", async () => {
  expect(await blockable([{ unresponsive_engines: [] }]).search()).toMatchObject({ ok: true, text: "No results." });
  expect(await blockable([{ unresponsive_engines: "x" }]).search()).toMatchObject({ ok: true, text: "No results." });
  expect(await blockable([{ results: [HIT], unresponsive_engines: DEAD }]).search()).toMatchObject({ ok: true, summary: "1 results (no answer from brave, duckduckgo)" });
});

test("search_web: hits while some engines refuse say the coverage is partial, also from the cache", async () => {
  const s = blockable([{ results: [{ ...HIT, publishedDate: "2026-12-01T10:00:00", url: "https://www.gov.il/x" }], unresponsive_engines: DEAD }]);
  for (let i = 0; i < 2; i++) {
    const r = await s.search();
    expect(r.text).toMatch(/Partial coverage: brave, duckduckgo did not answer/);
    expect(r.text).toContain("(government or academic, 2026-12-01)");
  }
  expect(s.calls()).toBe(1);
  expect((await blockable([{ results: [HIT] }]).search()).text).not.toMatch(/Partial/);
});

const READABLE = "A sentence with enough words to be a page. ".repeat(10);
/** fetch_url over fake extract answers by URL; `scrape` is the second reader, absent = off. */
function reader(pages: Record<string, unknown>, scrape?: object) {
  const seen = { extract: 0, scrape: [] as Record<string, unknown>[] };
  const fake = (async (_: unknown, init: RequestInit) => {
    seen.extract++;
    const url = JSON.parse(String(init.body)).urls[0] as string;
    const p = pages[url];
    return new Response(JSON.stringify([typeof p === "string" ? { page_content: p, metadata: { title: "T" } } : p]));
  }) as typeof fetch;
  const tools = scrape ? ({ mounted: { scrape: true }, callTool: async (_t: string, input: Record<string, unknown>) => (seen.scrape.push(input), { status: 200, body: scrape }) } as unknown as Tools) : undefined;
  const list = chatTools({ config: config({ extract_url: `http://extract-${Math.random()}.test`, max_chars: 1200 }), web: { fetch: fake, lookup: PUBLIC }, ...(tools ? { tools } : {}) });
  return { seen, read: (args: Record<string, unknown>, c = ctx()) => list.find((t) => t.name === "fetch_url")!.run(args, c) };
}
const URL1 = "https://example.com/1";

test("fetch_url: a failed, empty or robot-check page is an error with no source", async () => {
  for (const text of ["[Page not available: HTTP 403. Use another source.]", "", "Enter the characters seen in the image", `Checking your browser ${"x ".repeat(200)}`]) {
    const r = await reader({ [URL1]: text }).read({ url: URL1 });
    expect(r.ok, text).toBe(false);
    expect(r.sources).toBeUndefined();
    expect(r.text).toMatch(/not a source/);
  }
  expect((await reader({ [URL1]: `How CAPTCHA works. ${READABLE.repeat(8)}` }).read({ url: URL1 })).ok).toBe(true); // a long page about them
});

test("fetch_url: a blocked page goes once to the second reader; a 404, a space chat and a useless second answer do not become sources", async () => {
  const blocked = { [URL1]: "[Page not available: HTTP 403. Use another source.]" };
  const good = { ok: true, title: "Second", markdown: READABLE };
  const r = reader(blocked, good);
  expect(await r.read({ url: URL1, query: "price" })).toMatchObject({ ok: true, sources: [{ n: 1, url: URL1, title: "Second" }] });
  expect(r.seen.scrape).toEqual([{ url: URL1, query: "price" }]);
  const gone = reader({ [URL1]: "[Page not available: HTTP 404. Use another source.]" }, good);
  expect((await gone.read({ url: URL1 })).ok).toBe(false);
  expect(gone.seen.scrape).toEqual([]);
  const space = reader(blocked, good);
  expect((await space.read({ url: URL1 }, { ...ctx(), spaceId: "cook" })).ok).toBe(false); // geo_scrape was not granted there
  expect(space.seen.scrape).toEqual([]);
  expect((await reader(blocked, { ok: true, markdown: "captcha" }).read({ url: URL1 })).ok).toBe(false);
});

test("fetch_url: the part that matches the query is returned, the topic of the reply stands in for a missing query, and the page is fetched once", async () => {
  const long = [...Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i} about gardens and the weather today.`), "The battery warranty is 96 months.", ...Array.from({ length: 60 }, () => "More filler about gardens.")].join("\n\n");
  const r = reader({ [URL1]: { page_content: long, metadata: { title: "T", date: "2026-11-02" } } });
  const one = await r.read({ url: URL1, query: "battery warranty" });
  expect(one.text).toContain("96 months");
  expect(one.text).toContain("Published: 2026-11-02");
  expect(one.text.length).toBeLessThanOrEqual(1200);
  expect((await r.read({ url: URL1 }, { ...ctx(), topic: "how long is the battery warranty" })).text).toContain("96 months");
  expect(r.seen.extract).toBe(1);
});

test("fetch_url: a page that repeats one already read is marked as the same source", async () => {
  const story = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
  const r = reader({ [URL1]: story, "https://other.example/2": `Our headline. ${story}` });
  const c = ctx();
  expect((await r.read({ url: URL1 }, c)).text).not.toMatch(/one source/);
  expect((await r.read({ url: "https://other.example/2" }, c)).text).toMatch(/also in \[1\]\. They are one source/);
});

test("search_web: two blocked answers in a row pause SearXNG for 60 seconds, then it is asked again", async () => {
  const s = blockable([{ unresponsive_engines: DEAD }]);
  await s.search();
  await s.search();
  expect(s.calls()).toBe(2);
  const paused = await s.search();
  expect(s.calls()).toBe(2);
  expect(paused.ok).toBe(false);
  expect(paused.text).toMatch(/Do not search again/);
  s.clock.now += 60_001;
  await s.search();
  expect(s.calls()).toBe(3);
});

test("search_web: a search with hits between two blocked ones resets the count", async () => {
  const s = blockable([{ unresponsive_engines: DEAD }, { results: [HIT] }, { unresponsive_engines: DEAD }]);
  for (let i = 0; i < 4; i++) await s.search({ query: `q${i}` });
  expect(s.calls()).toBe(4);
});

test("search_web: the same query within 10 minutes asks SearXNG once, whatever its case, spacing or limit; another filter asks again", async () => {
  const s = blockable([{ results: [HIT, { ...HIT, url: "https://b.example/" }] }]);
  expect((await s.search({ query: "SQLite  WAL", limit: 1 })).leads).toHaveLength(1);
  expect((await s.search({ query: " sqlite wal " })).leads).toHaveLength(2);
  expect(s.calls()).toBe(1);
  await s.search({ query: "sqlite wal", time_range: "month" });
  await s.search({ query: "sqlite wal", language: "he" });
  expect(s.calls()).toBe(3);
  s.clock.now += 600_001;
  await s.search({ query: "sqlite wal" });
  expect(s.calls()).toBe(4);
});

test("search_web: an empty or blocked answer is not cached; a cached answer is served while SearXNG is paused", async () => {
  const empty = blockable([{}]);
  await empty.search();
  await empty.search();
  expect(empty.calls()).toBe(2);
  const s = blockable([{ results: [HIT] }, { unresponsive_engines: DEAD }]);
  await s.search({ query: "known" });
  await s.search({ query: "x" });
  await s.search({ query: "x" });
  expect((await s.search({ query: "x" })).text).toMatch(/Do not search again/);
  expect((await s.search({ query: "known" })).ok).toBe(true);
  expect(s.calls()).toBe(3);
});

test("search_web: a blocked search with time_range says to drop it and never pauses the others (some engines have no time filter)", async () => {
  const s = blockable([{ unresponsive_engines: DEAD }]);
  for (let i = 0; i < 3; i++) expect((await s.search({ time_range: "day" })).text).toMatch(/without time_range/);
  expect(s.calls()).toBe(3);
});

test("search_web: the cache holds 200 queries; the oldest leaves first", async () => {
  const s = blockable([{ results: [HIT] }]);
  for (let i = 0; i <= 200; i++) await s.search({ query: `n${i}` });
  await s.search({ query: "n200" });
  expect(s.calls()).toBe(201);
  await s.search({ query: "n0" });
  expect(s.calls()).toBe(202);
});

test("search_web: an empty quoted query is tried once without its quotes and says so; a quote inside a Hebrew word stays", async () => {
  const s = blockable([{}, { results: [HIT] }]);
  const r = await s.search({ query: '"דובר צה"ל" “press release”' });
  expect(s.asked.map((p) => p.get("q"))).toEqual(['"דובר צה"ל" “press release”', 'דובר צה"ל press release']);
  expect(r.ok).toBe(true);
  expect(r.text).toMatch(/\n\[Nothing matched the quoted query/);
  const plain = blockable([{}]);
  expect(await plain.search({ query: 'צה"ל' })).toMatchObject({ ok: true, text: "No results." });
  expect(plain.calls()).toBe(1);
});

test("search_web: language and time_range reach SearXNG, are absent by default, and a bad one never asks", async () => {
  const s = blockable([{ results: [HIT] }]);
  await s.search({ language: "he", time_range: "day" });
  await s.search();
  expect(s.asked.map((p) => [p.get("language"), p.get("time_range")])).toEqual([["he", "day"], [null, null]]);
  expect((await s.search({ time_range: "week" })).ok).toBe(false);
  expect(s.calls()).toBe(2);
});

test("chatTools lists only what is enabled and mounted, with parameters equal to the OpenAPI schema; definitions are function tools", () => {
  expect(chatTools({ config: config({ enabled: false }) }).map((t) => t.name)).toEqual(["wikipedia_lookup", "wikipedia_search", "ask_user"]); // wikipedia and ask_user need no service
  const mounted = { reach: true, cookbook: false, scrape: true };
  const callTool = vi.fn(async () => ({ status: 200, body: { ok: true, text: "x" } }));
  const tools = chatTools({ config: config(), tools: { mounted, callTool } as unknown as Tools });
  expect(tools.map((t) => t.name)).toEqual(["search_web", "fetch_url", "wikipedia_lookup", "wikipedia_search", "linkedin_search_profiles", "linkedin_get_profile", "linkedin_search_jobs", "ask_user", "reach_read", "reach_search", "reach_subtitle", "geo_scrape", "geo_compare"]);
  expect(tools.map((t) => t.group)).toEqual(["search", "search", "tools", "tools", "tools", "tools", "tools", "tools", "tools", "tools", "tools", "tools", "tools"]);
  const doc = openapiDocument("", mounted) as { paths: Record<string, { post: { requestBody: { content: { "application/json": { schema: object } } } } }> };
  for (const t of tools.filter((x) => x.group === "tools" && x.name !== "ask_user" && doc.paths[`/${x.name}`])) expect(t.parameters).toEqual(doc.paths[`/${t.name}`]!.post.requestBody.content["application/json"].schema);
  expect(toolDefinitions(tools)[8]).toEqual({ type: "function", function: { name: "reach_read", description: expect.any(String), parameters: tools[8]!.parameters } });
});

test("a /tools call goes through callTool as via chat; a page it read becomes a numbered source; bad arguments never run the tool", async () => {
  const callTool = vi.fn(async () => ({ status: 200, body: { ok: true, text: "a repo" } }));
  const tools = chatTools({ config: config(), tools: { mounted: { reach: true, cookbook: false, scrape: false }, callTool } as unknown as Tools });
  const read = tools.find((t) => t.name === "reach_read")!;
  const ok = await read.run({ url: "https://github.com/a/b" }, ctx());
  expect(callTool).toHaveBeenCalledWith("reach_read", { url: "https://github.com/a/b" }, "app", "chat");
  expect(ok).toMatchObject({ ok: true, sources: [{ n: 1, url: "https://github.com/a/b" }] });
  callTool.mockClear();
  const bad = await read.run({ url: 42, extra: true }, ctx());
  expect(bad.ok).toBe(false);
  expect(callTool).not.toHaveBeenCalled();
  callTool.mockResolvedValueOnce({ status: 502, body: { error: "reach is down" } } as never);
  expect(await read.run({ url: "https://github.com/a/b" }, ctx())).toMatchObject({ ok: false, summary: "reach is down" });
});

test("chatSystem: the date, then the citation rule only with a search tool; the time, to 15 minutes, only when no memory block carries it", () => {
  const tz = "Asia/Jerusalem";
  expect(chatSystem({ search: false, now: new Date("2026-12-14T15:07:00Z"), tz })).toBe("Current date: Monday 2026-12-14 (Asia/Jerusalem).");
  expect(chatSystem({ search: false, now: new Date("2026-12-14T15:07:00Z"), tz, time: true })).toBe("Current date and time: Monday 2026-12-14 17:00 (Asia/Jerusalem).");
  expect(chatSystem({ search: true, now: new Date("2026-12-14T15:47:00Z"), tz, time: true })).toBe(`Current date and time: Monday 2026-12-14 17:45 (Asia/Jerusalem).\n\n${CITE_SYSTEM}`);
  expect(chatSystem({ search: false, now: new Date("2026-12-14T22:05:00Z"), tz, time: true })).toBe("Current date and time: Tuesday 2026-12-15 00:00 (Asia/Jerusalem).");
});

test("search_chats and view_chat exist only with a chat store, run read-only, and refuse a bad query before running", async () => {
  const { openDb } = await import("../src/store/db.ts");
  const { ChatStore } = await import("../src/app/chats.ts");
  const store = new ChatStore(openDb(":memory:"), (t) => ({ text: t, count: 0 }));
  store.ensure("chat-0001", "cv_1", "m", "2026-12-14T10:00:00.000Z");
  store.add({ chat_id: "chat-0001", parent_id: null, role: "user", parts: [{ type: "text", text: "pasta for four" }], request_id: null, model: null, status: "done" }, "2026-12-14T10:00:01.000Z");
  expect(chatTools({ config: config() }).map((t) => t.name)).not.toContain("search_chats");
  const tools = chatTools({ config: config(), chats: store });
  expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["search_chats", "view_chat"]));
  const search = tools.find((t) => t.name === "search_chats")!;
  const hit = await search.run({ query: "pasta" }, ctx());
  expect(hit).toMatchObject({ ok: true, summary: "1 messages found" });
  expect(JSON.parse(hit.text)[0]).toMatchObject({ chat_id: "chat-0001", role: "user" });
  expect((await search.run({ query: "x".repeat(5000) }, ctx())).ok).toBe(false);
  const view = tools.find((t) => t.name === "view_chat")!;
  expect((await view.run({ chat_id: "chat-0001" }, ctx())).ok).toBe(true);
  expect(await view.run({ chat_id: "missing" }, ctx())).toMatchObject({ ok: false, text: "Error: chat not found" });
  store.remove("chat-0001", "2026-12-14T10:01:00.000Z");
  expect(await view.run({ chat_id: "chat-0001" }, ctx())).toMatchObject({ ok: false });
});

test("search_chats and view_chat stay inside the calling chat's space (General sees only General)", async () => {
  const { openDb } = await import("../src/store/db.ts");
  const { ChatStore } = await import("../src/app/chats.ts");
  const store = new ChatStore(openDb(":memory:"), (t) => ({ text: t, count: 0 }));
  const at = "2026-12-21T10:00:00.000Z";
  for (const [id, space] of [["chat-g", null], ["chat-a", "alpha"], ["chat-b", "beta"]] as const) {
    store.ensure(id, "cv_" + id, "m", at, space);
    store.add({ chat_id: id, parent_id: null, role: "user", parts: [{ type: "text", text: "pasta secret " + id }], request_id: null, model: null, status: "done" }, at);
  }
  const tools = chatTools({ config: config(), chats: store });
  const search = tools.find((t) => t.name === "search_chats")!;
  const view = tools.find((t) => t.name === "view_chat")!;
  const ids = async (spaceId: string | null) => (JSON.parse((await search.run({ query: "pasta" }, { ...ctx(), spaceId })).text) as { chat_id: string }[]).map((h) => h.chat_id);
  expect(await ids("alpha")).toEqual(["chat-a"]);
  expect(await ids(null)).toEqual(["chat-g"]);
  expect(await view.run({ chat_id: "chat-b" }, { ...ctx(), spaceId: "alpha" })).toMatchObject({ ok: false, text: "Error: chat not found" });
  expect((await view.run({ chat_id: "chat-a" }, { ...ctx(), spaceId: "alpha" })).ok).toBe(true);
  expect(await view.run({ chat_id: "chat-a" }, { ...ctx(), spaceId: null })).toMatchObject({ ok: false });
});

// --- ask_user (parallel-plan 1, Task 4) ---
import { AskRegistry, withPing } from "../src/app/ask.ts";

test("AskRegistry: one answer resolves once; a wrong chat, a wrong id and a second answer are false", async () => {
  const reg = new AskRegistry();
  const { id, answer } = reg.open("c1", "q", [], new AbortController().signal, 60_000);
  expect(reg.answer("c2", id, "x")).toBe(false);
  expect(reg.answer("c1", "ask_nope", "x")).toBe(false);
  expect(reg.answer("c1", id, "שלום")).toBe(true);
  await expect(answer).resolves.toBe("שלום");
  expect(reg.answer("c1", id, "again")).toBe(false);
  expect(() => reg.open("c1", "q2", [], new AbortController().signal, 60_000)).not.toThrow(); // the slot is free again
});

test("AskRegistry: a second open on the same chat throws; abort and timeout reject and clear the timer and the slot", async () => {
  vi.useFakeTimers();
  try {
    const reg = new AskRegistry();
    const ac = new AbortController();
    const a = reg.open("c1", "q", [], ac.signal, 60_000);
    expect(() => reg.open("c1", "q", [], new AbortController().signal, 60_000)).toThrow("a question is already open");
    const gone = expect(a.answer).rejects.toThrow("no answer: the page left");
    ac.abort();
    await gone;
    expect(vi.getTimerCount()).toBe(0);
    expect(reg.answer("c1", a.id, "late")).toBe(false);
    const t = reg.open("c1", "q", [], new AbortController().signal, 120_000);
    const late = expect(t.answer).rejects.toThrow("no answer within 2 minutes");
    await vi.advanceTimersByTimeAsync(120_000);
    await late;
    expect(vi.getTimerCount()).toBe(0);
    expect(reg.answer("c1", t.id, "after the timeout")).toBe(false);
    const pre = new AbortController();
    pre.abort();
    await expect(reg.open("c1", "q", [], pre.signal, 60_000).answer).rejects.toThrow("the page left"); // aborted before the open: no slot left behind
    expect(() => reg.open("c1", "q", [], new AbortController().signal, 60_000)).not.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

test("withPing: a comment at 20 s and 40 s while pending, nothing after it settles", async () => {
  vi.useFakeTimers();
  try {
    let settle!: (v: string) => void;
    const ping = vi.fn();
    const p = withPing(new Promise<string>((r) => (settle = r)), ping);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(ping).toHaveBeenCalledTimes(2);
    settle("ok");
    await expect(p).resolves.toBe("ok");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("ask_user: the answer is the tool result, the summary names question and answer; a bad question never asks", async () => {
  const tool = chatTools({ config: config() }).find((t) => t.name === "ask_user")!;
  expect(tool.group).toBe("tools");
  const asked: [string, string[]][] = [];
  const c = { ...ctx(), ask: async (q: string, o: string[]) => (asked.push([q, o]), "השני") };
  const out = await tool.run({ question: "הראשון או השני?", options: ["הראשון", "השני"] }, c);
  expect(out).toEqual({ ok: true, text: "The user answered: השני", summary: "asked: הראשון או השני? → השני" });
  expect(asked).toEqual([["הראשון או השני?", ["הראשון", "השני"]]]);
  for (const bad of [{}, { question: "" }, { question: "q".repeat(501) }, { question: "q", options: Array(7).fill("a") }, { question: "q", extra: 1 }]) expect((await tool.run(bad, c)).ok).toBe(false);
  expect(asked).toHaveLength(1);
});

test("create_tasks and update_task: the whole list comes back, bounds are enforced by the schema, another chat's id is not found", async () => {
  const { openDb } = await import("../src/store/db.ts");
  const { ChatStore } = await import("../src/app/chats.ts");
  const store = new ChatStore(openDb(":memory:"), (t) => ({ text: t, count: 0 }));
  store.ensure("c1", "cv_1", "m", "2026-12-14T10:00:00.000Z");
  store.ensure("c2", "cv_2", "m", "2026-12-14T10:00:00.000Z");
  const tools = chatTools({ config: config(), chats: store });
  const create = tools.find((t) => t.name === "create_tasks")!;
  const update = tools.find((t) => t.name === "update_task")!;
  const made = await create.run({ titles: ["לקנות חלב", "to call"] }, ctx());
  expect(made).toMatchObject({ ok: true, summary: "2 tasks: 0 done, 2 open" });
  const list = JSON.parse(made.text) as { id: string; title: string }[];
  expect(list.map((x) => x.title)).toEqual(["לקנות חלב", "to call"]);
  const done = await update.run({ id: list[0]!.id, status: "done" }, ctx());
  expect(done.summary).toBe("2 tasks: 1 done, 1 open");
  expect(JSON.parse(done.text)[0]).toMatchObject({ status: "done" });
  expect((await update.run({ id: list[0]!.id }, ctx())).ok).toBe(false); // neither field
  expect((await create.run({ titles: Array(21).fill("x") }, ctx())).ok).toBe(false);
  expect((await create.run({ titles: [] }, ctx())).ok).toBe(false);
  expect(await update.run({ id: list[0]!.id, status: "open" }, { ...ctx(), chatId: "c2" })).toMatchObject({ ok: false, text: "Error: task not found" });
  expect(tools.map((t) => t.name)).not.toContain("x");
  expect(chatTools({ config: config() }).map((t) => t.name)).not.toContain("create_tasks");
});

test("AskRegistry: a question id carries a whole UUID", () => {
  const reg = new AskRegistry();
  const { id, answer } = reg.open("c1", "q", [], new AbortController().signal, 60_000);
  expect(id).toMatch(/^ask_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  reg.answer("c1", id, "done"); // settles it: no timer left
  return answer;
});

test("loadSkillTool: body, reference, unknown name is a tool error (no throw), long text is cut", async () => {
  const read = (name: string, ref?: string) => {
    if (name === "big") return "x".repeat(30_000);
    if (name === "cook" && ref === undefined) return "BODY";
    if (name === "cook" && ref === "tips") return "TIPS";
    throw new Error("skill not found");
  };
  const tool = loadSkillTool(read, ["cook", "big"]);
  expect(tool).toMatchObject({ name: "load_skill", group: "tools", parameters: { properties: { name: { enum: ["cook", "big"] } } } });
  expect(await tool.run({ name: "cook" }, ctx())).toMatchObject({ ok: true, text: "BODY", summary: "skill cook" });
  expect(await tool.run({ name: "cook", file: "tips" }, ctx())).toMatchObject({ ok: true, text: "TIPS", summary: "skill cook / tips" });
  expect(await tool.run({ name: "nope" }, ctx())).toMatchObject({ ok: false, text: expect.stringContaining("skill not found") });
  expect(await tool.run({ name: "cook", file: "none" }, ctx())).toMatchObject({ ok: false });
  const big = await tool.run({ name: "big" }, ctx());
  expect(big.text.length).toBeLessThan(20_200);
  expect(big.text).toContain("cut");
});

test("proposeSpaceChangeTool: stores a checked proposal, refuses bad paths and broken text, never writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "propose-"));
  try {
    mkdirSync(join(root, "cook"), { recursive: true });
    const yaml = "id: cook\nname: Cooking\ndescription: d\nlead: lead\nagents: [lead]\ntools: []\n";
    writeFileSync(join(root, "cook", "space.yaml"), yaml);
    const store = new ProposalStore();
    const tool = proposeSpaceChangeTool(root, "cook", store);
    const text = yaml.replace("name: Cooking", "name: Kitchen");
    const ok = await tool.run({ path: "space.yaml", text }, ctx());
    const pid = /^proposal (prop_[0-9a-f-]{36}): space\.yaml$/.exec(ok.summary)?.[1];
    expect(ok.ok).toBe(true);
    expect(store.get(pid!)).toMatchObject({ spaceId: "cook", path: "space.yaml", text });
    for (const args of [{ path: "../x", text: "x" }, { path: "notes.txt", text: "x" }, { path: "space.yaml", text: "id: [" }, { path: "space.yaml" }, { path: "space.yaml", text: "x", extra: 1 }]) {
      const r = await tool.run(args, ctx());
      expect(r.ok, JSON.stringify(args)).toBe(false);
    }
    expect(readFileSync(join(root, "cook", "space.yaml"), "utf8")).toBe(yaml);
    expect(readdirSync(join(root, "cook"))).toEqual(["space.yaml"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("proposeNewSpaceTool: stores a checked proposal, refuses a taken id and a bad skill, never writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "newspace-"));
  try {
    mkdirSync(join(root, "taken"));
    const store = new NewSpaceStore();
    const tool = proposeNewSpaceTool(root, store, ["fetch_url"]);
    const yaml = (id: string) => `id: ${id}\nname: N\ndescription: d\nlead: lead\nagents: [lead]\ntools: []\n`;
    const agent = { name: "lead", content: "---\nname: lead\ndescription: d\n---\nDo it.\n" };
    const ok = await tool.run({ id: "fresh", space_yaml: yaml("fresh"), agents: [agent], skills: [{ name: "tips", content: "---\nname: tips\ndescription: d\n---\nB\n" }] }, ctx());
    const pid = /^new-space (prop_[0-9a-f-]{36}): fresh$/.exec(ok.summary)?.[1];
    expect(ok.ok).toBe(true);
    expect(store.get(pid!)).toMatchObject({ id: "fresh", files: { spaceYaml: yaml("fresh") } });
    const taken = await tool.run({ id: "taken", space_yaml: yaml("taken"), agents: [agent] }, ctx());
    expect(taken.ok).toBe(false);
    expect(taken.text).toMatch(/space\.exists.*another id/);
    for (const args of [{ id: "x", space_yaml: yaml("x"), agents: [agent], skills: [{ name: "tips", content: "nope" }] }, { id: "Bad", space_yaml: "x", agents: [agent] }, { id: "x", space_yaml: yaml("x") }, { id: "x", space_yaml: yaml("x"), agents: [agent], extra: 1 }]) {
      expect((await tool.run(args, ctx())).ok, JSON.stringify(args)).toBe(false);
    }
    expect(readdirSync(root)).toEqual(["taken"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setting off: no research_search in chatTools; on, it is a search tool", () => {
  const jev = { key: "k", model: "m", url: "http://jev.test", timeout_ms: 1000, price_in_per_mtok: 0.042 };
  const names = (research: boolean) => chatTools({ config: { tools: { web: { ...WEB, research: { enabled: research } } }, routing: { jev } } as unknown as Config }).filter((t) => t.group === "search").map((t) => t.name);
  expect(names(false)).toEqual(["search_web", "fetch_url"]);
  expect(names(true)).toEqual(["search_web", "fetch_url", "research_search"]);
});
