import { test, expect, beforeEach, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { openDb } from "../src/store/db.ts";
import { agentChat, agentsList, agentStop, reattach, runForToken, type AgentDeps } from "../src/app/agent-chat.ts";
import { AgentRunStore } from "../src/app/agent-runs.ts";
import type { Config } from "../src/core/config.ts";

// --- a mock adapter: scripted per test -------------------------------------
type Ev = { seq: number; type: string; [k: string]: unknown };
let script: { status?: number; body?: unknown; events: Ev[]; open: string[] } = { events: [], open: [] };
const calls: { method: string; url: string; body: unknown }[] = [];
const adapter: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    calls.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : null });
    const url = new URL(req.url!, "http://x");
    if (req.method === "POST" && url.pathname === "/runs") return void res.writeHead(script.status ?? 201, { "content-type": "application/json" }).end(JSON.stringify(script.body ?? { run_id: "x", branch: "agent/claude-code/c" }));
    if (url.pathname.endsWith("/events")) {
      const from = Number(url.searchParams.get("from"));
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of script.events.filter((e) => e.seq >= from)) res.write(`event: agent\ndata: ${JSON.stringify(e)}\n\n`);
      return void res.end();
    }
    if (url.pathname === "/runs") return void res.writeHead(200).end(JSON.stringify({ runs: script.open.map((id) => ({ run_id: id })) }));
    if (url.pathname.endsWith("/stop")) return void res.writeHead(200).end(JSON.stringify({ stopped: true }));
    if (url.pathname === "/projects") return void res.writeHead(200).end(JSON.stringify({ projects: [{ name: "commons" }] }));
    if (url.pathname === "/models") return void res.writeHead(200).end(JSON.stringify({ models: ["sonnet"] }));
    res.writeHead(404).end("{}");
  });
});
await new Promise<void>((ok) => adapter.listen(0, "127.0.0.1", ok));
afterAll(() => adapter.close());
const port = (adapter.address() as { port: number }).port;

const TOKEN = "agent-token-0123456789";
function deps(agents = true): AgentDeps {
  const db = openDb(":memory:");
  const config = { port: 4000, agents: agents ? { "claude-code": { url: `http://127.0.0.1:${port}`, token: TOKEN } } : {} } as unknown as Config;
  return { config, db, mask: (t) => t, maskCount: (t) => ({ text: t, count: 0 }) };
}
const body = (o = {}) => ({ chat_id: "chat-0001", model: "sonnet", parent_id: null, parts: [{ type: "text", text: "add a line" }], agent: { name: "claude-code", project: "commons" }, ...o });

/** Runs agentChat behind a real HTTP response and returns the SSE frames the page would get. */
async function viaPage(d: AgentDeps, b = body()): Promise<{ status: number; frames: Ev[]; error?: string }> {
  const page = createServer(async (_, res) => {
    try { await agentChat(d, b, res); } catch (e) { res.writeHead((e as { status?: number }).status ?? 500).end((e as Error).message); }
  });
  await new Promise<void>((ok) => page.listen(0, "127.0.0.1", ok));
  try {
    const r = await fetch(`http://127.0.0.1:${(page.address() as { port: number }).port}/`);
    const text = await r.text();
    if (r.status !== 200) return { status: r.status, frames: [], error: text };
    return { status: 200, frames: text.split("\n\n").filter((f) => f.startsWith("event: commons.agent")).map((f) => JSON.parse(f.split("\ndata: ")[1]!)) };
  } finally { page.close(); }
}

const RUN = [
  { seq: 1, type: "started", branch: "agent/claude-code/chat-0001", model: "sonnet" },
  { seq: 2, type: "step", text: "I will edit README" },
  { seq: 3, type: "changed", files: [{ path: "README.md", added: 1, removed: 0 }] },
  { seq: 4, type: "done", outcome: "success", summary: "Added one line.", duration_ms: 10, turns: 2, model: "claude-sonnet" },
];
beforeEach(() => { script = { events: RUN, open: [] }; calls.length = 0; });

