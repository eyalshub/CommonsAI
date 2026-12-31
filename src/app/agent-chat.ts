import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ServerResponse } from "node:http";
import type { Config } from "../core/config.ts";
import { z } from "zod";
import { ApiError, parse } from "../core/http.ts";
import { conversationIdOf } from "../gateway/identity.ts";
import { AgentRunStore, type AgentEvent } from "./agent-runs.ts";
import { ChatStore } from "./chats.ts";
import { ASK_TIMEOUT_MS, asks } from "./ask.ts";

/** What the coding-agent bridge needs from the dashboard (spec §7). `fetch` is the tests' stand-in. */
export type AgentDeps = { config: Config; db: DatabaseSync; mask: (t: string) => string; maskCount: (t: string) => { text: string; count: number }; fetch?: typeof fetch };
const AgentBody = z.object({
  chat_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  model: z.string().min(1).max(80),
  parent_id: z.string().min(1).max(64).nullable(),
  parts: z.array(z.object({ type: z.literal("text"), text: z.string().min(1).max(200_000) }).strict()).min(1).max(20),
  agent: z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), project: z.string().min(1).max(200) }).strict(),
}).strict();

/** An open run as `agent_approve` sees it: its chat, the page's stream (a no-op until one is attached) and an abort that denies a waiting question. */
export type LiveRun = { runId: string; chatId: string; frame: (event: string, data: unknown) => void; end: () => void; ended: AbortSignal };

/** Run tokens of open runs, in memory: Claude Code presents one to `agent_approve`. A serve restart forgets them, so a re-attached run's approvals are denied (fail closed). */
const tokens = new Map<string, LiveRun>();
export const runForToken = (token: string) => tokens.get(token) ?? null;

export function registerRun(token: string, runId: string, chatId: string): LiveRun {
  const stop = new AbortController();
  const run: LiveRun = { runId, chatId, frame: () => {}, ended: stop.signal, end: () => { tokens.delete(token); stop.abort(); } };
  tokens.set(token, run);
  return run;
}

const queue = new Map<string, Promise<void>>(); // the chat's approval questions, in order

const APPROVE_TOOL = {
  name: "agent_approve",
  description: "Asks the user in the Commons App whether the coding agent may run this tool call. Answers in Claude Code's permission-prompt shape.",
  inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } }, required: ["tool_name", "input"] },
};

/** The MCP endpoint Claude Code's --permission-prompt-tool calls (JSON-RPC over POST, no stream). The Bearer is the run token; a question goes to the run's chat and waits at most ASK_TIMEOUT_MS; no answer, another answer than "allow", or the run ending, denies. `gone` aborts when Claude Code stops waiting for this call: its question closes, so it never holds the chat's queue. */
export async function agentMcp(authorization: string | undefined, msg: unknown, gone?: AbortSignal): Promise<{ status: number; body?: unknown }> {
  const run = runForToken(/^Bearer (\S+)$/.exec(authorization ?? "")?.[1] ?? "");
  if (!run) return { status: 401, body: { error: "no open run has this token" } };
  const m = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "not a JSON-RPC 2.0 request" } } };
  if (!("id" in m)) return { status: 202 };
  const ok = (result: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: m.id, result } });
  const params = m.params ?? {};
  switch (m.method) {
    case "initialize":
      return ok({ protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "commons-agent", version: "1" } });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: [APPROVE_TOOL] });
    case "tools/call": {
      const args = (params.arguments ?? {}) as { tool_name?: unknown; input?: unknown };
      if (params.name !== "agent_approve" || typeof args.tool_name !== "string") return ok({ content: [{ type: "text", text: "unknown tool or arguments" }], isError: true });
      const input = args.input && typeof args.input === "object" ? args.input : {};
      let decision: { behavior: "allow"; updatedInput: unknown } | { behavior: "deny"; message: string };
      const before = queue.get(run.chatId) ?? Promise.resolve();
      let release = () => {};
      const mine = new Promise<void>((ok) => (release = ok));
      queue.set(run.chatId, before.then(() => mine));
      await before; // one question at a time per chat: a parallel tool call waits its turn
      try {
        if (gone?.aborted) throw new Error("Claude Code stopped waiting"); // given up while queued: never shown
        const stop = gone ? AbortSignal.any([run.ended, gone]) : run.ended;
        const { id, answer } = asks.open(run.chatId, `${args.tool_name}: ${JSON.stringify(input)}`, ["allow", "deny"], stop, ASK_TIMEOUT_MS);
        run.frame("commons.agent.ask", { ask_id: id, tool: args.tool_name, input });
        const text = (await answer).trim().toLowerCase();
        decision = text === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The user denied this in the Commons App." };
      } catch (e) {
        decision = { behavior: "deny", message: `Not approved: ${(e as Error).message}.` };
      } finally {
        release();
      }
      return ok({ content: [{ type: "text", text: JSON.stringify(decision) }] });
    }
    default:
      return { status: 200, body: { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } } };
  }
}

