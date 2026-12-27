import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/core/config.ts";

const dir = mkdtempSync(join(tmpdir(), "cm-mcpup-"));
let n = 0;
const base = "providers: { anthropic: { kind: anthropic, key: $A } }\nmodels: [{ name: m, provider: anthropic, tier: fast }]\n";
const load = (tools: string) => {
  const file = join(dir, `c${n++}.yaml`);
  writeFileSync(file, `${base}tools: { mcp_upstream: ${tools} }\n`);
  return loadConfig(file, { A: "k" }).tools.mcp_upstream;
};

test("mcp_upstream: off by default, a server gets its defaults and clients [] (nobody)", () => {
  const file = join(dir, "d.yaml");
  writeFileSync(file, base);
  expect(loadConfig(file, { A: "k" }).tools.mcp_upstream).toEqual({ enabled: false, servers: {} });
  const c = load("{ enabled: true, servers: { rea: { url: 'http://127.0.0.1:9000/mcp', token_env: REA_TOKEN, allow: [open_binary] } } }");
  expect(c?.servers.rea).toEqual({ url: "http://127.0.0.1:9000/mcp", token_env: "REA_TOKEN", allow: ["open_binary"], clients: [], timeout_ms: 15000, max_chars: 8000, max_concurrency: 2 });
});

test("mcp_upstream: a bad server name, a non-http url and a token_env that is a value are refused", () => {
  expect(() => load("{ servers: { Bad_Name: { url: 'http://h/mcp' } } }")).toThrow(ConfigError);
  expect(() => load("{ servers: { a: { url: 'ftp://h/mcp' } } }")).toThrow(ConfigError);
  expect(() => load("{ servers: { a: { url: 'http://h/mcp', token_env: sk-live-123 } } }")).toThrow(ConfigError);
});

// ---- the client against an in-process fake MCP server (no network beyond 127.0.0.1) ----
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll } from "vitest";
import type { McpUpstreamServer } from "../src/core/config.ts";
import { createUpstream } from "../src/tools/mcp-client/client.ts";

const servers: Server[] = [];
afterAll(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));
type Seen = { auth?: string; session?: string; methods: string[] };
const body = (req: IncomingMessage) => new Promise<any>((res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => res(b ? JSON.parse(b) : {})); });