test("an agent chat starts a run, streams commons.agent frames and stores them; the summary becomes the reply", async () => {
  const d = deps();
  const r = await viaPage(d);
  expect(r.frames.map((e) => e.type)).toEqual(["started", "step", "changed", "done"]);
  const start = calls.find((c) => c.method === "POST" && c.url === "/runs")!.body as Record<string, string>;
  expect(start).toMatchObject({ chat_id: "chat-0001", project: "commons", prompt: "add a line", model: "sonnet", commons_mcp_url: "http://127.0.0.1:4000/tools/mcp" });
  expect(start.run_token).toMatch(/^[0-9a-f]{64}$/);
  expect(runForToken(start.run_token)).toBeNull(); // the run is over: its token is gone
  const runs = new AgentRunStore(d.db, (t) => t);
  expect(runs.events("chat-0001").map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  const row = d.db.prepare("select status, branch, files_changed from agent_runs").get();
  expect(row).toEqual({ status: "done", branch: "agent/claude-code/chat-0001", files_changed: 1 });
  const msgs = d.db.prepare("select role, parts_json from chat_messages order by created_at, role desc").all() as { role: string; parts_json: string }[];
  expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(JSON.parse(msgs[1]!.parts_json)[0].text).toBe("Added one line.");
});

test("busy adapter: a 409 names the other chat", async () => {
  script = { status: 409, body: { error: "busy", chat_id: "chat-other" }, events: [], open: [] };
  const r = await viaPage(deps());
  expect(r.status).toBe(409);
  expect(r.error).toMatch(/chat-other/);
});

test("no agents config: the agent body is refused and /agents is empty", async () => {
  const d = deps(false);
  expect((await viaPage(d)).status).toBe(400);
  expect(await agentsList(d)).toEqual([]);
  expect(await agentsList(deps())).toEqual([{ name: "claude-code", projects: ["commons"], models: ["sonnet"] }]);
});

test("stop calls the adapter's stop for the chat's open run", async () => {
  const d = deps();
  d.db.prepare("insert into chats(id, conversation_id, title, created_at, updated_at) values ('chat-0001', 'cv', null, 'n', 'n')").run();
  new AgentRunStore(d.db, (t) => t).begin({ id: "ar_open", chatId: "chat-0001", agent: "claude-code", project: "commons", model: "sonnet" });
  expect(await agentStop(d, "chat-0001")).toEqual({ stopped: true });
  expect(calls.some((c) => c.url === "/runs/ar_open/stop")).toBe(true);
  expect(await agentStop(d, "chat-none")).toEqual({ stopped: false });
});

test("reattach: stored 1–3, the adapter has 1–5: 4 and 5 are stored once; a run the adapter lost is closed lost", async () => {
  const d = deps();
  d.db.prepare("insert into chats(id, conversation_id, title, created_at, updated_at) values ('chat-0001', 'cv', null, 'n', 'n')").run();
  const runs = new AgentRunStore(d.db, (t) => t);
  runs.begin({ id: "ar_live", chatId: "chat-0001", agent: "claude-code", project: "commons", model: "sonnet" });
  runs.begin({ id: "ar_gone", chatId: "chat-0001", agent: "claude-code", project: "commons", model: "sonnet" });
  const five = [...RUN.slice(0, 3), { seq: 4, type: "step", text: "more" }, { seq: 5, type: "done", outcome: "success", summary: "ok" }];
  for (const e of five.slice(0, 3)) runs.event("ar_live", e);
  script = { events: five, open: ["ar_live"] };
  await reattach(d);
  await new Promise((ok) => setTimeout(ok, 200));
  const seqs = (d.db.prepare("select seq from agent_events where run_id = 'ar_live' order by seq").all() as { seq: number }[]).map((r) => r.seq);
  expect(seqs).toEqual([1, 2, 3, 4, 5]);
  expect(calls.find((c) => c.url.startsWith("/runs/ar_live/events"))!.url).toContain("from=4");
  const status = Object.fromEntries((d.db.prepare("select id, status from agent_runs").all() as { id: string; status: string }[]).map((r) => [r.id, r.status]));
  expect(status).toEqual({ ar_live: "done", ar_gone: "lost" });
});