const following = new Set<string>(); // runs this process already follows: a reattach never doubles a stream

function adapterOf(config: Config, name: string) {
  const a = config.agents?.[name];
  if (!a) throw new ApiError(400, `agent: no agents.${name} in commons.yaml`);
  return { base: a.url.replace(/\/$/, ""), headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json" } };
}

/** The adapter's SSE stream of one run from `from`, each event once, until `done` or the stream ends. */
async function* adapterEvents(deps: AgentDeps, agent: string, runId: string, from: number): AsyncGenerator<AgentEvent> {
  const { base, headers } = adapterOf(deps.config, agent);
  const r = await (deps.fetch ?? fetch)(`${base}/runs/${encodeURIComponent(runId)}/events?from=${from}`, { headers });
  if (!r.ok || !r.body) throw new Error(`adapter events: HTTP ${r.status}`);
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = frame.split("\n").find((l) => l.startsWith("data: "));
      if (frame.startsWith("event: agent") && data) yield JSON.parse(data.slice(6)) as AgentEvent;
    }
  }
}

/** Follows a run: stores each new event, hands it to `sink`, and on `done` closes the run and writes the summary as the chat's reply. */
async function follow(deps: AgentDeps, agent: string, runId: string, chatId: string, parentId: string | null, sink: (e: AgentEvent) => void): Promise<void> {
  if (following.has(runId)) return;
  following.add(runId);
  const runs = new AgentRunStore(deps.db, deps.mask);
  let done: AgentEvent | null = null;
  try {
    for await (const e of adapterEvents(deps, agent, runId, runs.lastSeq(runId) + 1)) {
      if (!runs.event(runId, e)) continue;
      sink(e);
      if (e.type === "done") done = e;
    }
  } catch (err) {
    done ??= { seq: runs.lastSeq(runId) + 1, type: "done", outcome: "lost", summary: `the adapter stream ended: ${(err as Error).message}` };
    runs.event(runId, done);
    sink(done);
  } finally {
    following.delete(runId);
    for (const v of [...tokens.values()]) if (v.runId === runId) v.end();
  }
  done ??= { seq: runs.lastSeq(runId) + 1, type: "done", outcome: "lost", summary: "the adapter stream ended without a result" };
  runs.finish(runId, done);
  const text = typeof done.summary === "string" && done.summary ? done.summary : `Run ${String(done.outcome)}.`;
  const status = done.outcome === "success" ? "done" : done.outcome === "stopped" ? "stopped" : "error";
  new ChatStore(deps.db, deps.maskCount).add({ chat_id: chatId, parent_id: parentId, role: "assistant", parts: [{ type: "text", text }], request_id: null, model: String(done.model ?? ""), status }, new Date().toISOString());
}

