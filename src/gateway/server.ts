import { createHash } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  CatalogError,
  type Catalog,
  type Format,
  type Resolved,
} from "../models/catalog.ts";
import { priceRequests, type PricedRow } from "../models/cost.ts";
import { hasImage } from "../routing/classify.ts";
import { RESEARCH_CAP } from "../core/tool-name.ts";
import type { Config, Family, Rung } from "../core/config.ts";
import {
  applyContext,
  type ContextDeps,
  type ContextResult,
} from "../memory/context.ts";
import { memoryProject, profileDefaults } from "../memory/scope.ts";
import type { Dashboard } from "../dashboard/http.ts";
import {
  spendLimit,
  spentTodayAll,
  type SpendLimit,
} from "../models/spend.ts";
import { errorBody } from "../core/errors.ts";
import type { EventInput } from "../store/events.ts";
import { Cooldowns, pickFallbacks, type Attempt } from "./fallback.ts";
import { trimOldToolResults, type ToolTrim } from "../core/tool-trim.ts";
import { forward, MAX_HOPS, thinkingDrops, type Captured, type Sink } from "./forward.ts";
import type { SecretKind } from "../safety/redact.ts";
import { sensePassive } from "../guardrails/passive.ts";
import {
  conversationIdOf,
  firstPersonText,
  identify,
  type Identity,
} from "./identity.ts";
import { checkClient, RateWindow } from "./client-limits.ts";
import { matchProfile, outboundOf, uiMemory, type Matched } from "./profiles.ts";
import type { RecordStore, RequestRecord, SwitchReason, TypedError, Usage } from "../store/record.ts";
import type { RouteTier } from "../routing/route-rules.ts";
import { AUTO_ALIAS, readAgentAsked, route as routeModel, unbindFailed } from "../routing/router.ts";
import { addRunPrice } from "../store/runs.ts";
import { requestShape } from "../store/shape.ts";
import {
  currentTurnToolRounds,
  smartOn,
  smartRoute,
  type SmartState,
} from "../routing/smart-route.ts";
import { TOOLS_PREFIX } from "../core/http.ts";
import type { Tools } from "../tools/server.ts";
import { deltaOf, type TurnTracker } from "../store/turns.ts";
type Log = (
  e: TypedError,
  ids?: { conversationId?: string; requestId?: string },
) => void;
export type ServerDeps = {
  config: Config;
  catalog: Catalog;
  store: RecordStore;
  turns: TurnTracker;
  context?: ContextDeps;
  log?: Log;
  event?: (e: EventInput) => void; // refusals before any row (M6 Task 2)
  onRequest?: (status: number, rec: RequestRecord) => void;
  dashboard?: Dashboard; // /_commons/, mounted only by serve on its 127.0.0.1 listener (M6 §10.1)
  tools?: Tools; // /tools, mounted by serve when tools.reach.enabled (M7.5 §6)
  runId?: string; // the engine run whose price snapshot gains each used discovered price (M6.5 C3)
  cooldowns?: Cooldowns; // M7: the per-model cooldown; serve builds one, tests pass their own
  worker?: { request(conversationId: string): boolean }; // M7 §10: the reflection worker's handle for the SessionEnd hook
  smart?: SmartState; // M11: per-process smart-routing state (regenerate detection, cap event day)
  clientWindow?: RateWindow; // row 11: each client's requests of the last minute, made on first use
  spendWarned?: string; // M10.5 §2.3: the local day spend.warn was written for, so it is written once a day per process
  secretsSeen?: Map<string, number>; // hidden secrets already alerted: marker → when (ms); a marker is a keyed hash, never the value
  convWarned?: Set<string>; // conversations spend.conversation_warn was written for, once each per process
};

