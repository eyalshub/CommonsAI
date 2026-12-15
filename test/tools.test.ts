import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";
import type { FixtureLine } from "./helpers/replay.ts";
import { createTools } from "../src/tools/server.ts";
import { serviceRunner, type RunResult, type Runner } from "../src/tools/reach/reach.ts";
import { createServer } from "node:http";
import { buildCorpus } from "../src/tools/cookbook/import.ts";
import { openCookbook, type Cookbook } from "../src/tools/cookbook/cookbook.ts";
import { startCommons } from "./helpers/mock-upstream.ts";

const TOKEN = "t".repeat(16);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const CLIENTS = { ui: { token: TOKEN, mode: "chat" as const, side_models: [] } };
type Doc = Record<string, unknown>;
const reachDoc = (extra: Doc = {}): Doc => ({ schema_version: 1, ok: true, channel: "github", action: "read", backend: "api", items: [{ title: "a", text: "hello" }], error: null, ...extra });
const result = (doc: Doc, code = 0): RunResult => ({ stdout: JSON.stringify(doc), stderr: "", code, timedOut: false });

/** A fake runner: records every argument list, answers from `answer` (swappable per step). */
function fakeRunner(answer: (args: string[], timeoutMs: number) => Promise<RunResult> = async () => result(reachDoc())) {
  const calls: string[][] = [];
  const run: Runner & { calls: string[][]; answer: typeof answer } = Object.assign(
    (args: string[], timeoutMs: number) => {
      calls.push(args);
      return run.answer(args, timeoutMs);
    },
    { calls, answer },
  );
  return run;
}
const up = (runner: Runner, tools: Record<string, unknown> = {}) =>
  startCommons([], { clients: CLIENTS, tools: { enabled: true, timeout_s: 1, concurrency: 1, ...tools }, runner });
const post = (base: string, op: string, body: unknown, headers: Record<string, string> = AUTH) =>
  fetch(`${base}/tools/${op}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("openapi: GET /tools/openapi.json → 200 json; servers[0].url is http://127.0.0.1:<port>/tools; operationIds reach_read, reach_search, reach_subtitle; each requestBody names its required fields", async () => {
  const a = await up(fakeRunner());
  try {
    const r = await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    const doc = (await r.json()) as { openapi: string; servers: { url: string }[]; paths: Record<string, { post: { operationId: string; description: string; requestBody: { content: { "application/json": { schema: { required: string[] } } } } } }> };
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers[0]!.url).toBe(`http://127.0.0.1:${a.port}/tools`);
    const ops = Object.fromEntries(Object.entries(doc.paths).map(([p, v]) => [p, v.post.operationId]));
    expect(ops).toEqual({ "/reach_read": "reach_read", "/reach_search": "reach_search", "/reach_subtitle": "reach_subtitle" });
    const required = (p: string) => doc.paths[p]!.post.requestBody.content["application/json"].schema.required;
    expect(required("/reach_read")).toEqual(["url"]);
    expect(required("/reach_search")).toEqual(["channel", "query"]);
    expect(required("/reach_subtitle")).toEqual(["url"]);
    for (const p of Object.keys(doc.paths)) expect(doc.paths[p]!.post.description.length).toBeGreaterThan(20);
  } finally {
    await a.close();
  }
});

test("auth: no token → 401 and one auth event with code tools.auth; a wrong token → 401; GET /tools and /tools/ with a token → 404 json", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const none = await fetch(`${a.base}/tools/openapi.json`);
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ error: "a client profile token is required" });
    const auth = a.events().filter((e) => e.kind === "auth");
    expect(auth).toHaveLength(1);
    expect(auth[0]!.code).toBe("tools.auth");
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" }, { authorization: "Bearer wrong-token-wrong" })).status).toBe(401);
    expect(runner.calls).toHaveLength(0);
    for (const path of ["/tools", "/tools/"]) {
      const r = await fetch(`${a.base}${path}`, { headers: AUTH });
      expect(r.status).toBe(404);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(typeof ((await r.json()) as { error: string }).error).toBe("string");
    }
  } finally {
    await a.close();
  }
});

test("mount: tools.reach.enabled false → GET /tools/openapi.json is the gateway's 404", async () => {
  const a = await startCommons([], { clients: CLIENTS });
  try {
    const r = await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH });
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { message: string } }).error.message).toMatch(/no route for GET \/tools\/openapi\.json/);
  } finally {
    await a.close();
  }
});

