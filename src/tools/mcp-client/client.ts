import type { McpUpstreamServer } from "../../core/config.ts";

/**
 * A minimal MCP client over Streamable HTTP, one per outside server: initialize, tools/list, tools/call. JSON or one-shot SSE replies, no stdio,
 * no server-initiated streams, no OAuth. The token is read from the environment at call time and appears in no error text.
 */
export type UpstreamTool = { name: string; description: string; inputSchema: Record<string, unknown> };
/** `kept` / `total`: chars of the result text after and before the cut to `max_chars`. */
export type UpstreamResult = { ok: boolean; text: string; kept: number; total: number };
export type Upstream = { connect(): Promise<UpstreamTool[]>; call(tool: string, args: Record<string, unknown>): Promise<UpstreamResult> };

const PROTOCOL = "2025-06-18";
const MAX_PAGES = 5;
type Rpc = { id?: unknown; result?: Record<string, any>; error?: { code?: number; message?: string } };

/** The JSON-RPC response with `id` out of an SSE body, reading only until it arrives (the stream may stay open). */
async function sseResponse(res: Response, id: number): Promise<Rpc | undefined> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buf += dec.decode(value, { stream: true });
      let cut: number;
      while ((cut = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, cut);
        buf = buf.slice(cut).replace(/^\r?\n\r?\n/, "");
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        try {
          const msg = JSON.parse(data) as Rpc;
          if (msg.id === id) return msg;
        } catch {} // a non-JSON event (comment, ping) is skipped
      }
      if (done) return undefined;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createUpstream(name: string, cfg: McpUpstreamServer, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch): Upstream {
  let session: string | undefined;
  let version = PROTOCOL;
  let next = 1;
  let running = 0;
  const waiting: (() => void)[] = [];

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": version };
    if (session) h["mcp-session-id"] = session;
    if (cfg.token_env) {
      const token = env[cfg.token_env];
      if (!token) throw new Error(`${name}: environment variable ${cfg.token_env} is not set`);
      h.authorization = `Bearer ${token}`;
    }
    return h;
  };

  async function rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, any>> {
    const id = next++;
    const res = await fetchFn(cfg.url, { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }), signal: AbortSignal.timeout(cfg.timeout_ms) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${name}: ${method} answered HTTP ${res.status}`);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) session = sid;
    const msg = (res.headers.get("content-type") ?? "").includes("text/event-stream") ? await sseResponse(res, id) : ((await res.json()) as Rpc);
    if (!msg) throw new Error(`${name}: ${method} got no response in the stream`);
    if (msg.error) throw new Error(`${name}: ${method} failed: ${String(msg.error.message ?? msg.error.code).slice(0, 200)}`);
    return msg.result ?? {};
  }

  async function connect(): Promise<UpstreamTool[]> {
    session = undefined;
    version = PROTOCOL;
    const init = await rpc("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "commons", version: "1" } });
    if (typeof init.protocolVersion === "string") version = init.protocolVersion;
    const note = await fetchFn(cfg.url, { method: "POST", headers: headers(), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal: AbortSignal.timeout(cfg.timeout_ms) });
    await note.body?.cancel().catch(() => {});
    const tools: UpstreamTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const out = await rpc("tools/list", cursor ? { cursor } : {});
      for (const t of (out.tools ?? []) as { name?: unknown; description?: unknown; inputSchema?: unknown }[])
        if (typeof t.name === "string") tools.push({ name: t.name, description: typeof t.description === "string" ? t.description : "", inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown> });
      cursor = typeof out.nextCursor === "string" ? out.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  const slot = async () => {
    if (running >= cfg.max_concurrency) await new Promise<void>((r) => waiting.push(r));
    else running++;
  };
  const release = () => {
    const w = waiting.shift();
    if (w) w(); // the slot passes to the next waiter
    else running--;
  };

  return {
    connect,
    async call(tool, args) {
      await slot();
      try {
        const out = await rpc("tools/call", { name: tool, arguments: args });
        const parts = ((out.content ?? []) as { type?: string; text?: unknown }[]).map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : `[${String(c.type)} omitted]`));
        const full = parts.join("\n");
        const text = full.slice(0, cfg.max_chars);
        return { ok: out.isError !== true, text, kept: text.length, total: full.length };
      } finally {
        release();
      }
    },
  };
}