/** One `spend.conversation_warn` event when a conversation's reported cost passes `spend.conversation_warn_usd`; warns only, never refuses; fails open. */
function warnConversation(deps: ServerDeps, conversationId: string): void {
  const limit = deps.config.spend?.conversation_warn_usd;
  const seen = (deps.convWarned ??= new Set());
  if (limit == null || seen.has(conversationId)) return;
  try {
    const spent = (deps.store.db.prepare("select sum(cost_usd) as s from requests where conversation_id = ?").get(conversationId) as { s: number | null }).s ?? 0;
    if (spent < limit) return;
    seen.add(conversationId);
    deps.event?.({ kind: "refusal", code: "spend.conversation_warn", owner: "commons", message: `$${spent.toFixed(4)} reported in this conversation, over spend.conversation_warn_usd $${limit.toFixed(2)}`, conversationId, json: { spent, limit_usd: limit } });
  } catch { /* a busy database must not cost the client its answer */ }
}
const DAY_MS = 86_400_000;
/** One `outbound.secret_hidden` event for the secrets of a request not alerted in the last 24 h: kinds and counts only. The history is resent every turn, so without this each turn would alert. */
function alertSecrets(deps: ServerDeps, secrets: Captured["secrets"], ids: { conversationId: string; requestId?: string }): void {
  const seen = (deps.secretsSeen ??= new Map());
  const now = Date.now();
  for (const [id, at] of seen) if (now - at >= DAY_MS) seen.delete(id);
  const kinds: Partial<Record<SecretKind, number>> = {};
  for (const [id, kind] of secrets ?? []) {
    if (seen.has(id)) continue;
    seen.set(id, now);
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  if (Object.keys(kinds).length) deps.event?.({ kind: "sensor", code: "outbound.secret_hidden", owner: "commons", message: "secrets were hidden from the provider", ...ids, json: { kinds } });
}
const HOOK_ROUTE = "/v1/hooks/claude-code";

// what the app chat route learns from the pipeline (Commons App G2): the commons.route, commons.memory and commons.done events
/** The pick, once routing resolved; decided_by, reason and decision_id only when smart routing ran for this request. */
export type RouteFact = {
  model: string; requested: string; source: string; tier: string | null; family: string | null; rung: number | null;
  decided_by: string | null; reason: string | null; decision_id: string | null; switched_from: string | null;
};
/** The memories injected into this request; only when the context step ran. */
export type MemoryFact = { status: string; items: { id: string; title: string }[] };
/** After the record write: the row (null when the write failed), what answered, what it cost, and how it ended. */
export type DoneFact = {
  request_id: string | null; conversation_id: string; served_model: string; usage: Usage; cost_usd: number | null; duration_ms: number;
  fallback: { from: string; to: string; reason: string } | null; error: { code: string; status?: number; message?: string } | null;
  text: string; // the reply text as streamed, for the chat store; never written to the page
  tool_calls: { id: string; name: string; arguments: string }[]; // what the round asked for (the app chat's tool loop); never written to the page
};
/** One app chat request run through `handle` in-process (G1): the profile, headers and body stand in for the inbound request's; the answer goes to `sink`. */
export type AppCall = {
  matched: Matched;
  headers: IncomingHttpHeaders;
  body: string;
  sink: Sink;
  facts: { route(f: RouteFact): void; memory(f: MemoryFact): void; done(f: DoneFact): void };
  detach?: boolean; // an @read run: the page leaving does not abort the upstream call; the reply is stored when it ends (§10a)
  deadlineMs?: number; // the upstream call is aborted after this long whatever the page does (a detached call has no other end)
  tier?: RouteTier; // a space's lead model: on commons-auto this tier's first model answers, in place of smart routing
  effort?: "low"; // reasoning effort for the provider (forward.ts)
};
export type AppChat = (req: IncomingMessage, res: ServerResponse, call: AppCall) => Promise<void>;

/** commons.route: `smartConversation` is set only when smart routing ran for this request; its newest decision is then read (fails open to nulls). */
function routeFact(
  db: DatabaseSync,
  requested: string,
  resolved: Resolved,
  tier: string | null,
  ladder: { family: Family; rung: Rung } | undefined,
  switchedFrom: string | null,
  smartConversation: string | null,
): RouteFact {
  let decision: { id: string; decided_by: string; reason: string } | undefined;
  if (smartConversation !== null)
    try {
      decision = db
        .prepare("select id, decided_by, reason from route_decisions where conversation_id = ? order by at desc, rowid desc limit 1")
        .get(smartConversation) as typeof decision;
    } catch {
      decision = undefined; // a busy database costs the event its decision, never the request
    }
  return {
    model: resolved.model,
    requested,
    source: resolved.source,
    tier,
    family: ladder?.family ?? null,
    rung: ladder?.rung ?? null,
    decided_by: decision?.decided_by ?? null,
    reason: decision?.reason ?? null,
    decision_id: decision?.id ?? null,
    switched_from: switchedFrom,
  };
}

/** commons.memory: the injected ids in their order, titles in one query (an unreadable title is ""). */
function memoryFact(db: DatabaseSync, ctx: ContextResult): MemoryFact {
  const titles = new Map<string, string>();
  if (ctx.items.length)
    try {
      const rows = db
        .prepare(`select id, title from memories where id in (${ctx.items.map(() => "?").join(", ")})`)
        .all(...ctx.items) as { id: string; title: string }[];
      for (const r of rows) titles.set(r.id, r.title);
    } catch {
      // fail open: the ids still go out
    }
  return { status: ctx.status, items: ctx.items.map((id) => ({ id, title: titles.get(id) ?? "" })) };
}

/** commons.done: the last failed attempt names the fallback; else a cool model skipped before the call (`skippedTo`: the model used instead). */
function doneFact(
  conversationId: string,
  requestId: string | null,
  captured: Captured,
  durationMs: number,
  skipped: { from: string; to: string } | undefined,
): DoneFact {
  const last = captured.attempts.at(-1);
  const e = captured.error;
  return {
    request_id: requestId,
    conversation_id: conversationId,
    served_model: captured.servedModel,
    usage: captured.usage,
    cost_usd: captured.costUsd,
    duration_ms: durationMs,
    fallback: last
      ? { from: last.model, to: captured.servedModel, reason: last.reason }
      : skipped
        ? { ...skipped, reason: "cooldown" }
        : null,
    error: e
      ? { code: e.code, ...(e.status !== undefined ? { status: e.status } : {}), ...(e.message !== undefined ? { message: e.message } : {}) }
      : null,
    text: captured.summary.text,
    tool_calls: captured.summary.toolCalls.map((c) => ({ id: String(c.id ?? ""), name: String(c.name ?? ""), arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}) })),
  };
}

/** A direct provider reports no cost: the stored row priced from the catalog (the engine run's price snapshot), null when there is no price. Never throws. */
function catalogCost(deps: ServerDeps, requestId: string): number | null {
  try {
    const row = deps.store.db
      .prepare("select r.*, m.provider_kind, e.price_json from requests r left join request_meta m on m.request_id = r.id left join engine_runs e on e.id = m.run_id where r.id = ?")
      .get(requestId) as PricedRow | undefined;
    const line = row ? priceRequests([row], deps.catalog).lines[0] : undefined;
    return line && !line.unknown ? (line.reported ?? line.computed) : null;
  } catch {
    return null;
  }
}

const BODY_LIMIT = 20 * 1024 * 1024;
const JSON_HDR = { "content-type": "application/json" };
/** The one conversation of chat side calls that match no chat (M6 §6.4); never reflected (it has no turns). */
export const SIDE_CONVERSATION = "cv_side";

/** A chat side call joins the conversation its own messages (or its chat-id header) name when that conversation exists, else cv_side: it never creates one. */
function sideIdentity(store: RecordStore, id: Identity): Identity {
  try {
    if (store.conversation(id.conversationId)) return id;
  } catch {
    // a busy database: the side call is still served, in cv_side
  }
  return {
    ...id,
    conversationId: SIDE_CONVERSATION,
    conversationKey: SIDE_CONVERSATION,
    sessionId: undefined,
  };
}

