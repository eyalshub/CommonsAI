import { resolve } from "node:path";
import { z } from "zod";
import { BASELINE_NAME, listBaselines, readBaseline } from "../measure/baseline.ts";
import { candidates } from "../measure/benchmark.ts";
import { MEMORY_KINDS, MEMORY_STATES } from "../memory/store.ts";
import { previewSearch } from "../memory/context.ts";
import { ApiError, parse } from "../core/http.ts";
import { exportAnnotations } from "../measure/eval.ts";
import type { DashboardDeps } from "./http.ts";
import { integrations } from "./integrations.ts";
import { metric, METRICS, share, splitPairs, toolsReport } from "../measure/metrics.ts";
import { contextDeps, embedParts, spendRefusal } from "./own.ts";
import * as q from "../measure/queries.ts";
import { rebuildForwarded } from "../measure/rebuild.ts";
import { baselineModel, classifierTable, graderAgreement, hasLadder, jevSummary, ladderTable, promptAb, recentDecisions, routeSavings } from "../measure/routing.ts";
import { addDays, dayStart, spentTodayAll } from "../models/spend.ts";
import { sensorAlerts, sensorCounters } from "../memory/sensors.ts";
import { todayIn } from "../core/time.ts";
import { appProfileState } from "../gateway/profiles.ts";
import { setupNeeded } from "../core/config.ts";
import { ChatStore } from "../app/chats.ts";
import { toolsState } from "../app/chat-tools.ts";
import { newSpaceProposals, proposals } from "../app/proposals.ts";
import { effectiveTools, listSpaces, listSkills, listTemplates, loadSpace, readSpaceFile, SKILLS_MAX, SPACE_ID, SpaceError, SpaceGrants, spacesRoot, type Space } from "../app/spaces.ts";
import { readdirSync } from "node:fs";

export type Route = { method: "GET" | "POST"; path: string /* "/conversations/:id" */; handle(params: Record<string, string>, query: URLSearchParams, body: unknown): unknown };

/** A non-JSON answer (a full body, the JSONL export): sent as is, as an attachment when `filename` is set. */
export class Download {
  readonly body: string;
  readonly contentType: string;
  readonly filename?: string;
  constructor(body: string, contentType: string, filename?: string) {
    this.body = body;
    this.contentType = contentType;
    if (filename) this.filename = filename;
  }
}

const validZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;
const tz = z.string().default("UTC").refine(validZone, "not an IANA time zone");
const range = z.enum(["1d", "7d", "30d"]).default("7d");
const limit = z.coerce.number().int().min(1).max(200).default(50);
const flag = z.enum(["0", "1", "true", "false"]).transform((v) => v === "1" || v === "true").optional();
const cursor = z.string().optional().transform((c, ctx) => {
  if (c === undefined) return undefined;
  const at = q.decodeCursor(c);
  if (!at) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "not a cursor this API returned" });
  return at ?? undefined;
});
/** A date (UTC day) or an instant; `end` turns a date into the next day's start, so `to` includes it. */
const when = (end: boolean) => z.string().refine((s) => DATE.test(s) || INSTANT.test(s), "a YYYY-MM-DD date or an ISO instant").transform((s) => (DATE.test(s) ? dayStart(end ? addDays(s, 1) : s, "UTC") : s)).optional();
const text = z.string().min(1).max(500).optional();
/** memories/preview's query; the estimate route reads the same fields. */
export const PREVIEW = z.object({ q: z.string().min(1).max(20_000), project: text });
/** The preview's one embedding: the request path's query, head and tail 1,000 characters (2,001 with the joint). */
export const previewParts = (deps: DashboardDeps, q: string) => embedParts(deps, Math.min(q.length, 2001));