test("reach_read: url ftp://, 3000 chars, https://github.com.evil.io/x, https://evilgithub.com/x, https://u:p@github.com/x → 400 naming url; https://gist.github.com/x and https://youtu.be/abc → the runner is called", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const bad = ["ftp://github.com/x", `https://github.com/${"a".repeat(3000)}`, "https://github.com.evil.io/x", "https://evilgithub.com/x", "https://u:p@github.com/x", "javascript:alert(1)", 5];
    for (const url of bad) {
      const r = await post(a.base, "reach_read", { url });
      expect(r.status, String(url).slice(0, 40)).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/^url: /);
    }
    expect(((await (await post(a.base, "reach_read", {})).json()) as { error: string }).error).toMatch(/^url: /);
    expect(runner.calls).toHaveLength(0);
    for (const url of ["https://gist.github.com/x", "https://youtu.be/abc"]) expect((await post(a.base, "reach_read", { url })).status).toBe(200);
    expect(runner.calls).toEqual([["read", "https://gist.github.com/x", "--timeout", "1"], ["read", "https://youtu.be/abc", "--timeout", "1"]]);
    // the runner gets the normalized href, so Python's parser sees the host Node checked (a backslash before @ reads as evil.com raw)
    expect((await post(a.base, "reach_read", { url: "https://github.com\\@evil.com/" })).status).toBe(200);
    expect((await post(a.base, "reach_read", { url: "HTTPS://GitHub.com/x?q=1#f" })).status).toBe(200);
    expect(runner.calls.slice(2).map((c) => c[1])).toEqual(["https://github.com/@evil.com/", "https://github.com/x?q=1#f"]);
  } finally {
    await a.close();
  }
});

test("reach_search: channel v2ex → 400; limit 50 → 400; query '--help' → 400; args are [channel, 'search', query, '--limit', '5', '--timeout', '1']", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    const cases: [Doc, RegExp][] = [
      [{ channel: "v2ex", query: "x" }, /^channel: /],
      [{ channel: "github", query: "x", limit: 50 }, /^limit: /],
      [{ channel: "github", query: "--help" }, /^query: /],
      [{ channel: "github", query: "-x" }, /^query: /],
      [{ channel: "github", query: "" }, /^query: /],
      [{ channel: "github" }, /^query: /],
    ];
    for (const [body, re] of cases) {
      const r = await post(a.base, "reach_search", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(re);
    }
    expect(runner.calls).toHaveLength(0);
    expect((await post(a.base, "reach_search", { channel: "reddit", query: "node sqlite" })).status).toBe(200);
    expect((await post(a.base, "reach_search", { channel: "youtube", query: "q", limit: 20 })).status).toBe(200);
    expect(runner.calls).toEqual([["reddit", "search", "node sqlite", "--limit", "5", "--timeout", "1"], ["youtube", "search", "q", "--limit", "20", "--timeout", "1"]]);
  } finally {
    await a.close();
  }
});

test("reach_subtitle: lang 'he;rm' → 400; default lang he,en,en-orig; args as spec'd", async () => {
  const runner = fakeRunner();
  const a = await up(runner);
  try {
    for (const lang of ["he;rm", "he,", "", "a".repeat(65), "-x", "--help", "he,-x"]) {
      const r = await post(a.base, "reach_subtitle", { url: "https://www.youtube.com/watch?v=abc", lang });
      expect(r.status, lang).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/^lang: /);
    }
    expect(runner.calls).toHaveLength(0);
    expect((await post(a.base, "reach_subtitle", { url: "https://www.youtube.com/watch?v=abc" })).status).toBe(200);
    expect((await post(a.base, "reach_subtitle", { url: "https://youtu.be/abc", lang: "en-US,fr" })).status).toBe(200);
    expect(runner.calls).toEqual([
      ["youtube", "subtitle", "https://www.youtube.com/watch?v=abc", "--lang", "he,en,en-orig", "--timeout", "1"],
      ["youtube", "subtitle", "https://youtu.be/abc", "--lang", "en-US,fr", "--timeout", "1"],
    ]);
  } finally {
    await a.close();
  }
});

test("200: the runner's JSON body is returned as-is; one tool event with json.tool 'reach_read', ok true, exit 0, client 'ui'", async () => {
  const a = await up(fakeRunner());
  try {
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual(reachDoc());
    const tool = a.events().filter((e) => e.kind === "tool");
    expect(tool).toHaveLength(1);
    expect(tool[0]!.code).toBe("tools.reach");
    const json = JSON.parse(tool[0]!.json as string) as Record<string, unknown>;
    expect(json).toMatchObject({ tool: "reach_read", ok: true, exit: 0, client: "ui" });
    expect(typeof json.ms).toBe("number");
    expect(a.events().filter((e) => e.kind === "error")).toHaveLength(0);
  } finally {
    await a.close();
  }
});