/** GET /v1/models (M6 §6.6): aliases first, then catalog models, each only when `format` can be served by it (M5: OpenAI clients never reach an anthropic provider). */
export function modelList(
  config: Config,
  catalog: Catalog,
  format: Format,
): Record<string, unknown> {
  const servable = (name: string) => {
    try {
      const kind = catalog.resolve(name, format).provider.kind; // resolved for every entry: a broken alias throws
      return !(format === "openai" && kind === "anthropic");
    } catch {
      return false; // an alias whose model or tier is missing
    }
  };
  return listBody(
    [
      ...new Set([
        ...Object.keys(config.aliases),
        ...config.models.map((m) => m.name),
      ]),
    ].filter(servable),
    format,
  );
}

/** GET /p/<provider>/v1/models (M6.5 C1): that provider's models only, no aliases; empty for openai clients of an anthropic provider. */
export function providerModelList(
  catalog: Catalog,
  provider: string,
  format: Format,
): Record<string, unknown> {
  return listBody(
    format === "openai" && catalog.provider(provider)?.kind === "anthropic"
      ? []
      : catalog.providerModels(provider),
    format,
  );
}

function listBody(ids: string[], format: Format): Record<string, unknown> {
  return format === "openai"
    ? {
        object: "list",
        data: ids.map((id) => ({ id, object: "model", owned_by: "commons" })),
      }
    : {
        data: ids.map((id) => ({ id, type: "model", display_name: id })),
        has_more: false,
      };
}

const ROUTES: Record<
  string,
  { format: Format; endpoint: RequestRecord["endpoint"] }
> = {
  "/v1/messages": { format: "anthropic", endpoint: "messages" },
  "/v1/messages/count_tokens": {
    format: "anthropic",
    endpoint: "count_tokens",
  },
  "/v1/chat/completions": { format: "openai", endpoint: "chat_completions" },
};

// unknown fields pass through untouched: the body is forwarded, not reshaped
const SCHEMAS: Record<Format, z.ZodTypeAny> = {
  anthropic: z
    .object({
      model: z.string(),
      messages: z.array(z.unknown()),
      system: z.unknown().optional(),
      tools: z.array(z.unknown()).optional(),
      stream: z.boolean().optional(),
      metadata: z.unknown().optional(),
    })
    .passthrough(),
  openai: z
    .object({
      model: z.string(),
      messages: z.array(z.unknown()),
      tools: z.array(z.unknown()).optional(),
      stream: z.boolean().optional(),
    })
    .passthrough(),
};

function reply(
  res: ServerResponse,
  format: Format,
  status: number,
  code: string,
  message: string,
): void {
  res.writeHead(status, JSON_HDR);
  res.end(errorBody(format, status, code, message));
}

/** The whole body as text, or null once it passes the limit (the rest is drained and ignored). */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      if (size > BODY_LIMIT) return;
      size += c.length;
      if (size > BODY_LIMIT) resolve(null);
      else chunks.push(c);
    });
    req.on("end", () =>
      resolve(size > BODY_LIMIT ? null : Buffer.concat(chunks).toString()),
    );
    // a client that drops the connection mid-upload (ECONNRESET, aborted) is a client.aborted, nothing more
    const aborted = () =>
      reject({
        code: "client.aborted",
        owner: "client",
        retry: "never",
      } satisfies TypedError);
    req.on("error", aborted);
    req.on("close", () => {
      if (!req.complete) aborted();
    });
  });
}

const typed = (e: unknown, code: string): TypedError => {
  const t = e as Partial<TypedError> & { message?: string };
  return {
    code: t.code ?? code,
    owner: t.owner ?? "commons",
    retry: t.retry ?? "unknown",
    message: t.message,
  };
};

const defaultLog = (e: TypedError) => console.error(JSON.stringify(e));

/**
 * POST /v1/hooks/claude-code (M7 §10): a Claude Code SessionEnd hook asks for reflection now. The reply goes out before any reflection work
 * starts (the hook's 1.5 s budget). Reads hook_event_name, session_id and reason only: transcript_path and cwd are never opened, and
 * session_id and the token are never stored or logged (the conversation id is its derivation, as for the x-claude-code-session-id header).
 */
async function hook(
  deps: ServerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  matched: ReturnType<typeof matchProfile>,
): Promise<void> {
  const nothing = () => {
    res.writeHead(204);
    res.end();
  };
  if (matched && matched.profile.mode !== "agent") {
    deps.event?.({
      kind: "auth",
      code: "auth",
      owner: "client",
      message: `the SessionEnd hook takes an agent profile's token; ${matched.name} is mode ${matched.profile.mode}`,
    });
    return reply(
      res,
      req.headers["anthropic-version"] ? "anthropic" : "openai",
      401,
      "auth",
      "the SessionEnd hook accepts an agent profile's token only",
    );
  }
  const raw = await readBody(req);
  let json: {
    hook_event_name?: unknown;
    session_id?: unknown;
    reason?: unknown;
  } | null = null;
  try {
    json = raw === null ? null : JSON.parse(raw);
  } catch {
    // not JSON: nothing to do, as for any other event
  }
  if (
    json?.hook_event_name !== "SessionEnd" ||
    typeof json.session_id !== "string" ||
    !json.session_id ||
    !deps.config.memory.enabled ||
    !deps.worker
  )
    return nothing();
  const conversationId = conversationIdOf(json.session_id);
  const row = deps.store.conversation(conversationId);
  if (!row) {
    deps.event?.({ kind: "hook", code: "hook.unknown_session" });
    return nothing();
  }
  if (row.turn_count <= row.reflected_through) return nothing();
  const queued = deps.worker.request(conversationId); // queues only: the pass starts after this handler returns
  res.writeHead(202, JSON_HDR);
  res.end(JSON.stringify({ queued }));
  deps.event?.({
    kind: "hook",
    code: "hook.session_end",
    conversationId,
    json: {
      reason: typeof json.reason === "string" ? json.reason : null,
      queued,
    },
  });
}