/** A SpaceError is an ApiError with the same status; its message is the code or the reason. */
export function spaceCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SpaceError) throw new ApiError(e.status, e.message);
    throw e;
  }
}
const spaceFiles = (root: string, id: string): string[] => {
  let agents: string[] = [];
  try {
    agents = readdirSync(`${root}/${id}/agents`).filter((f) => /^[a-z0-9][a-z0-9-]{0,39}\.md$/.test(f)).sort().map((f) => `agents/${f}`);
  } catch {
    /* no agents folder */
  }
  return ["space.yaml", ...agents];
};
/** `GET /spaces/:id`: what the Spaces page shows. A broken space keeps its reason, its files and its stored grants. */
export function spaceView(deps: DashboardDeps, space: Space) {
  const root = spacesRoot(deps.config);
  const granted = new SpaceGrants(deps.db).granted(space.id);
  const sk = listSkills(root, space.id);
  const skills = { skills: sk.skills.map((k) => ({ name: k.name, description: k.description, references: k.references })), broken_skills: sk.broken, ignored_skill_files: sk.ignored, skills_over_limit: sk.skills.length + sk.broken.length > SKILLS_MAX };
  if ("broken" in space) return { id: space.id, name: space.id, description: "", broken: space.broken, lead: null, agents: [], requested_tools: [], granted, effective: [], files: spaceFiles(root, space.id), ...skills };
  const requested = space.def.tools.filter((t) => space.lead.tools.includes(t));
  return {
    id: space.id,
    name: space.def.name,
    description: space.def.description,
    broken: null,
    lead: space.def.lead,
    agents: space.agents.map((a) => ({ name: a.name, description: a.description, model: a.model })),
    requested_tools: requested,
    granted,
    effective: effectiveTools(space, granted),
    files: spaceFiles(root, space.id),
    ...skills,
  };
}
const found = <T>(v: T | null, what: string): T => {
  if (v === null) throw new ApiError(404, `${what} not found`);
  return v;
};