test("200 on exit 1: {ok:false, error:{code:'UPSTREAM_BROKEN'}} with code 1 → 200, error intact, event ok false exit 1", async () => {
  const doc = reachDoc({ ok: false, items: [], error: { code: "UPSTREAM_BROKEN", message: "paused; retry later", hint: "wait" } });
  const a = await up(fakeRunner(async () => result(doc, 1)));
  try {
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(doc);
    const [tool] = a.events().filter((e) => e.kind === "tool");
    expect(JSON.parse(tool!.json as string)).toMatchObject({ tool: "reach_read", ok: false, exit: 1 });
    expect(a.events().filter((e) => e.kind === "error")).toHaveLength(0);
  } finally {
    await a.close();
  }
});

test("truncation: items[0].text of 1_000_000 chars → max_chars long, truncated true; a short text → no truncated key", async () => {
  const runner = fakeRunner(async () => result(reachDoc({ items: [{ text: "x".repeat(1_000_000) }, { text: "short" }] })));
  const a = await up(runner);
  try {
    const long = (await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()) as { items: { text: string }[]; truncated?: boolean };
    expect(long.items[0]!.text).toHaveLength(20000);
    expect(long.items[1]!.text).toBe("short");
    expect(long.truncated).toBe(true);
    runner.answer = async () => result(reachDoc());
    const short = (await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()) as Doc;
    expect("truncated" in short).toBe(false);
  } finally {
    await a.close();
  }
});

test("502: stdout 'garbage' → 502 {error:'no JSON on stdout'}; a rejecting runner with stderr 'maxBuffer exceeded' → 502 with that text; each also an error event tools.failed", async () => {
  const runner = fakeRunner(async () => ({ stdout: "garbage", stderr: "", code: 0, timedOut: false }));
  const a = await up(runner);
  try {
    const r1 = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r1.status).toBe(502);
    expect(await r1.json()).toEqual({ error: "no JSON on stdout" });
    runner.answer = () => Promise.reject(new Error("maxBuffer exceeded"));
    const r2 = await post(a.base, "reach_read", { url: "https://github.com/x" });
    expect(r2.status).toBe(502);
    expect(await r2.json()).toEqual({ error: "maxBuffer exceeded" });
    runner.answer = async () => ({ stdout: "[1,2]", stderr: "boom", code: 2, timedOut: false });
    expect(await (await post(a.base, "reach_read", { url: "https://github.com/x" })).json()).toEqual({ error: "boom" });
    const failed = a.events().filter((e) => e.kind === "error" && e.code === "tools.failed");
    expect(failed).toHaveLength(3);
    expect(a.events().filter((e) => e.kind === "tool")).toHaveLength(3);
  } finally {
    await a.close();
  }
});

test("504: a runner that resolves after 1500 ms with timeout_s 1 → 504 within 1.3 s; the slot is freed: a second call right after runs", async () => {
  const runner = fakeRunner(async () => {
    await sleep(1500);
    return result(reachDoc());
  });
  const a = await up(runner);
  try {
    const t0 = Date.now();
    const r = await post(a.base, "reach_read", { url: "https://github.com/x" });
    const ms = Date.now() - t0;
    expect(r.status).toBe(504);
    expect(ms).toBeLessThan(1450); // the plan says 1.3 s; the spec (§11.4) timeout_s + 1 s; a loaded machine added 300 ms once
    expect(await r.json()).toEqual({ error: "agent-reach did not answer within 1 s" });
    runner.answer = async () => result(reachDoc());
    const t1 = Date.now();
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" })).status).toBe(200);
    expect(Date.now() - t1).toBeLessThan(500);
    expect(runner.calls).toHaveLength(2);
    const [slow, fast] = a.events().filter((e) => e.kind === "tool").map((e) => JSON.parse(e.json as string) as Record<string, unknown>);
    expect(slow).toMatchObject({ ok: false, exit: null });
    expect(fast).toMatchObject({ ok: true, exit: 0 });
    expect(a.events().filter((e) => e.code === "tools.failed")).toHaveLength(1);
  } finally {
    await a.close();
  }
});