/** Cuts oversized tool outputs in every turn, so a message keeps the bytes it was first sent with and the upstream prompt cache holds (cutting only the active turn sent the whole result back on the next one), and strips `tools` if max_tool_rounds is reached. */
export function guardToolContext(
  body: Record<string, unknown>,
  format: Format,
  maxChars: number,
  maxRounds: number,
  trim?: ToolTrim | false,
  caps: Record<string, number> = {}, // a tool whose result may be longer than maxChars, by the name of the call it answers
): Record<string, unknown> {
  const msgs = Array.isArray(body.messages)
    ? [...(body.messages as Record<string, unknown>[])]
    : null;
  if (!msgs) return body;

  const names = new Map<string, string>(); // tool call id → tool name
  for (const m of msgs as Record<string, any>[]) {
    if (m?.role !== "assistant") continue;
    for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) names.set(String(c?.id), String(c?.function?.name));
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "tool_use") names.set(String(b.id), String(b.name));
  }
  const capOf = (id: unknown) => caps[names.get(String(id)) ?? ""] ?? maxChars;

  const trimText = (s: string, max: number) => {
    if (s.length <= max) return s;
    const head = Math.floor(max * 0.75);
    const tail = max - head;
    return `${s.slice(0, head)}\n\n...[truncated ${s.length - max} chars for context efficiency]...\n\n${s.slice(-tail)}`;
  };

  let changed = false;
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (
      format === "openai" &&
      m.role === "tool" &&
      typeof m.content === "string" &&
      m.content.length > capOf(m.tool_call_id)
    ) {
      msgs[i] = { ...m, content: trimText(m.content, capOf(m.tool_call_id)) };
      changed = true;
    } else if (
      format === "anthropic" &&
      m.role === "user" &&
      Array.isArray(m.content)
    ) {
      const blocks = m.content.map((b: Record<string, unknown>) =>
        b?.type === "tool_result" &&
        typeof b.content === "string" &&
        b.content.length > capOf(b.tool_use_id)
          ? { ...b, content: trimText(b.content, capOf(b.tool_use_id)) }
          : b,
      );
      if (blocks.every((b, k) => b === (m.content as unknown[])[k])) continue;
      msgs[i] = { ...m, content: blocks };
      changed = true;
    }
  }

  if (trim && trimOldToolResults(msgs, format, trim)) changed = true; // after the cut: old results of a long OpenAI-format chat shrink further (src/core/tool-trim.ts)

  // A model that leaked markup into a tool name (`f(query</arg_key>...`): rename it and give its result a clear error, so it does not imitate the pattern
  if (format === "openai") {
    const bad = new Set<string>();
    for (let i = 0; i < msgs.length; i++) { // every turn, like the cut above
      const m = msgs[i]!;
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
        msgs[i] = {
          ...m,
          tool_calls: (m.tool_calls as Record<string, any>[]).map((c) => {
            if (!/[<>]/.test(String(c?.function?.name ?? ""))) return c;
            bad.add(String(c.id));
            changed = true;
            return { ...c, function: { name: "invalid_tool_call", arguments: "{}" } };
          }),
        };
      } else if (m.role === "tool" && bad.has(String(m.tool_call_id))) {
        msgs[i] = { ...m, content: "Error: malformed tool call (the tool name contained markup). Call the tool again with its exact name and a complete JSON arguments object." };
      }
    }
  }

  const rounds = currentTurnToolRounds(body, format);
  const stripTools =
    rounds >= maxRounds && Array.isArray(body.tools) && body.tools.length > 0;
  // convergence: the last 3 rounds get a warning, the cut round says why the tools are gone
  const left = maxRounds - rounds;
  // the client cut the tools itself (Open WebUI's own cap sends `tools: []` and `tool_choice: "none"`): same explanation, or the model keeps asking for tools it no longer has
  const clientCut =
    rounds > 0 &&
    (body.tool_choice === "none" || (Array.isArray(body.tools) && body.tools.length === 0));
  const note = stripTools || clientCut
    ? "[Tools are now disabled. Write the final answer from what you gathered, and say what you did not get to check.]"
    : rounds > 0 && left <= 3 && Array.isArray(body.tools) && body.tools.length > 0
      ? `[${left} tool round(s) left. Stop exploring and start wrapping up; make the next call your last.]`
      : "";
  if (note) {
    const last = msgs[msgs.length - 1] as Record<string, any> | undefined;
    if (format === "openai" && last?.role === "tool" && typeof last.content === "string") {
      msgs[msgs.length - 1] = { ...last, content: `${last.content}\n\n${note}` };
      changed = true;
    } else if (format === "anthropic" && last?.role === "user" && Array.isArray(last.content)) {
      const blocks = [...last.content];
      const k = blocks.length - 1;
      if (blocks[k]?.type === "tool_result" && typeof blocks[k].content === "string") {
        blocks[k] = { ...blocks[k], content: `${blocks[k].content}\n\n${note}` };
        msgs[msgs.length - 1] = { ...last, content: blocks };
        changed = true;
      }
    }
  }
  if (!changed && !stripTools) return body;

  const out: Record<string, unknown> = {
    ...body,
    ...(changed ? { messages: msgs } : {}),
  };
  if (stripTools) {
    delete out.tools;
    delete out.tool_choice; // a provider refuses either of these without tools
    delete out.parallel_tool_calls;
  }
  return out;
}