/** POST /chat with `agent`: start a run on the adapter and stream its events as `commons.agent` frames. The run goes on if the page leaves. */
export async function agentChat(deps: AgentDeps, body: unknown, res: ServerResponse): Promise<void> {
  const b = parse(AgentBody, body);
  const { base, headers } = adapterOf(deps.config, b.agent.name);
  const prompt = b.parts.map((p) => p.text).join("\n").trim();
  if (!prompt) throw new ApiError(400, "parts: a coding task needs text");
  const chats = new ChatStore(deps.db, deps.maskCount);
  if (chats.state(b.chat_id) === "deleted") throw new ApiError(404, `chat ${b.chat_id} not found`);
  const runId = `ar_${randomUUID()}`;
  const runToken = randomBytes(32).toString("hex");
  const r = await (deps.fetch ?? fetch)(`${base}/runs`, {
    method: "POST", headers,
    body: JSON.stringify({ run_id: runId, chat_id: b.chat_id, project: b.agent.project, prompt, model: b.model, run_token: runToken, commons_mcp_url: `http://127.0.0.1:${deps.config.port}/_commons/api/v1/agent-mcp` }),
  }).catch((e: Error) => { throw new ApiError(502, `agent ${b.agent.name} is not reachable: ${e.message}`); });
  if (r.status === 409) throw new ApiError(409, `agent busy: this project is in use by chat ${((await r.json()) as { chat_id?: string }).chat_id ?? "?"}`);
  if (r.status === 400) throw new ApiError(400, `agent: ${((await r.json()) as { error?: string }).error ?? "refused"}`);
  if (r.status !== 201) throw new ApiError(502, `agent ${b.agent.name}: HTTP ${r.status}`);
  const run = registerRun(runToken, runId, b.chat_id);
  const now = new Date().toISOString();
  chats.ensure(b.chat_id, conversationIdOf(b.chat_id), b.model, now);
  const user = chats.add({ chat_id: b.chat_id, parent_id: b.parent_id, role: "user", parts: b.parts, request_id: null, model: null, status: "done" }, now);
  new AgentRunStore(deps.db, deps.mask).begin({ id: runId, chatId: b.chat_id, agent: b.agent.name, project: b.agent.project, model: b.model });
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
  const live = () => !res.destroyed && !res.writableEnded;
  run.frame = (event, data) => void (live() && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  await follow(deps, b.agent.name, runId, b.chat_id, user.id, (e) => run.frame("commons.agent", e));
  if (live()) res.end();
}

/** POST /chat/agent/stop: stops the chat's open run. */
export async function agentStop(deps: AgentDeps, chatId: string): Promise<{ stopped: boolean }> {
  const row = deps.db.prepare("select id, agent from agent_runs where chat_id = ? and status = 'running' order by started_at desc limit 1").get(chatId) as { id: string; agent: string } | undefined;
  if (!row) return { stopped: false };
  const { base, headers } = adapterOf(deps.config, row.agent);
  const r = await (deps.fetch ?? fetch)(`${base}/runs/${encodeURIComponent(row.id)}/stop`, { method: "POST", headers });
  return (await r.json()) as { stopped: boolean };
}

/** After a serve start: follow each run still open in the database from its last stored seq; the adapter's 404 (it no longer has the run) closes it as `lost`. */
export async function reattach(deps: AgentDeps): Promise<void> {
  const rows = deps.db.prepare("select id, chat_id, agent from agent_runs where status = 'running'").all() as { id: string; chat_id: string; agent: string }[];
  const tails = rows.map((row) => {
    const parent = (deps.db.prepare("select id from chat_messages where chat_id = ? and role = 'user' order by created_at desc limit 1").get(row.chat_id) as { id: string } | undefined)?.id ?? null;
    return follow(deps, row.agent, row.id, row.chat_id, parent, () => {});
  });
  void Promise.allSettled(tails);
}

/** GET /agents: each configured adapter's projects and models; an unreachable one says so. */
export async function agentsList(deps: AgentDeps): Promise<({ name: string; projects: string[]; models: string[] } | { name: string; error: string })[]> {
  return Promise.all(Object.keys(deps.config.agents ?? {}).map(async (name) => {
    try {
      const { base, headers } = adapterOf(deps.config, name);
      const get = async (p: string) => (await (deps.fetch ?? fetch)(base + p, { headers, signal: AbortSignal.timeout(5000) })).json();
      const [{ projects }, { models }] = (await Promise.all([get("/projects"), get("/models")])) as [{ projects: { name: string }[] }, { models: string[] }];
      return { name, projects: projects.map((p) => p.name), models };
    } catch (e) {
      return { name, error: (e as Error).message };
    }
  }));
}

/** Soft delete of a chat: its worktree goes (the branch stays). Best effort: an adapter that is down keeps it until `cleanup`. */
export async function agentForget(deps: AgentDeps, chatId: string): Promise<void> {
  const agents = deps.db.prepare("select distinct agent from agent_runs where chat_id = ?").all(chatId) as { agent: string }[];
  for (const { agent } of agents) {
    try {
      const { base, headers } = adapterOf(deps.config, agent);
      await (deps.fetch ?? fetch)(`${base}/worktrees/${encodeURIComponent(chatId)}`, { method: "DELETE", headers });
    } catch { /* best effort */ }
  }
}
