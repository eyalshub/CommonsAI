import { afterEach, expect, test, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chatSystem, CITE_SYSTEM } from "../src/dashboard/chat-loop.ts";
import { chatTools, toolDefinitions, type ToolCtx } from "../src/chat-tools.ts";
import type { Config } from "../src/config.ts";
import { openapiDocument, type Tools } from "../src/tools/server.ts";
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
  let n = 0;
  return { signal: new AbortController().signal, client: "app", chatId: "c1", nextSource: () => ++n };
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

test("search_web numbers results from the shared counter and cuts the text; fetch_url is one numbered source", async () => {
  const searxng = await serve(() => ({ body: JSON.stringify({ results: [{ title: "A", url: "https://a.example/", content: "x".repeat(400) }, { title: "B", url: "javascript:alert(1)", content: "bad" }, { title: "C", url: "https://c.example/", content: "c" }] }) }));
  const extract = await serve((_, body) => ({ body: JSON.stringify([{ page_content: "page text ".repeat(100), metadata: { title: "The page", source: JSON.parse(body).urls[0] } }]) }));
  const tools = chatTools({ config: config({ searxng_url: searxng, extract_url: extract }), web: { lookup: PUBLIC } });
  const search = tools.find((t) => t.name === "search_web")!;
  const c = ctx();
  const r = await search.run({ query: "hello" }, c);
  expect(r.ok).toBe(true);
  expect(r.sources).toEqual([{ n: 1, url: "https://a.example/", title: "A" }, { n: 2, url: "https://c.example/", title: "C" }]); // the javascript: hit is dropped
  expect(r.text.startsWith("[1] A\nhttps://a.example/")).toBe(true);
  expect(r.text.length).toBeLessThanOrEqual(301);
  const page = await tools.find((t) => t.name === "fetch_url")!.run({ url: "https://example.com/p" }, c);
  expect(page).toMatchObject({ ok: true, summary: "The page", sources: [{ n: 3, url: "https://example.com/p", title: "The page" }] });
  expect(page.text.length).toBeLessThanOrEqual(301);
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

test("chatTools lists only what is enabled and mounted, with parameters equal to the OpenAPI schema; definitions are function tools", () => {
  expect(chatTools({ config: config({ enabled: false }) })).toEqual([]);
  const mounted = { reach: true, cookbook: false, scrape: true };
  const callTool = vi.fn(async () => ({ status: 200, body: { ok: true, text: "x" } }));
  const tools = chatTools({ config: config(), tools: { mounted, callTool } as unknown as Tools });
  expect(tools.map((t) => t.name)).toEqual(["search_web", "fetch_url", "reach_read", "reach_search", "reach_subtitle", "geo_scrape", "geo_compare"]);
  expect(tools.map((t) => t.group)).toEqual(["search", "search", "tools", "tools", "tools", "tools", "tools"]);
  const doc = openapiDocument("", mounted) as { paths: Record<string, { post: { requestBody: { content: { "application/json": { schema: object } } } } }> };
  for (const t of tools.filter((x) => x.group === "tools")) expect(t.parameters).toEqual(doc.paths[`/${t.name}`]!.post.requestBody.content["application/json"].schema);
  expect(toolDefinitions(tools)[2]).toEqual({ type: "function", function: { name: "reach_read", description: expect.any(String), parameters: tools[2]!.parameters } });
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

test("chatSystem: the date and time to 15 minutes in the machine zone, then the citation rule only with a search tool", () => {
  const tz = "Asia/Jerusalem";
  expect(chatSystem({ search: false, now: new Date("2026-12-14T15:07:00Z"), tz })).toBe("Current date and time: Monday 2026-12-14 17:00 (Asia/Jerusalem).");
  expect(chatSystem({ search: true, now: new Date("2026-12-14T15:47:00Z"), tz })).toBe(`Current date and time: Monday 2026-12-14 17:45 (Asia/Jerusalem).\n\n${CITE_SYSTEM}`);
  expect(chatSystem({ search: false, now: new Date("2026-12-14T22:05:00Z"), tz })).toBe("Current date and time: Tuesday 2026-12-15 00:00 (Asia/Jerusalem).");
});

test("search_chats and view_chat exist only with a chat store, run read-only, and refuse a bad query before running", async () => {
  const { openDb } = await import("../src/db.ts");
  const { ChatStore } = await import("../src/chats.ts");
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