async function handle(
  deps: ServerDeps,
  log: Log,
  req: IncomingMessage,
  res: ServerResponse,
  app?: AppCall, // the app chat route (G1): POST /v1/chat/completions under app.matched; refusals still go to res as JSON
): Promise<void> {
  // with app, the dashboard's cookie, origin and host stay here: only app.headers are read and forwarded
  const hdrs = app?.headers ?? req.headers;
  const method = app ? "POST" : req.method;
  let url = app ? "/v1/chat/completions" : (req.url ?? "").split("?")[0]!;
  // /p/<provider>/v1/...: the same routes scoped to one provider (M6.5); the name never reaches a path or file
  const prefixed = /^\/p\/([a-z0-9_-]+)(\/v1\/.*)$/i.exec(url);
  const scope = prefixed?.[1];
  if (prefixed) url = prefixed[2]!;
  // a pre-forward refusal: no row, one refusal event
  const refuse = (
    format: Format,
    status: number,
    code: string,
    message: string,
    conversationId?: string,
  ) => {
    deps.event?.({
      kind: "refusal",
      code,
      owner: "client",
      message,
      ...(conversationId ? { conversationId } : {}),
    });
    reply(res, format, status, code, message);
  };
  // Claude Code probes HEAD /api/hello when it starts; answered here, it no longer lands on the Errors page as a not_found (live demo 2026-12-31)
  if ((method === "GET" || method === "HEAD") && (url === "/health" || url === "/api/hello")) {
    res.writeHead(200, JSON_HDR);
    return void res.end(method === "HEAD" ? undefined : '{"ok":true}');
  }
  // a browser page (cross-site POST or DNS rebinding) always sends Origin; agents and chat UI backends never do. The dashboard is routed before this.
  if (hdrs.origin !== undefined)
    return refuse(
      ROUTES[url]?.format ?? (hdrs["anthropic-version"] ? "anthropic" : "openai"),
      403,
      "origin",
      "a request from a browser page is refused: call Commons from an agent or a chat UI's server",
    );
  // the token only picks a profile; it is never forwarded, stored or logged
  const matched = app ? app.matched : matchProfile(deps.config, hdrs);
  if (!app && deps.config.require_token && !matched) {
    const format: Format =
      ROUTES[url]?.format ??
      (hdrs["anthropic-version"] ? "anthropic" : "openai");
    deps.event?.({
      kind: "auth",
      code: "auth",
      owner: "client",
      message: `no client profile matches the token of ${method} ${url}`,
    });
    return reply(
      res,
      format,
      401,
      "auth",
      "a client profile token is required (require_token)",
    );
  }
  if (method === "POST" && url === HOOK_ROUTE)
    return hook(deps, req, res, matched);
  if (scope !== undefined && !Object.hasOwn(deps.config.providers, scope))
    return refuse(
      ROUTES[url]?.format ??
        (hdrs["anthropic-version"] ? "anthropic" : "openai"),
      404,
      "not_found",
      `no provider named ${scope}`,
    );
  if (method === "GET" && url === "/v1/models") {
    const listFormat = hdrs["anthropic-version"]
      ? "anthropic"
      : "openai";
    res.writeHead(200, JSON_HDR);
    return void res.end(
      JSON.stringify(
        scope === undefined
          ? modelList(deps.config, deps.catalog, listFormat)
          : providerModelList(deps.catalog, scope, listFormat),
      ),
    );
  }
  const route = method === "POST" ? ROUTES[url] : undefined;
  if (!route)
    return refuse(
      "anthropic",
      404,
      "not_found",
      `no route for ${method} ${url}`,
    );
  const { format, endpoint } = route;
  const t0 = Date.now();
  // the timing split (request_meta): parts floored, the total ceiled, so commons_ms >= identity_ms + route_ms holds in whole milliseconds
  const arrival = performance.now();
  const since = (start: number) => performance.now() - start;

  // 1. parse
  const raw = app ? app.body : await readBody(req);
  if (raw === null)
    return refuse(
      format,
      413,
      "request_too_large",
      `body is over ${BODY_LIMIT} bytes`,
    );
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return refuse(format, 400, "invalid_json", "body is not valid JSON");
  }
  const checked = SCHEMAS[format].safeParse(json);
  if (!checked.success) {
    const issue = checked.error.issues[0]!;
    return refuse(
      format,
      400,
      "invalid_request",
      `${issue.path.join(".") || "body"}: ${issue.message}`,
    );
  }
  // the original object goes upstream, not zod's output: `.passthrough()` reorders keys, and the provider's cache may key on the bytes
  const body = json as Record<string, unknown> & { model: string };

  // 2. identity, 3. route
  const identityStart = performance.now();
  const chat = matched?.profile.mode === "chat" ? matched.profile : null;
  let identity = identify(hdrs, body, format, matched);
  const delta = deltaOf(
    body,
    format,
    chat ? { model: body.model, sideModels: chat.side_models } : undefined,
  );
  const side = !!chat && delta.kind === "side_call"; // a chat UI's title, tags or follow-ups: no memory, no turn (M6 §6.4)
  if (side) identity = sideIdentity(deps.store, identity);
  else if (chat)
    identity.firstTextHash = createHash("sha256")
      .update(deps.store.mask(firstPersonText(body)))
      .digest("hex");
  const identityMs = Math.floor(since(identityStart));
  // 3a0. the client's own caps (row 11), before the global ones: a capped agent loop stops here and leaves the day's budget to the others. Fails open.
  if (endpoint !== "count_tokens" && matched?.profile.limits) {
    const r = checkClient(
      { db: deps.store.db, config: deps.config, catalog: deps.catalog, window: (deps.clientWindow ??= new RateWindow()), log },
      matched.name,
      matched.profile,
    );
    if (r) {
      if (r.retryAfter !== undefined) res.setHeader("retry-after", String(r.retryAfter));
      return refuse(format, r.status, r.code, r.message, identity.conversationId);
    }
  }
  // 3a. the day's spend (M10.5 §2.3), before any routing call so a refused request pays for none: over the limit refused, over warn one event a day; a token count is free. Fails open.
  if (endpoint !== "count_tokens") {
    let s: SpendLimit | undefined;
    try {
      s = spendLimit(deps.store.db, deps.config, undefined, deps.catalog);
    } catch (e) {
      log({
        code: "spend.check_failed",
        owner: "commons",
        retry: "never",
        message: e instanceof Error ? e.message : String(e),
      });
    }
    if (s?.limit_usd != null && s.spent >= s.limit_usd)
      return refuse(
        format,
        403,
        "spend_cap",
        `spend.hard_usd: $${s.spent.toFixed(4)} spent today (${deps.config.timezone}) of the $${s.limit_usd.toFixed(2)} limit. To continue today, allow more on the dashboard Overview (or raise spend.hard_usd in commons.yaml).`,
        identity.conversationId,
      );
    if (
      s?.warn_usd != null &&
      s.spent >= s.warn_usd &&
      deps.spendWarned !== s.day
    ) {
      deps.spendWarned = s.day;
      deps.event?.({
        kind: "refusal",
        code: "spend.warn",
        owner: "commons",
        message: `$${s.spent.toFixed(4)} spent today, over spend.warn_usd $${s.warn_usd.toFixed(2)}`,
        conversationId: identity.conversationId,
        json: { spent: s.spent, warn_usd: s.warn_usd, hard_usd: s.hard_usd },
      });
    }
  }
  const routeStart = performance.now();
  let resolved: Resolved | undefined;
  let switchedFrom: string | null = null;
  let switchReason: SwitchReason | undefined;
  let smartTier: RouteTier | undefined;
  let smartLadder: { family: Family; rung: Rung } | undefined;
  let agentRouted = false; // Stage B1.5: an @read message went to the read agent
  let smartRan = false; // the app's commons.route reads this request's route decision only then
  try {
    if (body.model === AUTO_ALIAS) {
      try {
        const at = new Date(t0).toISOString();
        deps.store.ensureConversation(identity, at);
        const cap = deps.config.routing.daily_cap_usd;
        const overCap = () =>
          cap != null &&
          spentTodayAll(deps.store.db, deps.config.timezone, new Date(at), deps.catalog) >= cap;
        const leadTier = app?.tier && app.tier !== "fast" && overCap() ? "fast" : app?.tier; // over the cap a space goes cheap too
        const lead = leadTier && deps.catalog.ofTier(leadTier, format)[0]; // no model in the tier: today's routing
        const readAgent = deps.config.routing.read_agent;
        if (
          readAgent &&
          chat &&
          !side &&
          deps.catalog.has(readAgent) &&
          readAgentAsked(body)
        ) {
          // OpenClaw Stage B1.5: this message only; the chat's binding is untouched, so the next untagged message goes back
          resolved = {
            ...deps.catalog.resolve(readAgent, format),
            requested: AUTO_ALIAS,
          };
          agentRouted = true;
        } else if (lead) {
          resolved = { ...lead, requested: AUTO_ALIAS };
          smartTier = leadTier;
        } else if (smartOn(deps.config, !!chat, body.model)) {
          // M11: the chat's tier from its first message (classifier, rules, cap), one upgrade later; fails open inside
          const own = {
            catalog: deps.catalog,
            store: deps.store,
            conversationId: identity.conversationId,
            log,
            outbound: outboundOf(deps.config),
          };
          const smart = await smartRoute(
            {
              db: deps.store.db,
              catalog: deps.catalog,
              config: deps.config,
              own,
              state: (deps.smart ??= { lastText: new Map() }),
              log,
              event: deps.event,
            },
            {
              body,
              format,
              conversationId: identity.conversationId,
              now: at,
              side,
              delta,
            },
          );
          ({ resolved, switchedFrom, switchReason } = smart);
          smartRan = true;
          smartTier = smart.tier;
          smartLadder =
            smart.rung && smart.family
              ? { family: smart.family, rung: smart.rung }
              : undefined;
        } else
          ({ resolved, switchedFrom, switchReason } = routeModel(
            deps.store.db,
            deps.catalog,
            {
              name: body.model,
              format,
              conversationId: identity.conversationId,
              now: at,
            },
          ));
        // an image for a text-only pick (any router): this request goes to a vision model of the same tier; the binding stays
        if (resolved && hasImage(body) && !deps.catalog.sees(resolved.model)) {
          const capped = overCap(); // over the cap: no stronger model than the pick's own tier or rung
          const sees = deps.catalog.seeing(format, {
            tier: smartTier ?? deps.catalog.aliasPick(AUTO_ALIAS),
            family: smartLadder?.family,
            rung: smartLadder?.rung,
            capped,
          })[0];
          if (sees)
            [switchedFrom, switchReason, resolved] = [
              resolved.model,
              "vision",
              { ...sees, requested: AUTO_ALIAS },
            ];
        }
      } catch (e) {
        if (e instanceof CatalogError) throw e;
        // fail open: a busy database must not cost the client its request; the stateless pick serves it
        log({
          code: "route.binding_failed",
          owner: "commons",
          retry: "never",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
    resolved ??=
      scope === undefined
        ? deps.catalog.resolve(body.model, format)
        : deps.catalog.resolveIn(scope, body.model, format);
  } catch (e) {
    return refuse(
      format,
      400,
      "model_unresolved",
      e instanceof Error ? e.message : String(e),
      identity.conversationId,
    );
  }
  const routeMs = Math.floor(since(routeStart));
  // what is not translated is refused before any call, with no row (D1 = A, D4 = A)
  const kind = resolved.provider.kind;
  if (format === "openai" && kind === "anthropic")
    return refuse(
      format,
      400,
      "format_unsupported",
      `${body.model} is served by an anthropic provider; OpenAI clients are not translated`,
      identity.conversationId,
    );
  if (endpoint === "count_tokens" && kind === "openai")
    return refuse(
      format,
      404,
      "not_found_error",
      `count_tokens is not available for ${body.model}: its provider is openai-kind`,
      identity.conversationId,
    );

  // 3b. fallback (M7 §8): only a tier alias (pick:), on every URL as aliases resolve everywhere (C1), not count_tokens; agent mode stays on the provider kind.
  // A cool bound model is skipped for this request when the tier has a warm candidate (the binding is untouched); else one fallback goes with forward.
  const cool = (deps.cooldowns ??= new Cooldowns());
  // an agent run never falls back to a chat model: that model would answer as if it had run tools
  const tier =
    !agentRouted && deps.config.routing.fallback && endpoint !== "count_tokens"
      ? (smartTier ?? deps.catalog.aliasPick(body.model))
      : undefined; // M11 §7a.5: the decided tier
  const all = tier
    ? deps.catalog
        .ofTier(tier, format, chat ? undefined : kind)
        .filter((r) => scope === undefined || r.providerName === scope)
    : []; // /p/<provider>: that provider's models only
  let fallback: Resolved[] = [];
  let skipped: Resolved | undefined;
  if (tier) {
    const alts = pickFallbacks(all, resolved.model, cool);
    if (alts.length && cool.isCoolFor(resolved))
      [skipped, resolved, ...fallback] = [resolved, ...alts];
    else fallback = alts;
    fallback = fallback.slice(0, Math.min(deps.config.routing.fallback_hops ?? 1, MAX_HOPS)); // Wave 3: up to 2 hops
  }
  if (app) app.facts.route(routeFact(deps.store.db, body.model, resolved, smartTier ?? tier ?? null, smartLadder, switchedFrom, smartRan ? identity.conversationId : null));

  // 4. context: memory blocks go into user messages of the forwarded copy only; the record keeps the client's body
  let ctx: ContextResult | undefined;
  if (deps.config.memory.enabled && deps.context && !side) {
    const contextStart = performance.now();
    try {
      const project = deps.store.ensureConversation(
        identity,
        new Date(t0).toISOString(),
      );
      ctx = await applyContext(deps.context, {
        body,
        format,
        conversationId: identity.conversationId,
        project: memoryProject(project, profileDefaults(deps.config)), // traffic keeps the profile's project; memory reads it as the user level
        delta,
        endpoint,
        chat: !!chat,
      });
    } catch (e) {
      // fail open like applyContext itself: a busy database must not cost the client its request
      log({
        code: "context.failed",
        owner: "commons",
        retry: "never",
        message: e instanceof Error ? e.message : String(e),
      });
      ctx = {
        body,
        header: "memory=0; status=error",
        status: "error",
        items: [],
        contextMs: Math.round(since(contextStart)),
        embedMs: null,
        candidates: [],
        lostRace: false,
      };
    }
    res.setHeader("x-commons-context", ctx.header); // merged into forward's writeHead
    if (app) app.facts.memory(memoryFact(deps.store.db, ctx));
  }

  // 5. forward; the inbound credential is dropped here. A client disconnect before the response ends aborts the upstream
  // call: on Node 24 req "close" no longer fires once the body was consumed, so the response is watched instead.
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished && !app?.detach) ac.abort();
  });
  // a client that left during routing or the memory step closed before the listener existed: no paid call for nobody
  if ((res.destroyed || res.socket?.destroyed) && !res.writableFinished && !app?.detach) ac.abort();
  if (app?.deadlineMs) setTimeout(() => ac.abort(), app.deadlineMs).unref(); // a no-op once the call has ended
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(hdrs))
    if (typeof v === "string" && k !== "x-api-key" && k !== "authorization")
      headers[k] = v;
  const commonsMs = Math.ceil(since(arrival));
  // a failed model is cooled the moment its attempt is classified, not after the fallback's stream ends; forward only calls this when a fallback was attempted
  const onAttempt = (a: Attempt) => {
    cool.coolDown(a.model, a.retryAfter);
    if (a.status === 402) cool.coolProvider(a.provider); // the credit is the account's: every model of that provider is out, a fallback goes elsewhere
  };
  const forwardBody = guardToolContext(
    ctx?.body ?? body,
    format,
    deps.config.routing.tool_result_max_chars ?? 4000,
    app ? deps.config.routing.max_tool_rounds ?? 6 : Infinity, // outside agents run their own tool loops; cutting their tools breaks them
    deps.config.routing.tool_trim,
    { research_search: Math.max(deps.config.routing.tool_result_max_chars ?? 4000, RESEARCH_CAP) },
  );
  const captured = await forward(
    {
      resolved,
      format,
      body: forwardBody,
      headers,
      memoryBlocks: ctx?.hasBlocks,
      signal: ac.signal,
      endpoint: endpoint === "count_tokens" ? "count_tokens" : "messages",
      fallback,
      retry: tier !== undefined && deps.config.routing.fallback_retry === true, // Wave 3: one jittered retry of the model itself first, where fallback is on
      nonStreamTimeoutMs: deps.config.routing.non_stream_timeout_ms,
      onAttempt,
      outbound: outboundOf(deps.config), // per request, so a changed key is masked at once
      effort: app?.effort,
      session:
        identity.conversationId === SIDE_CONVERSATION
          ? undefined
          : identity.conversationId,
    },
    app?.sink ?? res,
  );
  const served = fallback.find((r) => r.model === captured.servedModel) ?? resolved; // the attempt that answered
  const dropped = thinkingDrops(captured.responseBody); // never silent: drop_block would hide a prefix broken by something else
  const scan = await captured.piiScan; // started when forward began; the answer took far longer, so this is already settled
  // a bound commons-auto model that answered 400/401/402/403/404 would fail every turn of this chat for 24 h: drop the binding
  const failedStatus = captured.error?.status;
  if (body.model === AUTO_ALIAS && !agentRouted && failedStatus !== undefined) {
    try {
      if (unbindFailed(deps.store.db, identity.conversationId, served.model, failedStatus))
        log({
          code: "route.unbound",
          owner: "provider",
          retry: "never",
          message: `${served.model} answered ${failedStatus}; the binding is dropped and the next request picks again`,
        });
    } catch (e) {
      log({ code: "route.unbind_failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) });
    }
  }

  const durationMs = Date.now() - t0;
  // the forward's errors are logged after the write so their events carry the row's id
  const ids: { conversationId: string; requestId?: string } = {
    conversationId: identity.conversationId,
  };
  try {
    // 6. record, 7. turns; failures here are logged, never sent to the client
    // the user pair is the tracker's input, not the record's: its sha256 key would be masked as a secret and the text stored twice (memory Stage 1a)
    const recorded = { ...delta, user: undefined };
    const rec: RequestRecord = {
      identity,
      at: new Date(t0).toISOString(),
      endpoint,
      origin: "client",
      ...(side ? { purpose: "side" } : {}),
      requestedModel: body.model,
      servedModel: captured.servedModel,
      servedProvider: captured.servedProvider,
      stream: captured.stream,
      requestBody: body,
      responseBody: captured.responseBody,
      delta: {
        ...(ctx ? { ...recorded, context: { status: ctx.status, items: ctx.items } } : recorded),
        ...(dropped.length ? { thinkingDropped: dropped } : {}),
      },
      usage: captured.usage,
      costUsd: captured.costUsd,
      firstByteMs: captured.firstByteMs,
      durationMs,
      stopReason: captured.summary.stopReason,
      error: captured.error,
      switchedFrom,
      meta: {
        profile: matched?.name ?? null,
        identitySource: identity.source,
        routeSource: body.model === AUTO_ALIAS ? "alias" : resolved.source,
        providerKind: served.provider.kind,
        translated: captured.translated,
        parseFault: captured.parseFault?.code ?? null,
        droppedFields: captured.droppedFields,
        commonsMs,
        identityMs,
        routeMs,
        contextMs: ctx?.contextMs ?? null,
        embedMs: ctx?.embedMs ?? null,
        lostRace: ctx?.lostRace ?? false,
        uiMemory: !!chat && uiMemory(body, format),
        switchReason,
        shape: requestShape(body),
        outboundMasked: captured.outboundMasked ?? null,
        pii: scan?.pii ?? null,
        toolResultSecrets: scan?.toolResultSecrets ?? null,
        piiSkipped: scan?.skipped ?? null,
      },
    };
    deps.onRequest?.(captured.status, rec);
    try {
      const { requestId, seq, conversationId } = deps.store.write(rec);
      ids.requestId = requestId;
      if (ctx?.candidates.length) {
        try {
          deps.store.writeContextItems(requestId, ctx.candidates);
        } catch (e) {
          // evidence never costs the turn its tracking; the code is forced so the event says what failed
          log(
            {
              code: "record.context_items_failed",
              owner: "commons",
              retry: "never",
              message: e instanceof Error ? e.message : String(e),
            },
            ids,
          );
        }
      }
      if (
        endpoint !== "count_tokens" &&
        !captured.error &&
        delta.kind !== "side_call"
      )
        deps.turns.apply(conversationId, requestId, seq, delta, captured.summary);
      warnConversation(deps, conversationId);
    } catch (e) {
      log(typed(e, "record.turn_failed"), ids);
    }
    alertSecrets(deps, captured.secrets, ids);
    sensePassive({ config: deps.config, event: deps.event, log }, rec, captured.summary.text, format, ids); // guardrails, off the response path
    // a used discovered price joins this run's snapshot (C3), also for a catalog entry with no yaml price; an existing key never changes
    const price = deps.runId
      ? deps.catalog.price(served.model, served.providerName)
      : undefined;
    if (price) {
      try {
        addRunPrice(deps.store.db, deps.runId!, served.model, price); // the row's served_model, which cost.ts reads
      } catch (e) {
        log(
          {
            code: "record.price_failed",
            owner: "commons",
            retry: "never",
            message: e instanceof Error ? e.message : String(e),
          },
          ids,
        );
      }
    }
    // M7 §8: one event per attempt that did not answer, on the request's row (the cooldown itself happened in onAttempt)
    if (skipped)
      deps.event?.({
        kind: "fallback",
        code: "fallback.cooldown",
        ...ids,
        json: {
          from: skipped.model,
          to: resolved.model,
          status: null,
          retry_after: null,
          tier,
        },
      });
    for (const a of captured.attempts) {
      deps.event?.({
        kind: "fallback",
        code: `fallback.${a.reason}`,
        ...ids,
        json: {
          from: a.model,
          to: captured.servedModel,
          status: a.status,
          retry_after: a.retryAfter,
          tier,
          ...(a.message ? { message: a.message } : {}),
        },
      });
    }
    if (dropped.length) deps.event?.({ kind: "route", code: "thinking.dropped", owner: "commons", message: `${dropped.length} thinking block(s) reported by the API`, ...ids, json: { model: captured.servedModel, memory_changed: ctx?.blocksChanged ?? false, entries: dropped } });
    if (captured.error) log(captured.error, ids);
    if (captured.parseFault) log(captured.parseFault, ids);

  } finally {
    // the app's commons.done: exactly once after forward returned, whatever failed above
    if (app) {
      const fact = doneFact(identity.conversationId, ids.requestId ?? null, captured, durationMs, skipped && { from: skipped.model, to: resolved.model });
      if (fact.cost_usd === null && fact.request_id) fact.cost_usd = catalogCost(deps, fact.request_id);
      app.facts.done(fact);
    }
  }
}

/** A throw out of `handle`: logged, then the response ends (a 500 when nothing was sent yet). */
function failed(log: Log, res: ServerResponse, e: unknown): void {
  const err = typed(e, "server.internal");
  log(err);
  if (err.code === "client.aborted") return; // nobody is listening
  if (!res.headersSent)
    reply(res, "anthropic", 500, "internal_error", "unexpected failure");
  else res.end();
}

/** The app chat route's entry into the /v1 pipeline (G1): `handle` with `call`, errors handled as the gateway handles its own. */
export function appChat(deps: ServerDeps): AppChat {
  const log = deps.log ?? defaultLog;
  return (req, res, call) => handle(deps, log, req, res, call).catch((e) => failed(log, res, e));
}

/** The gateway: POST /v1/messages, /v1/messages/count_tokens, /v1/chat/completions; GET /health, /v1/models; each /v1 route also under /p/<provider>; /_commons/ when deps.dashboard is set; /tools when deps.tools is set. Not listening yet. */
export function createServer(deps: ServerDeps): Server {
  const log = deps.log ?? defaultLog;
  const server = createHttpServer((req, res) => {
    // read per request, so serve can attach the dashboard once it knows its port; every other path is the gateway, unchanged
    const url = req.url ?? "";
    const sub =
      deps.tools && url.startsWith(TOOLS_PREFIX)
        ? deps.tools
        : deps.dashboard && url.startsWith("/_commons")
          ? deps.dashboard
          : undefined;
    (sub
      ? sub
          .handle(req, res)
          .then((done) => (done ? undefined : handle(deps, log, req, res)))
      : handle(deps, log, req, res)
    ).catch((e) => failed(log, res, e));
  });
  // keep idle sockets open longer than a heavy tool round (~5 min) and client pools reuse them (aiohttp, Open WebUI: 15 s); Node's 5 s default cut a reused socket ("Server disconnected")
  server.keepAliveTimeout = 310_000;
  server.headersTimeout = 315_000; // must stay above keepAliveTimeout
  return server;
}
