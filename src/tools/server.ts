import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../config.ts";
import { ApiError, parse } from "../dashboard/api.ts";
import { readJson } from "../dashboard/http.ts";
import type { EventInput } from "../events.ts";
import { matchProfile } from "../profiles.ts";
import type { Cookbook } from "./cookbook/cookbook.ts";
import { handleMcp, MCP_PATH } from "./mcp.ts";
import { createMounts, upstreamPaths, type MountedTool, type Mounts } from "./mcp-client/mount.ts";
import { COOKBOOK_DESCRIPTION, COOKBOOK_SCHEMAS, COOKBOOK_TOOLS, cookbookCall, cookbookPaths, cookbookProbe, type CookbookTool } from "./cookbook/schema.ts";
import { createScrape, SCRAPE_DESCRIPTION, SCRAPE_SCHEMAS, SCRAPE_TOOLS, scrapePaths, type Lookup, type ScrapeTool } from "./scrape/scrape.ts";
import { createReach, execFileRunner, serviceRunner, REACH_DESCRIPTION, REACH_SCHEMAS, reachPaths, type ReachTool, type Runner } from "./reach/reach.ts";

/**
 * The tool server (M7.5): HTTP tools under /tools, described by an OpenAPI document the chat UIs register by URL. A client profile token
 * is always required. Each tool family lives in its own folder (reach/, cookbook/); this file routes, authenticates and records events.
 */
export const TOOLS_PREFIX = "/tools";
/** `cookbook`: the opened corpus, or the Error from opening it (enabled but missing: 503 per call, NOT found on the probe). */
/** `scrape`: the test seams of the scrape family (a fake fetch to the sidecar, a fake DNS lookup). */
export type ToolsDeps = { config: Config; event?: (e: EventInput) => void; run?: Runner; cookbook?: Cookbook | Error; scrape?: { fetch?: typeof fetch; lookup?: Lookup }; upstream?: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } };
export type Tool = ReachTool | CookbookTool | ScrapeTool;
export type CallResult = { status: number; body: unknown };
export type Mounted = { reach: boolean; cookbook: boolean; scrape: boolean; reachSearch?: boolean }; // reachSearch false: reach is served by the :8890 service, which cannot search
export type Tools = {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  probe(): Promise<string>;
  /** Runs one already-validated call and records its events; `via` says which route it came in by. */
  callTool(tool: Tool | MountedTool, input: Record<string, unknown>, client: string, via: "mcp" | "openapi" | "chat"): Promise<CallResult>;
  mounted: Mounted;
  /** The outside MCP servers (tools.mcp_upstream): their tools are per profile, so they are not in `mounted`. */
  upstream: Mounts;
};

const BODY_LIMIT = 64 * 1024;
const HEADERS = { "content-type": "application/json", "cache-control": "no-store" };
export const SCHEMAS = { ...REACH_SCHEMAS, ...COOKBOOK_SCHEMAS, ...SCRAPE_SCHEMAS };
const isCookbookTool = (t: string): t is CookbookTool => (COOKBOOK_TOOLS as readonly string[]).includes(t);
/** True when `tool` is a known tool of a mounted family. */
const isScrapeTool = (t: string): t is ScrapeTool => (SCRAPE_TOOLS as readonly string[]).includes(t);
export const isMounted = (tool: string, mounted: Mounted): tool is Tool => Object.hasOwn(SCHEMAS, tool) && (isCookbookTool(tool) ? mounted.cookbook : isScrapeTool(tool) ? mounted.scrape : mounted.reach && (tool !== "reach_search" || mounted.reachSearch !== false));

/** The OpenAPI 3.1 document the UIs load; the operationId is the tool name they record (§5, §6). Lists only the mounted tools. */
export function openapiDocument(serverUrl: string, mounted: Mounted = { reach: true, cookbook: false, scrape: false }, upstream: MountedTool[] = []): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Commons tools", version: "1", description: [mounted.reach && REACH_DESCRIPTION, mounted.cookbook && COOKBOOK_DESCRIPTION, mounted.scrape && SCRAPE_DESCRIPTION].filter(Boolean).join(" ") },
    servers: [{ url: serverUrl }],
    paths: { ...(mounted.reach ? reachPaths(mounted.reachSearch !== false) : {}), ...(mounted.cookbook ? cookbookPaths() : {}), ...(mounted.scrape ? scrapePaths() : {}), ...upstreamPaths(upstream) },
  };
}

