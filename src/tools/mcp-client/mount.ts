import type { McpUpstreamConfig } from "../../core/config.ts";
import { createUpstream, type Upstream, type UpstreamResult, type UpstreamTool } from "./client.ts";

/**
 * The outside MCP servers of `tools.mcp_upstream`, mounted: each server's `allow`ed tools that it really lists, named `<server>__<tool>`, visible
 * only to the profiles in its `clients` (default none). A down server is retried on demand (a list request, at most every RETRY_MS), never polled.
 */
export const SEP = "__";
const RETRY_MS = 30_000;
export type MountedTool = { name: string; server: string; tool: string; description: string; inputSchema: Record<string, unknown> };
export type ServerState = { name: string; host: string; status: "ok" | "down" | "unprobed"; error?: string; tools: MountedTool[]; defChars: number; clients: string[] };
export type Mounts = {
  /** One line per server: `tools: mcp-upstream <server> <n> tools` or `... NOT found (<reason>)`; never throws. */
  probe(): Promise<string[]>;
  /** The tools `client` may see (retries a down server first, throttled). */
  visible(client: string): Promise<MountedTool[]>;
  /** Sync lookup of a mounted tool the profile may see. */
  find(name: string, client: string): MountedTool | undefined;
  call(tool: MountedTool, args: Record<string, unknown>): Promise<UpstreamResult>;
  state(): ServerState[];
};

/** What one tool costs every request that carries it: the JSON of its definition, in chars (an estimate). */
const defSize = (t: MountedTool) => JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }).length;
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

export function createMounts(cfg: McpUpstreamConfig, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch): Mounts {
  const servers = Object.entries(cfg.servers).map(([name, s]) => ({ name, s, up: createUpstream(name, s, env, fetchFn) as Upstream, status: "unprobed" as ServerState["status"], error: undefined as string | undefined, tools: [] as MountedTool[], tried: 0 }));
  const byName = new Map(servers.map((x) => [x.name, x]));

  async function connect(x: (typeof servers)[number]) {
    x.tried = Date.now();
    try {
      const listed = await x.up.connect();
      x.tools = listed.filter((t: UpstreamTool) => x.s.allow.includes(t.name)).map((t) => ({ name: `${x.name}${SEP}${t.name}`, server: x.name, tool: t.name, description: t.description, inputSchema: t.inputSchema }));
      x.status = "ok";
      x.error = undefined;
    } catch (e) {
      x.status = "down";
      x.error = (e as Error).message.slice(0, 300);
      x.tools = [];
    }
  }

  return {
    async probe() {
      if (!cfg.enabled) return [];
      await Promise.all(servers.map(connect));
      return servers.map((x) => (x.status === "ok" ? `tools: mcp-upstream ${x.name} ${x.tools.length} tools` : `tools: mcp-upstream ${x.name} NOT found (${x.error})`));
    },
    async visible(client) {
      if (!cfg.enabled) return [];
      await Promise.all(servers.filter((x) => x.status !== "ok" && Date.now() - x.tried > RETRY_MS).map(connect));
      return servers.filter((x) => x.s.clients.includes(client)).flatMap((x) => x.tools);
    },
    find(name, client) {
      if (!cfg.enabled) return undefined;
      const i = name.indexOf(SEP);
      const x = i > 0 ? byName.get(name.slice(0, i)) : undefined;
      return x?.s.clients.includes(client) ? x.tools.find((t) => t.name === name) : undefined;
    },
    call: (tool, args) => byName.get(tool.server)!.up.call(tool.tool, args),
    state: () => servers.map((x) => ({ name: x.name, host: hostOf(x.s.url), status: x.status, ...(x.error ? { error: x.error } : {}), tools: x.tools, defChars: x.tools.reduce((n, t) => n + defSize(t), 0), clients: x.s.clients })),
  };
}

/** The OpenAPI paths of upstream tools (the same shape `op` builds), keyed `/<server>__<tool>`. Its schema is the server's own. */
export function upstreamPaths(tools: MountedTool[]): Record<string, unknown> {
  return Object.fromEntries(
    tools.map((t) => [
      `/${t.name}`,
      { post: { operationId: t.name, summary: t.name, description: t.description, requestBody: { required: true, content: { "application/json": { schema: t.inputSchema } } }, responses: { "200": { description: "The upstream server's result text, cut to max_chars", content: { "application/json": { schema: { type: "object" } } } } } } },
    ]),
  );
}