test("concurrency 1: two parallel calls → the second runner call starts after the first resolved (runner records start times)", async () => {
  const starts: number[] = [];
  const ends: number[] = [];
  const runner = fakeRunner(async () => {
    starts.push(Date.now());
    await sleep(200);
    ends.push(Date.now());
    return result(reachDoc());
  });
  const a = await up(runner);
  try {
    const [r1, r2] = await Promise.all([post(a.base, "reach_read", { url: "https://github.com/x" }), post(a.base, "reach_read", { url: "https://github.com/y" })]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(starts).toHaveLength(2);
    expect(starts[1]!).toBeGreaterThanOrEqual(ends[0]!);
  } finally {
    await a.close();
  }
});

test("probe: doctor JSON {result:{version:'1.6.0'}} → 'tools: agent-reach 1.6.0'; a rejecting runner → starts with 'tools: agent-reach NOT found'", async () => {
  const a = await startCommons([], { clients: CLIENTS });
  try {
    const ok = fakeRunner(async () => ({ stdout: JSON.stringify({ ok: true, result: { version: "1.6.0" } }), stderr: "", code: 0, timedOut: false }));
    expect(await createTools({ config: a.config, run: ok }).probe()).toBe("tools: agent-reach 1.6.0");
    expect(ok.calls).toEqual([["doctor"]]);
    const missing = fakeRunner(() => Promise.reject(new Error("spawn agent-reach ENOENT")));
    expect(await createTools({ config: a.config, run: missing }).probe()).toBe("tools: agent-reach NOT found (spawn agent-reach ENOENT)");
    const garbage = fakeRunner(async () => ({ stdout: "hi", stderr: "", code: 0, timedOut: false }));
    expect(await createTools({ config: a.config, run: garbage }).probe()).toMatch(/^tools: agent-reach NOT found \(/);
  } finally {
    await a.close();
  }
});

test("dispatch: with tools mounted, POST /tools/reach_read reaches the runner and POST /v1/messages still reaches the mock upstream; /_commons/ still answers the dashboard", async () => {
  const line: FixtureLine = {
    seq: 1, at: "2026-10-18T10:00:00Z", endpoint: "/v1/messages", client: { name: "claude_code" }, model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" }, stream: false,
    request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "hi" } },
    response: { status: 200, stopReason: "end_turn", content: [{ type: "text", text: "hello" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2 },
  };
  const runner = fakeRunner();
  const uiDir = mkdtempSync(join(tmpdir(), "commons-ui-"));
  writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>commons</title>");
  const a = await startCommons([line], { clients: CLIENTS, tools: { enabled: true }, runner, uiDir });
  try {
    expect((await post(a.base, "reach_read", { url: "https://github.com/x" })).status).toBe(200);
    expect(runner.calls).toHaveLength(1);
    const chat = await fetch(`${a.base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "sonnet", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }) });
    expect(chat.status).toBe(200);
    expect(a.mock.calls).toHaveLength(1);
    expect((await fetch(`${a.base}/_commons/`, { redirect: "manual" })).status).toBe(200);
    expect(runner.calls).toHaveLength(1);
  } finally {
    await a.close();
  }
});

// chef §5.3: the cookbook tools on the same mount
const cookbookUp = (cookbook: Cookbook | Error, reach = false) => startCommons([], { clients: CLIENTS, tools: { enabled: reach }, cookbook });
const fixtureCookbook = (() => {
  let cb: Cookbook | undefined;
  return () => {
    if (cb) return cb;
    const fix = (f: string) => join(import.meta.dirname, "..", "fixtures", "cookbook", f);
    const out = join(mkdtempSync(join(tmpdir(), "tools-cookbook-")), "cookbook.db");
    buildCorpus({ recipesCsv: fix("RAW_recipes.csv"), interactionsCsv: fix("RAW_interactions.csv"), pages: JSON.parse(readFileSync(fix("pages.json"), "utf8")), out, now: new Date("2026-11-17T00:00:00Z") });
    return (cb = openCookbook(out, 20000));
  };
})();

test("cookbook mount: reach off, cookbook on → openapi lists only dish_lookup, pantry_match, cookbook_read; a reach op is 404", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    const doc = (await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, { post: { operationId: string } }> };
    expect(Object.values(doc.paths).map((p) => p.post.operationId)).toEqual(["dish_lookup", "pantry_match", "cookbook_read"]);
    expect((await post(a.base, "reach_read", { url: "https://github.com/a/b" })).status).toBe(404);
  } finally {
    await a.close();
  }
});

test("cookbook mount: reach and cookbook on → openapi lists all six", async () => {
  const a = await cookbookUp(fixtureCookbook(), true);
  try {
    const doc = (await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(["/reach_read", "/reach_search", "/reach_subtitle", "/dish_lookup", "/pantry_match", "/cookbook_read"]);
  } finally {
    await a.close();
  }
});

test("cookbook: POST /tools/dish_lookup → 200 with found and corpus; one tool event tools.cookbook with tool, ms, ok, found, client", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    const r = await post(a.base, "dish_lookup", { dish: "shakshuka" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { found: boolean; versions: unknown[]; corpus: unknown };
    expect(body.found).toBe(true);
    expect(body.versions.length).toBeGreaterThan(0);
    expect(body.corpus).toEqual({ imported_at: "2026-11-17T00:00:00.000Z", recipes: 12, pages: 2 });
    const ev = a.events().filter((e) => e.code === "tools.cookbook");
    expect(ev.map((e) => JSON.parse(e.json as string))).toEqual([{ tool: "dish_lookup", ms: expect.any(Number), ok: true, found: true, client: "ui", via: "openapi" }]);
    expect((await (await post(a.base, "pantry_match", { ingredients: ["eggs", "tomato"] })).json()) as object).toMatchObject({ found: true });
    expect((await (await post(a.base, "cookbook_read", { topic: "braising" })).json()) as object).toMatchObject({ found: true, title: "Cookbook:Braising" });
  } finally {
    await a.close();
  }
});

test("cookbook: invalid bodies → 400 (limit 11, empty ingredients, empty dish, 31 ingredients); no token → 401", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    expect((await post(a.base, "dish_lookup", { dish: "x", limit: 11 })).status).toBe(400);
    expect((await post(a.base, "dish_lookup", { dish: "" })).status).toBe(400);
    expect((await post(a.base, "pantry_match", { ingredients: [] })).status).toBe(400);
    expect((await post(a.base, "pantry_match", { ingredients: Array(31).fill("egg") })).status).toBe(400);
    expect((await post(a.base, "cookbook_read", { topic: "x" }, {})).status).toBe(401);
  } finally {
    await a.close();
  }
});

test("cookbook: enabled with a missing file → 503 { error: 'cookbook not found: …' }; probe says NOT found", async () => {
  const err = new Error("cookbook not found: /nowhere/cookbook.db");
  const a = await cookbookUp(err);
  try {
    const r = await post(a.base, "dish_lookup", { dish: "shakshuka" });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "cookbook not found: /nowhere/cookbook.db" });
    expect(await createTools({ config: a.config, cookbook: err }).probe()).toBe("tools: cookbook NOT found (cookbook not found: /nowhere/cookbook.db)");
  } finally {
    await a.close();
  }
});

test("tool events carry via: openapi", async () => {
  const a = await up(fakeRunner());
  try {
    await post(a.base, "reach_read", { url: "https://github.com/x" });
    const [ev] = a.events().filter((e) => e.code === "tools.reach");
    expect(JSON.parse(ev!.json as string).via).toBe("openapi");
  } finally {
    await a.close();
  }
  const c = await cookbookUp(fixtureCookbook());
  try {
    await post(c.base, "dish_lookup", { dish: "shakshuka" });
    const [ev] = c.events().filter((e) => e.code === "tools.cookbook");
    expect(JSON.parse(ev!.json as string).via).toBe("openapi");
  } finally {
    await c.close();
  }
});

test("cookbook: probe line names the counts and the import day", async () => {
  const a = await cookbookUp(fixtureCookbook());
  try {
    expect(await createTools({ config: a.config, cookbook: fixtureCookbook() }).probe()).toBe("tools: cookbook 12 recipes, 2 pages (imported 2026-11-17)");
  } finally {
    await a.close();
  }
});

// ---- scrape family (geo_scrape, geo_compare): the sidecar is a fake fetch, DNS a fake lookup; nothing touches the network ----
const PUBLIC = async () => ["93.184.216.34"];
type Sent = { url: string; body: Record<string, unknown> };
function fakeSidecar(answer: (s: Sent, signal: AbortSignal | undefined) => Promise<Response> | Response = () => Response.json({ ok: true, fetch_tier: "1", markdown: "hi" })) {
  const sent: Sent[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const s = { url: String(url), body: JSON.parse(String(init.body ?? "{}")) as Record<string, unknown> };
    sent.push(s);
    return answer(s, init.signal ?? undefined);
  }) as unknown as typeof fetch;
  return { f, sent };
}
const scrapeUp = (f: typeof fetch, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  startCommons([], { clients: CLIENTS, scrape: { fetch: f, lookup: PUBLIC, config }, ...extra });
const hangs = (_s: Sent, signal?: AbortSignal) => new Promise<Response>((_, no) => signal?.addEventListener("abort", () => no(signal.reason)));

test("scrape schemas: country codes upper-cased; countries 2..5 distinct; page_id goes with section_id; credentials and non-http refused", async () => {
  const { SCRAPE_SCHEMAS: S } = await import("../src/tools/scrape/scrape.ts");
  expect(S.geo_scrape.parse({ url: "https://a.com/x#f", country_code: "de" })).toEqual({ url: "https://a.com/x#f", country_code: "DE" });
  expect(S.geo_compare.parse({ url: "https://a.com", countries: ["us", "il"] }).countries).toEqual(["US", "IL"]);
  for (const bad of [["US"], ["US", "US"], ["US", "DE", "IL", "GB", "JP", "FR"], ["USA", "DE"], ["U1", "DE"]]) expect(S.geo_compare.safeParse({ url: "https://a.com", countries: bad }).success, String(bad)).toBe(false);
  expect(S.geo_scrape.safeParse({ url: "https://a.com", page_id: "abcdef1234" }).success).toBe(false);
  expect(S.geo_scrape.safeParse({ url: "https://a.com", page_id: "abcdef1234", section_id: "sec_2" }).success).toBe(true);
  for (const url of ["ftp://a.com", "https://u:p@a.com/", "javascript:alert(1)", "nope", `https://a.com/${"x".repeat(2100)}`]) expect(S.geo_scrape.safeParse({ url }).success, url.slice(0, 30)).toBe(false);
});

test("scrape SSRF: loopback, private, shared, link-local (metadata), multicast and IPv6 equivalents are blocked; a public address and a host resolving to one pass", async () => {
  const { isBlockedIp, assertPublicUrl } = await import("../src/tools/scrape/scrape.ts");
  for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.9.9", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "not-an-ip"]) expect(isBlockedIp(ip), ip).toBe(true);
  for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700::1111"]) expect(isBlockedIp(ip), ip).toBe(false);
  await expect(assertPublicUrl("http://localhost:4000/")).rejects.toThrow(/not a public/);
  await expect(assertPublicUrl("http://[::1]:4000/")).rejects.toThrow(/non-public/);
  await expect(assertPublicUrl("http://host.docker.internal/", async () => ["192.168.65.254"])).rejects.toThrow(/not a public/);
  await expect(assertPublicUrl("http://rebind.test/", async () => ["93.184.216.34", "10.0.0.1"])).rejects.toThrow(/non-public/);
  await expect(assertPublicUrl("http://gone.test/", async () => { throw new Error("ENOTFOUND"); })).rejects.toThrow(/does not resolve/);
  await expect(assertPublicUrl("https://ok.test/", PUBLIC)).resolves.toBeUndefined();
});

test("geo_scrape: private and loopback URLs are 400 naming url and never reach the sidecar; a public URL is forwarded with the fields the sidecar knows", async () => {
  const side = fakeSidecar();
  const a = await scrapeUp(side.f);
  try {
    for (const url of ["http://127.0.0.1:4000/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://10.1.2.3/", "http://localhost/"]) {
      const r = await post(a.base, "geo_scrape", { url });
      expect(r.status, url).toBe(400);
      expect(((await r.json()) as { error: string }).error).toMatch(/^url: /);
    }
    expect(side.sent).toHaveLength(0);
    const ok = await post(a.base, "geo_scrape", { url: "https://shop.test/p?id=1", country_code: "de", query: "price" });
    expect(ok.status).toBe(200);
    expect(side.sent).toEqual([{ url: "http://scrape.test/scrape", body: { url: "https://shop.test/p?id=1", country_code: "DE", query: "price" } }]);
    expect(await ok.json()).toMatchObject({ ok: true, markdown: "hi" });
    const bad = await post(a.base, "geo_scrape", { url: "https://shop.test/", section_id: "sec_1" });
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, "section_id: page_id and section_id go together"]);
  } finally {
    await a.close();
  }
});

test("geo_compare: forwards url and countries to /compare; a host that resolves to a private address is refused", async () => {
  const side = fakeSidecar(() => Response.json({ ok: true, countries: { US: { ok: true }, DE: { ok: true } } }));
  const a = await scrapeUp(side.f, {}, {});
  try {
    expect((await post(a.base, "geo_compare", { url: "https://shop.test/p", countries: ["us", "de"] })).status).toBe(200);
    expect(side.sent).toEqual([{ url: "http://scrape.test/compare", body: { url: "https://shop.test/p", countries: ["US", "DE"] } }]);
    expect((await post(a.base, "geo_compare", { url: "https://shop.test/p", countries: ["US"] })).status).toBe(400);
  } finally {
    await a.close();
  }
  const priv = await startCommons([], { clients: CLIENTS, scrape: { fetch: side.f, lookup: async () => ["192.168.0.9"] } });
  try {
    expect((await post(priv.base, "geo_compare", { url: "https://sneaky.test/", countries: ["US", "DE"] })).status).toBe(400);
    expect(side.sent).toHaveLength(1);
  } finally {
    await priv.close();
  }
});

test("scrape concurrency: max_concurrency 1 runs one call at a time in arrival order; a call that waits past the deadline is 504 and hands its slot on", async () => {
  const gates: (() => void)[] = [];
  const side = fakeSidecar(() => new Promise<Response>((ok) => gates.push(() => ok(Response.json({ ok: true })))));
  const a = await scrapeUp(side.f, { max_concurrency: 1, timeout_ms: 400 });
  try {
    const first = post(a.base, "geo_scrape", { url: "https://a.test/1" });
    await sleep(60);
    const second = post(a.base, "geo_scrape", { url: "https://a.test/2" });
    await sleep(60);
    expect(side.sent.map((s) => s.body.url)).toEqual(["https://a.test/1"]); // the second is queued
    expect((await second).status).toBe(504); // never got the slot before its own deadline
    gates[0]!();
    expect((await first).status).toBe(200);
    const third = post(a.base, "geo_scrape", { url: "https://a.test/3" });
    await sleep(60);
    expect(side.sent.map((s) => s.body.url)).toEqual(["https://a.test/1", "https://a.test/3"]); // the abandoned waiter did not eat the slot
    gates[1]!();
    expect((await third).status).toBe(200);
  } finally {
    await a.close();
  }
});

test("scrape failures: a sidecar that hangs is 504, one that is down is 502, a 500 with JSON is 502 with its message; events: tools.scrape on a reached call, tools.failed on every non-200", async () => {
  const a = await scrapeUp(fakeSidecar(hangs).f, { timeout_ms: 150 });
  try {
    const r = await post(a.base, "geo_scrape", { url: "https://a.test/" });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([504, "the scrape service did not answer within 0 s"]);
    expect(a.events().filter((e) => e.code === "tools.failed")).toHaveLength(1);
  } finally {
    await a.close();
  }
  const down = await scrapeUp((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch);
  try {
    const r = await post(down.base, "geo_scrape", { url: "https://a.test/" });
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: string }).error).toMatch(/not reachable/);
    expect(down.events().filter((e) => e.code === "tools.scrape")).toHaveLength(0);
  } finally {
    await down.close();
  }
  const boom = fakeSidecar(() => Response.json({ error: "TypeError: boom" }, { status: 500 }));
  const b = await scrapeUp(boom.f);
  try {
    const r = await post(b.base, "geo_scrape", { url: "https://a.test/" });
    expect([r.status, await r.json()]).toEqual([502, { error: "TypeError: boom" }]);
  } finally {
    await b.close();
  }
  const blocked = fakeSidecar(() => Response.json({ ok: false, blocked: true, fetch_tier: "2", error: { code: "blocked", message: "HTTP 403", hint: "x" } }));
  const c = await scrapeUp(blocked.f);
  try {
    const r = await post(c.base, "geo_scrape", { url: "https://a.test/" });
    expect(r.status).toBe(200); // the envelope says ok: false; the tool call itself worked
    expect(await r.json()).toMatchObject({ ok: false, blocked: true });
    const [ev] = c.events().filter((e) => e.code === "tools.scrape");
    expect(JSON.parse(ev!.json as string)).toMatchObject({ tool: "geo_scrape", ok: false, tier: "2", via: "openapi" });
  } finally {
    await c.close();
  }
});