/** A fake server: `sse` answers tools/call as an event stream; `long` returns 50 chars of text. */
async function fake(opts: { sse?: boolean; token?: string; pages?: boolean; names?: string[]; len?: number } = {}) {
  const seen: Seen = { methods: [] };
  const s = createServer(async (req, res) => {
    const m = await body(req);
    seen.auth = req.headers.authorization;
    seen.session = req.headers["mcp-session-id"] as string | undefined;
    seen.methods.push(m.method);
    if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) return void res.writeHead(401).end();
    if (m.id === undefined) return void res.writeHead(202).end();
    const send = (result: unknown) => {
      const msg = JSON.stringify({ jsonrpc: "2.0", id: m.id, result });
      if (opts.sse && m.method === "tools/call") res.writeHead(200, { "content-type": "text/event-stream" }).write(`: ping\n\nevent: message\ndata: ${msg}\n\n`); // stream stays open
      else res.writeHead(200, { "content-type": "application/json", ...(m.method === "initialize" ? { "mcp-session-id": "S1" } : {}) }).end(msg);
    };
    if (m.method === "initialize") return send({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake", version: "1" } });
    if (m.method === "tools/list") return send(opts.pages && !m.params?.cursor ? { tools: [{ name: "a", description: "A" }], nextCursor: "p2" } : { tools: (opts.pages ? ["b"] : (opts.names ?? ["echo"])).map((name) => ({ name, description: `Tool ${name}`, inputSchema: { type: "object", properties: { x: { type: "string" } } } })) });
    if (m.method === "tools/call" && m.params.name === "rpcerr") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "boom" } }));
    if (m.method === "tools/call") return send({ content: [{ type: "text", text: "x".repeat(opts.len ?? 50) }, { type: "image" }], isError: m.params.name === "bad" });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } }));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  servers.push(s);
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`, seen };
}
const cfg = (url: string, over: Partial<McpUpstreamServer> = {}): McpUpstreamServer => ({ url, allow: [], clients: [], timeout_ms: 2000, max_chars: 8000, max_concurrency: 2, ...over });

test("client: initialize, initialized, tools/list (paged) and a call; the session id is echoed", async () => {
  const f = await fake({ pages: true });
  const up = createUpstream("fake", cfg(f.url));
  expect((await up.connect()).map((t) => t.name)).toEqual(["a", "b"]);
  expect(f.seen.methods).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list"]);
  expect(f.seen.session).toBe("S1");
  const out = await up.call("echo", { x: "1" });
  expect(out).toMatchObject({ ok: true, kept: 50 + 1 + "[image omitted]".length, total: 50 + 1 + "[image omitted]".length });
});

test("client: the result text is cut to max_chars and says chars kept and total; an SSE reply is read to its response", async () => {
  const f = await fake({ sse: true });
  const up = createUpstream("fake", cfg(f.url, { max_chars: 20 }));
  await up.connect();
  const out = await up.call("echo", {});
  expect(out.kept).toBe(20);
  expect(out.text).toHaveLength(20);
  expect(out.total).toBe(66);
  expect((await up.call("bad", {})).ok).toBe(false); // isError
});

test("client: the token comes from token_env at call time; an unset variable and a wrong token fail without printing it", async () => {
  const f = await fake({ token: "sekret" });
  await expect(createUpstream("fake", cfg(f.url, { token_env: "NOPE" }), {}).connect()).rejects.toThrow(/NOPE is not set/);
  const good = createUpstream("fake", cfg(f.url, { token_env: "T" }), { T: "sekret" });
  expect(await good.connect()).toHaveLength(1);
  const bad = createUpstream("fake", cfg(f.url, { token_env: "T" }), { T: "wrong-value" });
  const err = await bad.connect().catch((e: Error) => e);
  expect((err as Error).message).toMatch(/HTTP 401/);
  expect((err as Error).message).not.toMatch(/wrong-value|sekret/);
});

test("client: a server that is down rejects; a JSON-RPC error carries its message", async () => {
  await expect(createUpstream("down", cfg("http://127.0.0.1:1/mcp")).connect()).rejects.toThrow();
  const f = await fake();
  const up = createUpstream("fake", cfg(f.url));
  await up.connect();
  await expect(up.call("rpcerr", {})).rejects.toThrow(/tools\/call failed: boom/);
});

// ---- mounted on /tools and /tools/mcp ----
import { createTools } from "../src/tools/server.ts";
import type { EventInput } from "../src/store/events.ts";

const TOK = { a: "a".repeat(16), b: "b".repeat(16) };
const AUTH = (who: "a" | "b") => ({ authorization: `Bearer ${TOK[who]}`, "content-type": "application/json" });

/** createTools over real http with two profiles (a, b) and the given upstream servers; `clients` decides who sees each server. */
async function mount(servers: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) {
  const file = join(dir, `m${n++}.yaml`);
  writeFileSync(file, `${base}clients: { a: { token: "${TOK.a}", mode: chat }, b: { token: "${TOK.b}", mode: chat } }\ntools: { mcp: { enabled: true }, mcp_upstream: { enabled: true, servers: ${JSON.stringify(servers)} } }\n`);
  const events: EventInput[] = [];
  const tools = createTools({ config: loadConfig(file, { A: "k" }), event: (e) => events.push(e), upstream: { env } });
  const probe = await tools.probe();
  const http = createServer((req, res) => void tools.handle(req, res).then((done) => done || res.writeHead(404).end()));
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  servers_.push(http);
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/tools`;
  const rpc = async (who: "a" | "b", method: string, params?: unknown) => ((await (await fetch(`${url}/mcp`, { method: "POST", headers: AUTH(who), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any);
  return { url, probe, events, rpc };
}
const servers_: Server[] = [];
afterAll(() => Promise.all(servers_.map((s) => new Promise((r) => s.close(r)))));
const names = async (m: Awaited<ReturnType<typeof mount>>, who: "a" | "b") => Object.keys(((await (await fetch(`${m.url}/openapi.json`, { headers: AUTH(who) })).json()) as any).paths);

test("mounted: only allowed tools, only for profiles in clients; the same list on /tools/openapi.json and /tools/mcp", async () => {
  const f = await fake({ names: ["echo", "secret"] });
  const m = await mount({ rea: { url: f.url, allow: ["echo", "missing"], clients: ["a"] } });
  expect(m.probe).toContain("tools: mcp-upstream rea 1 tools");
  expect(await names(m, "a")).toEqual(["/rea__echo"]); // `secret` is not in allow, `missing` is not listed
  expect(await names(m, "b")).toEqual([]);
  expect((await m.rpc("a", "tools/list")).result.tools.map((t: any) => t.name)).toEqual(["rea__echo"]);
  expect((await m.rpc("b", "tools/list")).result.tools).toEqual([]);
});

test("mounted: a call is recorded with chars kept and total; a tool outside allow or a profile outside clients is 404 / unknown tool", async () => {
  const f = await fake({ names: ["echo", "secret"] });
  const m = await mount({ rea: { url: f.url, allow: ["echo"], clients: ["a"], max_chars: 100 } });
  const post = (who: "a" | "b", tool: string) => fetch(`${m.url}/${tool}`, { method: "POST", headers: AUTH(who), body: JSON.stringify({ x: "1" }) });
  const ok = await post("a", "rea__echo");
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, chars_kept: 66, chars_total: 66 });
  expect(m.events.find((e) => e.code === "tools.mcp-upstream")?.json).toMatchObject({ server: "rea", tool: "rea__echo", ok: true, client: "a", via: "openapi", chars_kept: 66, chars_total: 66 });
  expect((await post("a", "rea__secret")).status).toBe(404);
  expect((await post("b", "rea__echo")).status).toBe(404);
  const viaMcp = await m.rpc("a", "tools/call", { name: "rea__echo", arguments: {} });
  expect(viaMcp.result).toMatchObject({ isError: false });
  expect((await m.rpc("b", "tools/call", { name: "rea__echo", arguments: {} })).error.message).toMatch(/unknown tool/);
});

test("mounted: the result is cut to max_chars in the answer and the record; one server down does not stop the other, a bad token_env is NOT found", async () => {
  const f = await fake({ names: ["echo"], len: 300 });
  const m = await mount({
    good: { url: f.url, allow: ["echo"], clients: ["a"], max_chars: 100 },
    gone: { url: "http://127.0.0.1:1/mcp", allow: ["echo"], clients: ["a"], timeout_ms: 1000 },
    noenv: { url: f.url, allow: ["echo"], clients: ["a"], token_env: "UNSET_VAR" },
  });
  expect(m.probe).toContain("tools: mcp-upstream good 1 tools");
  expect(m.probe).toMatch(/mcp-upstream gone NOT found/);
  expect(m.probe).toMatch(/mcp-upstream noenv NOT found \(noenv: environment variable UNSET_VAR is not set\)/);
  expect(await names(m, "a")).toEqual(["/good__echo"]);
  const r = await (await fetch(`${m.url}/good__echo`, { method: "POST", headers: AUTH("a"), body: "{}" })).json();
  expect(r).toMatchObject({ chars_kept: 100, chars_total: 316 });
  expect((r as { text: string }).text).toHaveLength(100);
});