/** Every GET of §9.2. Reads only; never writes state (memories/preview records its embedding call, §9.4). */
export function readRoutes(deps: DashboardDeps): Route[] {
  const get = (path: string, handle: Route["handle"]): Route => ({ method: "GET", path, handle });
  const db = () => deps.db;
  const chats = () => new ChatStore(db(), (t) => deps.store.maskCount(t));
  return [
    get("/overview", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      return q.overview(db(), deps.config, q.rangeWindow(p.range, p.tz));
    }),
    // memory Stage 1 §5: today's pipeline counters and the open alerts (the shell's banner)
    get("/sensors", () => ({ today: sensorCounters(db(), todayIn(deps.config.timezone), deps.config.timezone), alerts: sensorAlerts(db(), new Date()) })),
    // Signal Stage 3b: the rail's badges (Inbox items to review, the last 7 local days' shown events); counts only, cheap enough for every route change
    get("/badges", () => q.badges(db(), q.rangeWindow("7d", deps.config.timezone))),
    get("/inbox", () => {
      const w = q.rangeWindow("7d", deps.config.timezone);
      const r = { from: w.from, to: w.to, tz: w.tz };
      const read = share(db()); // the warnings and the split pairs from the same rows
      return {
        ...q.inbox(db()),
        threshold_breaches: Object.keys(METRICS).flatMap((name) => {
          const v = metric(db(), name, r, undefined, deps.config.dashboard.thresholds, read, deps.config.measure);
          return v.warn ? [{ name, ...v }] : [];
        }),
        conversation_splits: read(splitPairs, w),
      };
    }),
    get("/conversations", (_, query) => {
      const p = parse(
        z.object({ client: text, profile: text, project: text, model: text, from: when(false), to: when(true), has_error: flag, has_flag: flag, min_cost: z.coerce.number().nonnegative().optional(), q: text, cursor, limit }),
        query,
      );
      return q.listConversations(db(), p);
    }),
    get("/conversations/:id", ({ id }, query) => {
      const p = parse(z.object({ cursor, limit }), query);
      if (p.cursor && !/^\d+$/.test(p.cursor.at)) throw new ApiError(400, "cursor: not a cursor this API returned");
      const detail = found(q.conversationDetail(db(), id!, { ...(p.cursor ? { after: Number(p.cursor.at) } : {}), limit: p.limit }), `conversation ${id}`);
      const route_decisions = db().prepare("select at, tier, model, decided_by, reason, confidence, family, rung from route_decisions where conversation_id = ? order by at, rowid").all(id!); // M11 §6.5
      return { ...detail, route_decisions };
    }),
    get("/requests/:id", ({ id }, query) => {
      const { full } = parse(z.object({ full: flag }), query);
      if (full) return new Download(found(q.requestBodies(db(), id!), `request ${id}`), "application/json", `${id}.json`);
      return found(q.requestDetail(db(), id!), `request ${id}`);
    }),
    get("/requests/:id/forwarded", ({ id }) => {
      if (q.blindArms(db()).has(id!)) throw new ApiError(409, q.BLIND_ARM);
      const out = rebuildForwarded(db(), deps.catalog, id!);
      if (out.ok) return out.body;
      throw new ApiError(out.reason.endsWith("not found") ? 404 : 409, out.reason);
    }),
    get("/memories", (_, query) => {
      const p = parse(
        z.object({
          project: text, global: flag, unassigned: flag, state: z.enum(MEMORY_STATES).optional(), kind: z.enum(MEMORY_KINDS).optional(),
          source: z.enum(["cli", "dashboard", "correction", "reflection", "maintenance", "direct"]).optional(), q: text, cursor, limit,
          conversation: z.string().min(1).max(200).optional(), // the Commons App's "Memories from this chat"
        }),
        query,
      );
      if ([p.project !== undefined, p.global, p.unassigned].filter(Boolean).length > 1) throw new ApiError(400, "project: give one of project, global, unassigned");
      return q.listMemories(db(), p);
    }),
    // §9.4: the request path's search on typed text; with an embedder its call is an own call in cv_dashboard, under the spend cap
    get("/memories/preview", async (_, query) => {
      const p = parse(PREVIEW, query);
      const ctx = contextDeps(deps);
      const why = spendRefusal(deps, previewParts(deps, p.q));
      if (why) throw new ApiError(409, why);
      try {
        const hits = await previewSearch(ctx, { text: p.q, project: p.project ?? null });
        return { items: hits.map(({ embedding, belowFloor, ...h }) => ({ ...h, has_embedding: embedding !== null, injected: !belowFloor })) };
      } catch (err) {
        if ((err as { code?: string }).code === "context.timeout") throw new ApiError(504, (err as Error).message);
        throw err;
      }
    }),
    get("/memories/:id", ({ id }) => found(q.memoryDetail(db(), id!), `memory ${id}`)),
    get("/reflection/runs", (_, query) => q.listReflectionRuns(db(), parse(z.object({ failure: z.enum(["parse", "save", "call", "partial", "none"]).optional(), cursor, limit }), query))),
    get("/reflection/runs/:id", ({ id }) => found(q.reflectionRunDetail(db(), id!), `reflection run ${id}`)),
    get("/reflection/status", () => q.reflectionStatus(db())),
    get("/cost", (_, query) => {
      const p = parse(z.object({ range, tz, group: z.enum(["day", "model", "provider", "profile", "project", "purpose"]).default("day"), compare: z.literal("1").optional() }), query);
      const w = q.rangeWindow(p.range, p.tz);
      // compare=1: the spend of the window just before, as long, for the charts' "vs the period before"
      const previous = p.compare ? q.cost(db(), q.windowOf(addDays(w.from, -w.days), addDays(w.to, -w.days), p.tz), "day").spend : undefined;
      // routing ladder §6.6: the routing detail lives on /routing; Cost keeps one linked line
      return { ...q.cost(db(), w, p.group), saved_usd: routeSavings(db(), w, baselineModel(deps.config, deps.catalog)).saved_usd, ...(previous ? { previous } : {}) };
    }),
    get("/routing", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      const w = q.rangeWindow(p.range, p.tz);
      const cap = deps.config.routing.daily_cap_usd ?? null;
      const spent = cap === null ? 0 : spentTodayAll(db(), deps.config.timezone);
      const ladder = hasLadder(db());
      return {
        // M11 §6.5 savings and cap; once ladder rows exist its tier/regret groups leave ladder chats to the ladder table
        savings: routeSavings(db(), w, baselineModel(deps.config, deps.catalog), ladder),
        cap: { cap_usd: cap, spent_today_usd: spent, over: cap !== null && spent >= cap },
        ladder: ladder ? ladderTable(db(), w, deps.config.routing.lambda ?? 10) : [],
        classifier: ladder ? classifierTable(db(), w) : [],
        agreement: ladder ? graderAgreement(db(), w) : null,
        recent: ladder ? recentDecisions(db()) : [],
        jev: jevSummary(db(), w), // Jev router §9; null without judgments in the window
        prompt_ab: promptAb(db(), w), // prompt versions §4.4; null with fewer than two Jev prompt versions in the window
      };
    }),
    get("/models", (_, query) => {
      const p = parse(z.object({ range: z.enum(["1d", "7d", "30d"]).default("30d"), tz }), query);
      return q.models(db(), deps.config, q.rangeWindow(p.range, p.tz));
    }),
    get("/compare/groups/:id", ({ id }) => found(q.compareGroup(db(), id!), `compare group ${id}`)),
    get("/errors", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      return q.errors(db(), q.rangeWindow(p.range, p.tz));
    }),
    get("/annotations", (_, query) =>
      q.listAnnotations(db(), parse(z.object({ id: text, status: z.enum(["open", "resolved", "wont_fix"]).optional(), label: text, target_kind: text, cursor, limit }), query)),
    ),
    get("/annotations/export.jsonl", (_, query) => {
      const p = parse(z.object({ status: z.enum(["open", "resolved", "wont_fix"]).optional(), label: text }), query);
      return new Download(exportAnnotations(db(), p), "application/x-ndjson", "annotations.jsonl");
    }),
    get("/eval/runs", () => q.evalRuns(db())),
    get("/eval/runs/:id", ({ id }) => found(q.evalRun(db(), id!), `eval run ${id}`)),
    get("/settings", (_, query) => {
      const { sizes } = parse(z.object({ sizes: flag }), query);
      const w = q.rangeWindow("30d", deps.config.timezone);
      return { ...q.settings(db(), deps.config, sizes), dashboard_api_ms_p95: metric(db(), "dashboard_api_ms_p95", { from: w.from, to: w.to, tz: w.tz }) };
    }),
    // M10.6 §6.2: benchmark candidates, free: ids, reason codes and numbers only
    get("/benchmark/candidates", (_, query) => {
      const p = parse(z.object({ range, tz, top: z.coerce.number().int().min(1).max(100).default(20) }), query);
      const w = q.rangeWindow(p.range, p.tz);
      return { items: candidates(db(), { from: w.from, to: w.to, tz: p.tz }, p.top, deps.config.measure) };
    }),
    // M10.6 §7: baseline files from measure.baselines_dir, by name only (no path from the client)
    get("/baselines", () => ({ items: listBaselines(resolve(deps.config.measure.baselines_dir)) })),
    // Commons App Stage 2 (G3): the chat list and one chat's message tree; a deleted chat is never listed or opened
    get("/chats", (_, query) => chats().list(parse(z.object({ q: text, cursor: z.string().max(200).optional(), limit }), query))),
    get("/chats/:id", ({ id }) => {
      const opened = found(chats().open(id!, new Date().toISOString(), deps.config.routing.read_agent_timeout_s ?? 900) ?? null, `chat ${id}`);
      return { ...opened, tasks: chats().tasks(id!), files: chats().filesList(id!).map((f) => ({ id: f.id, name: f.name, kind: f.kind, bytes: f.bytes, chars: f.chars, pages: f.pages })) };
    }),
    // Agent Spaces Stage 1: the list, the templates, one space (404 when missing), and one of its two kinds of file
    get("/spaces", () => ({ items: listSpaces(spacesRoot(deps.config)).map((s) => ("broken" in s ? { id: s.id, name: s.id, description: "", broken: s.broken } : { id: s.id, name: s.def.name, description: s.def.description, broken: null })) })),
    get("/spaces/templates", () => ({ items: listTemplates() })),
    get("/spaces/proposal/:pid", ({ pid }) => {
      const p = newSpaceProposals.get(pid!);
      if (!p) throw new ApiError(404, `proposal ${pid}`);
      return { id: p.id, files: { space_yaml: p.files.spaceYaml, agents: p.files.agents, skills: p.files.skills ?? [] }, check: p.check };
    }),
    get("/spaces/:id", ({ id }) => spaceView(deps, found(SPACE_ID.test(id!) ? loadSpace(spacesRoot(deps.config), id!) : null, `space ${id}`))),
    get("/spaces/:id/file", ({ id }, query) => {
      const p = parse(z.object({ path: z.string().min(1).max(100) }), query);
      return spaceCall(() => readSpaceFile(spacesRoot(deps.config), id!, p.path));
    }),
    get("/spaces/:id/proposal/:pid", ({ id, pid }) => {
      const p = proposals.get(pid!);
      if (!p || p.spaceId !== id) throw new ApiError(404, `proposal ${pid}`);
      let current: string | null = null; // the file now, for the card's diff; null when there is none
      try {
        current = readSpaceFile(spacesRoot(deps.config), id!, p.path).text;
      } catch (e) {
        if (!(e instanceof SpaceError && e.status === 404)) throw e;
      }
      return { path: p.path, text: p.text, current, expect: p.expect, check: p.check };
    }),
    get("/chat/tools", (_, query) => {
      const p = parse(z.object({ space: z.string().max(40).optional() }), query);
      let only: string[] | undefined;
      if (p.space !== undefined) {
        const s = found(SPACE_ID.test(p.space) ? loadSpace(spacesRoot(deps.config), p.space) : null, `space ${p.space}`);
        if ("broken" in s) throw new ApiError(409, "space.broken");
        only = effectiveTools(s, new SpaceGrants(db()).granted(s.id));
      }
      return toolsState({ config: deps.config, chats: chats(), ...(deps.tools ? { tools: deps.tools } : {}) }, only);
    }), // what the app chat's Tools picker offers (G4); main thread: it holds the mounted tools
    get("/app", () => ({ ...appProfileState(deps.config), setupNeeded: setupNeeded(deps.config) })), // the Commons App profile's state for Settings and the chat warning (§10a); never a token
    get("/baselines/:name", ({ name }) => {
      if (!BASELINE_NAME.test(name!)) throw new ApiError(400, "name: not a baseline file name (YYYY-MM-DD-<label>.json)");
      return found(readBaseline(resolve(deps.config.measure.baselines_dir), name!), `baseline ${name}`);
    }),
    get("/tools", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      const w = q.rangeWindow(p.range, p.tz);
      return toolsReport(db(), { from: w.from, to: w.to, tz: w.tz }, deps.config.measure);
    }),
    // the Integrations page: outside MCP servers and agent profiles; main thread (it reads the mount state)
    get("/integrations", (_, query) => {
      const p = parse(z.object({ range, tz }), query);
      return integrations(deps, q.rangeWindow(p.range, p.tz));
    }),
    get("/metrics", (_, query) => {
      const p = parse(
        z.object({
          names: z.string().optional().transform((s, ctx) => {
            const names = s ? s.split(",").filter(Boolean) : Object.keys(METRICS);
            for (const n of names) if (!METRICS[n]) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `unknown metric ${n}` });
            return names;
          }),
          range, tz, group: z.enum(["version", "config", "profile", "model", "project"]).optional(),
        }),
        query,
      );
      const w = q.rangeWindow(p.range, p.tz);
      const r = { from: w.from, to: w.to, tz: w.tz };
      const read = share(db()); // one read per row source and window for all the names
      return { range: r, group: p.group ?? null, metrics: Object.fromEntries(p.names.map((n) => [n, metric(db(), n, r, p.group, deps.config.dashboard.thresholds, read, deps.config.measure)])) };
    }),
  ];
}