export function createTools(deps: ToolsDeps): Tools {
  const { reach } = deps.config.tools;
  const reacher = createReach(reach, deps.run ?? (reach.url ? serviceRunner(reach.url) : execFileRunner(reach.command)));
  const event = deps.event ?? (() => {});
  const scrapeCfg = deps.config.tools.scrape;
  const scraper = scrapeCfg?.enabled ? createScrape(scrapeCfg, deps.scrape) : undefined;
  const upstream = createMounts(deps.config.tools.mcp_upstream ?? { enabled: false, servers: {} }, deps.upstream?.env, deps.upstream?.fetch);
  const upstreamOn = deps.config.tools.mcp_upstream?.enabled === true;
  const mounted: Mounted = { reach: reach.enabled, cookbook: deps.cookbook !== undefined, scrape: scraper !== undefined, reachSearch: reach.url === undefined };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, HEADERS);
    res.end(JSON.stringify(body));
    return true;
  };

  async function callTool(tool: Tool | MountedTool, input: Record<string, unknown>, client: string, via: "mcp" | "openapi" | "chat"): Promise<CallResult> {
    const start = performance.now();
    if (typeof tool === "object") {
      // an outside MCP server's tool: the result text is untrusted and already cut to the server's max_chars
      let out: CallResult;
      let kept = 0;
      let total = 0;
      try {
        const r = await upstream.call(tool, input);
        ({ kept, total } = r);
        out = { status: 200, body: { ok: r.ok, text: r.text, chars_kept: r.kept, chars_total: r.total } };
      } catch (e) {
        out = { status: 502, body: { ok: false, error: (e as Error).message } };
      }
      event({ kind: "tool", code: "tools.mcp-upstream", json: { server: tool.server, tool: tool.name, ms: Math.round(performance.now() - start), ok: out.status === 200 && (out.body as { ok: boolean }).ok, chars_kept: kept, chars_total: total, client, via, ...(out.status !== 200 ? { error: (out.body as { error: string }).error.slice(0, 300) } : {}) } });
      if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool.name}: ${(out.body as { error: string }).error}` });
      return out;
    }
    if (isCookbookTool(tool)) {
      const out = cookbookCall(deps.cookbook!, tool, input);
      const found = out.status === 200 && (out.body as { found?: unknown }).found === true;
      event({ kind: "tool", code: "tools.cookbook", json: { tool, ms: Math.round(performance.now() - start), ok: out.status === 200, found, client, via } });
      if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
      return out;
    }
    if (isScrapeTool(tool)) {
      const out = await scraper!.call(tool, input);
      if (out.reached) event({ kind: "tool", code: "tools.scrape", json: { tool, ms: Math.round(performance.now() - start), ok: out.ok, tier: out.tier, client, via } });
      if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
      return out;
    }
    const out = await reacher.call(tool, input);
    if (out.reached) event({ kind: "tool", code: "tools.reach", json: { tool, ms: Math.round(performance.now() - start), ok: out.ok, exit: out.exit, client, via } });
    if (out.status !== 200) event({ kind: "error", code: "tools.failed", owner: "commons", retry: "unknown", message: `${tool}: ${(out.body as { error: string }).error}` });
    return out;
  }

  return {
    callTool,
    mounted,
    upstream,
    async handle(req, res) {
      const path = (req.url ?? "").split("?")[0]!;
      if (path !== TOOLS_PREFIX && !path.startsWith(`${TOOLS_PREFIX}/`)) return false;
      const matched = matchProfile(deps.config, req.headers); // always, whatever require_token says (§6): containers reach this port
      if (!matched) {
        event({ kind: "auth", code: "tools.auth", owner: "client", message: `no client profile matches the token of ${req.method} ${path}` });
        return json(res, 401, { error: "a client profile token is required" });
      }
      if (path === MCP_PATH && deps.config.tools.mcp?.enabled) return handleMcp(req, res, { client: matched.name, tools: { callTool, mounted, upstream }, event });
      if (req.method === "GET" && path === `${TOOLS_PREFIX}/openapi.json`) return json(res, 200, openapiDocument(`http://${req.headers.host}${TOOLS_PREFIX}`, mounted, await upstream.visible(matched.name)));
      const tool = path.slice(TOOLS_PREFIX.length + 1);
      const outside = upstream.find(tool, matched.name); // only for a profile in the server's `clients`
      if (req.method !== "POST" || (!outside && !isMounted(tool, mounted))) return json(res, 404, { error: `no tool at ${req.method} ${path}` });
      let input: Record<string, unknown>;
      try {
        if (outside) {
          const raw = (await readJson(req, BODY_LIMIT)) ?? {};
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ApiError(400, "the body must be a JSON object");
          const out = await callTool(outside, raw as Record<string, unknown>, matched.name, "openapi");
          return json(res, out.status, out.body);
        }
        input = parse(SCHEMAS[tool as Tool], await readJson(req, BODY_LIMIT));
      } catch (e) {
        if (e instanceof ApiError) return json(res, e.status, { error: e.message });
        throw e;
      }
      const out = await callTool(tool as Tool, input, matched.name, "openapi");
      return json(res, out.status, out.body);
    },
    async probe() {
      const lines: string[] = [];
      if (reach.enabled || (!deps.cookbook && !scraper && !upstreamOn)) lines.push(await reacher.probe()); // with nothing else mounted, reach is what is mounted
      if (scraper) lines.push(await scraper.probe());
      const cb = cookbookProbe(deps.cookbook);
      if (cb) lines.push(cb);
      lines.push(...(await upstream.probe()));
      return lines.join("\n");
    },
  };
}