test("scrape registration: OpenAPI lists geo_scrape and geo_compare with their escalation descriptions; MCP lists and calls them; off by default; probe line", async () => {
  const side = fakeSidecar((s) => (s.url.endsWith("/health") ? Response.json({ ok: true, browser: true }) : Response.json({ ok: true, fetch_tier: "1" })));
  const a = await scrapeUp(side.f, {}, { mcp: true });
  try {
    const doc = (await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, { post: { operationId: string; description: string; requestBody: { content: { "application/json": { schema: { required: string[] } } } } } }> };
    expect(Object.keys(doc.paths)).toEqual(["/geo_scrape", "/geo_compare"]); // scrape only: reach is off
    expect(doc.paths["/geo_scrape"]!.post.description).toMatch(/^Stage 2 deep page extractor .* AFTER search_web .* page_id \+ section_id\)/);
    expect(doc.paths["/geo_compare"]!.post.description).toMatch(/across 2–5 country codes in parallel/);
    expect(doc.paths["/geo_scrape"]!.post.requestBody.content["application/json"].schema.required).toEqual(["url"]);
    expect(doc.paths["/geo_compare"]!.post.requestBody.content["application/json"].schema.required).toEqual(["url", "countries"]);
    const rpc = async (body: unknown) => (await (await fetch(`${a.base}/tools/mcp`, { method: "POST", headers: { "content-type": "application/json", ...AUTH }, body: JSON.stringify(body) })).json()) as { result: { tools?: { name: string }[]; isError?: boolean; structuredContent?: unknown } };
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools!.map((t) => t.name)).toEqual(["geo_scrape", "geo_compare"]);
    const call = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "geo_scrape", arguments: { url: "https://a.test/", country_code: "il" } } });
    expect(call.result).toMatchObject({ isError: false, structuredContent: { ok: true } });
    expect(side.sent.at(-1)!.body).toMatchObject({ country_code: "IL" });
    const vias = a.events().filter((e) => e.code === "tools.scrape").map((e) => JSON.parse(e.json as string).via);
    expect(vias).toEqual(["mcp"]);
    expect(await createTools({ config: a.config, scrape: { fetch: side.f, lookup: PUBLIC } }).probe()).toBe("tools: scrape ok (browser on)");
  } finally {
    await a.close();
  }
  const off = await startCommons([], { clients: CLIENTS, tools: { enabled: true }, runner: fakeRunner() });
  try {
    const doc = (await (await fetch(`${off.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths)).toEqual(["/reach_read", "/reach_search", "/reach_subtitle"]);
    expect((await post(off.base, "geo_scrape", { url: "https://a.test/" })).status).toBe(404);
  } finally {
    await off.close();
  }
});

// --- the :8890 reach service (parallel-plan 1, Task 3): a local http server stands in for it ---
async function service(handler: (url: string, body: string) => Promise<[number, string]> | [number, string]) {
  const seen: { url: string; body: string }[] = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      seen.push({ url: req.url ?? "", body });
      const [status, text] = await handler(req.url ?? "", body);
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(text);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { base, seen, close: () => srv.closeAllConnections() ?? srv.close() };
}

test("serviceRunner: read and youtube subtitle POST {url} to /read_platform and keep Hebrew; search is unsupported; doctor reads openapi.json", async () => {
  const s = await service((url) => (url === "/openapi.json" ? [200, "{}"] : [200, "שלום עולם — text"]));
  try {
    const run = serviceRunner(s.base);
    const read = JSON.parse((await run(["read", "https://github.com/a/b", "--timeout", "5"], 2000)).stdout);
    expect(read).toMatchObject({ ok: true, items: [{ url: "https://github.com/a/b", text: "שלום עולם — text" }] });
    expect(JSON.parse(s.seen[0]!.body)).toEqual({ url: "https://github.com/a/b" });
    const sub = JSON.parse((await run(["youtube", "subtitle", "https://youtu.be/x", "--lang", "he"], 2000)).stdout);
    expect(sub).toMatchObject({ ok: true, action: "subtitle", items: [{ text: "שלום עולם — text" }] });
    expect(JSON.parse(s.seen[1]!.body)).toEqual({ url: "https://youtu.be/x" });
    expect(JSON.parse((await run(["github", "search", "q"], 2000)).stdout)).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(JSON.parse((await run(["doctor"], 2000)).stdout)).toEqual({ result: { version: "service" } });
  } finally {
    s.close();
  }
});

test("serviceRunner: a host the service does not read is ok:false, a 500 or a closed server rejects short, a slow one is timedOut", async () => {
  const s = await service((_, body) => (body.includes("reddit") ? [200, "Not a supported link (youtube.com, youtu.be, github.com, v2ex.com). Use fetch_url for other pages."] : body.includes("slow") ? new Promise(() => {}) : [500, "boom"]));
  const run = serviceRunner(s.base);
  expect(JSON.parse((await run(["read", "https://reddit.com/r/x"], 2000)).stdout)).toMatchObject({ ok: false, error: { code: "unsupported" } });
  await expect(run(["read", "https://github.com/a/b"], 2000)).rejects.toThrow(/answered 500/);
  expect((await run(["read", "https://github.com/slow"], 150)).timedOut).toBe(true);
  s.close();
  await expect(serviceRunner("http://127.0.0.1:1")(["read", "https://github.com/a/b"], 2000)).rejects.toThrow(/^reach service: /);
});

test("with tools.reach.url set, reach_search is not mounted (not in openapi, a direct call is 404); without it all three are", async () => {
  const names = async (a: Awaited<ReturnType<typeof up>>) => Object.keys(((await (await fetch(`${a.base}/tools/openapi.json`, { headers: AUTH })).json()) as { paths: object }).paths);
  const withUrl = await up(fakeRunner(), { url: "http://127.0.0.1:1" });
  try {
    expect(await names(withUrl)).toEqual(["/reach_read", "/reach_subtitle"]);
    expect((await post(withUrl.base, "reach_search", { channel: "github", query: "x" })).status).toBe(404);
    expect((await post(withUrl.base, "reach_read", { url: "https://github.com/x" })).status).toBe(200);
  } finally {
    await withUrl.close();
  }
  const without = await up(fakeRunner());
  try {
    expect(await names(without)).toEqual(["/reach_read", "/reach_search", "/reach_subtitle"]);
  } finally {
    await without.close();
  }
});
