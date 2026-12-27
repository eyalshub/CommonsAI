import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readRoutes } from "../src/dashboard/api.ts";
import type { DashboardDeps } from "../src/dashboard/http.ts";
import { openDb } from "../src/store/db.ts";
import { startCommons } from "./helpers/mock-upstream.ts";
import { capture, planViolations } from "./helpers/plans.ts";
import { rebuildRequests, type FixtureLine } from "./helpers/replay.ts";

const fixture = readFileSync("fixtures/claude-code-loop.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as FixtureLine);
const TOKEN = "agent-token-0123456789";
const SECRET = "upstream-secret-value";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** An MCP server with `echo` and `boom`; `boom` fails with an error text that repeats a URL and the token. */
async function fakeMcp(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const m = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string } };
      if (m.id === undefined) return void res.writeHead(202).end();
      const reply = (x: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...x }));
      if (m.method === "initialize") return reply({ result: { protocolVersion: "2025-06-18" } });
      if (m.method === "tools/list") return reply({ result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }, { name: "boom" }] } });
      if (m.params?.name === "boom") return reply({ error: { message: `bad key ${SECRET} at http://h.test/private/path?k=1` } });
      reply({ result: { content: [{ type: "text", text: "hi" }] } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret-path/mcp`, server };
}

/** Commons on a file db (so the dashboard has its reader worker, as serve does) with one outside server and two agent profiles. */
async function start(opts: { enabled: boolean }) {
  const mcp = await fakeMcp();
  process.env.INTEGRATIONS_TEST_TOKEN = SECRET;
  cleanup.push(() => delete process.env.INTEGRATIONS_TEST_TOKEN);
  const dir = mkdtempSync(join(tmpdir(), "commons-integrations-"));
  const db = openDb(join(dir, "commons.db"));
  const server = (url: string) => ({ url, token_env: "INTEGRATIONS_TEST_TOKEN", allow: ["echo", "boom"], clients: ["anthropic"], timeout_ms: 2000, max_chars: 8000, max_concurrency: 2 });
  const profile = { mode: "agent" as const, side_models: [] };
  const c = await startCommons(fixture, {
    db,
    uiDir: mkdtempSync(join(tmpdir(), "commons-ui-")),
    // "anthropic" is also a provider name, as a second kind of agent is
    clients: { anthropic: { ...profile, token: TOKEN, limits: { daily_usd: 5, rpm: 30 } }, quiet: { ...profile, token: `${TOKEN}-q` }, chatui: { mode: "chat", side_models: [], token: `${TOKEN}-c` } },
    upstream: { enabled: opts.enabled, servers: { fake: server(mcp.url), gone: server("http://127.0.0.1:1/mcp") } },
  });
  cleanup.push(async () => {
    await c.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const raw = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((ok, fail) => {
      request({ host: "127.0.0.1", port: c.port, path, agent: false, headers: { host: `127.0.0.1:${c.port}`, ...headers } }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => ok({ status: res.statusCode!, headers: res.headers, text }));
      }).on("error", fail).end();
    });
  const cookie = String((await raw(`/_commons/?t=${c.dashboard!.oneTimeToken()}`)).headers["set-cookie"]).split(";")[0]!;
  const get = async () => {
    const r = await raw("/_commons/api/v1/integrations?range=1d", { cookie });
    expect(r.status, r.text).toBe(200);
    return { text: r.text, body: JSON.parse(r.text) };
  };
  const auth = { authorization: `Bearer ${TOKEN}` };
  const tool = (name: string) => fetch(`${c.base}/tools/${name}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
  const chat = () => fetch(c.base + fixture[0]!.endpoint, { method: "POST", headers: { "content-type": "application/json", "x-api-key": TOKEN }, body: JSON.stringify(rebuildRequests(fixture)[0]) });
  return { ...c, db, get, tool, chat, list: () => fetch(`${c.base}/tools/openapi.json`, { headers: auth }) };
}

test("GET integrations reads the mount state on the main thread, counts calls, and leaks no token, variable name or URL", async () => {
  const c = await start({ enabled: true });
  await (await c.list()).text(); // connects the servers
  expect((await c.tool("fake__echo")).status).toBe(200);
  expect((await c.tool("fake__boom")).status).toBe(502);
  await (await c.chat()).text();
  const { text, body } = await c.get();
  expect(body.enabled).toBe(true);
  const [fake, gone] = body.servers;
  // the reader worker has no mounts: answered there, the status and tools would be lost
  expect(fake).toMatchObject({ name: "fake", status: "ok", tools: ["fake__echo", "fake__boom"], clients: ["anthropic"], calls: 2, errors: 1 });
  expect(fake.host).toMatch(/^127\.0\.0\.1:\d+$/);
  expect(fake.def_chars).toBeGreaterThan(0);
  expect(fake.last_error).toContain("bad key [token] at h.test");
  expect(gone).toMatchObject({ name: "gone", status: "down", tools: [], calls: 0, last_error: null });
  expect(gone.error).toEqual(expect.any(String));
  for (const leak of [SECRET, "INTEGRATIONS_TEST_TOKEN", "secret-path", "private/path", TOKEN]) expect(text).not.toContain(leak);

  expect(body.agents.map((a: { name: string }) => a.name)).toEqual(["anthropic", "quiet"]); // a chat profile is not an agent
  const [seen, never] = body.agents;
  expect(seen).toMatchObject({ requests: 1, errors: 0, daily_usd: 5, rpm: 30, as_provider: { requests: 1, errors: 0 } });
  expect(seen.last_at).toEqual(expect.any(String));
  expect(seen.cost_usd).toBeGreaterThan(0);
  expect(seen.today_usd).toBeCloseTo(seen.cost_usd, 10);
  expect(never).toMatchObject({ last_at: null, requests: 0, cost_usd: 0, daily_usd: null, rpm: null, as_provider: null });

  // §11.2: the reads of `requests` stay on covering indexes
  const route = readRoutes({ config: c.config, db: c.db } as DashboardDeps).find((r) => r.path === "/integrations")!;
  const { violations, reads } = planViolations(c.db, await capture(c.db, () => route.handle({}, new URLSearchParams("range=30d"), undefined)));
  expect(violations).toEqual([]);
  expect(reads).toBeGreaterThan(0);
});

test("GET integrations with MCP off lists the configured servers as never probed", async () => {
  const c = await start({ enabled: false });
  const { body } = await c.get();
  expect(body.enabled).toBe(false);
  expect(body.servers.map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([["fake", "unprobed"], ["gone", "unprobed"]]);
});
