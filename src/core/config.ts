import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import type { ToolTrim } from "./tool-trim.ts";
import { JEV_VERSIONS, LADDER_VERSIONS } from "./route-prompts.ts";

export type Tier = "fast" | "balanced" | "code" | "deep" | "long_context";
export type Price = {
  in?: number;
  out?: number;
  cache_read?: number;
  cache_write?: number;
};
export type Provider = {
  kind: "anthropic" | "openai";
  key?: string;
  url?: string;
  discover?: boolean;
  block?: string[];
  session_user?: boolean;
  strip_tools?: boolean;
}; // discover: fetch its model list (M6.5); default false. block: model-name prefixes refused on this provider. session_user: send the conversation as the OpenAI `user` (OpenClaw Stage B); default false. strip_tools: send no client tools or tool messages (OpenClaw Stage 0b); default false
export type Family = "chat" | "code" | "deep";
export type Rung = 1 | 2 | 3;
export type ModelEntry = {
  name: string;
  provider: string;
  tier: Tier;
  price?: Price;
  family?: Family;
  rung?: Rung;
}; // family + rung: ladder candidates (routing ladder §5.2); both or it is never one
export type MemoryConfig = {
  enabled: boolean; // default true
  quiet_minutes: number; // default 15 (M3)
  judge_model: string; // default: the first catalog model with tier fast; "" only when memory is disabled and none exists
  reflection_model: string; // same default (M3)
  embedding?: { provider: string; model: string }; // optional; the provider must be kind openai
  max_memories_per_pass: number; // default 5 (M3)
  inject_limit: number; // default 5
  inject_budget_bytes: number; // M7: bytes of memory items a conversation may carry; default 32768
  withheld_tools: string[]; // M7: tool names whose results reflection never sees; exact, case-sensitive; [] turns it off
  skip_projects?: string[]; // M10.5: projects whose conversations are never reflected (smokes, tests); always set by loadConfig
};
/** One outside MCP server (Streamable HTTP). Only `allow`ed tools are mounted, only to the `clients` profiles (default none). */
export type McpUpstreamServer = { url: string; token_env?: string; allow: string[]; clients: string[]; timeout_ms: number; max_chars: number; max_concurrency: number };
export type McpUpstreamConfig = { enabled: boolean; servers: Record<string, McpUpstreamServer> };
export type ToolsConfig = {
  reach: {
    enabled: boolean;
    command: string;
    url?: string; // the :8890 reach service; set: reach_read and reach_subtitle go through it, reach_search is not mounted
    timeout_s: number;
    max_chars: number;
    concurrency: number;
  };
  cookbook: { enabled: boolean; db: string; max_chars: number };
  scrape?: { enabled: boolean; url: string; timeout_ms: number; max_concurrency: number }; // geo_scrape / geo_compare: the scrape sidecar (deploy/chat-uis/scrape); optional so hand-built configs read as off
  web?: { enabled: boolean; searxng_url: string; extract_url: string; timeout_ms: number; max_chars: number; research?: { enabled: boolean } }; // search_web / fetch_url for the app chat (src/tools/web); research: research_search, needs routing.jev; optional so hand-built configs read as off
  documents?: { enabled: boolean; pdf_url?: string; file_max_bytes: number; files_max: number; full_text_chars: number; pdf_pages_max: number; unpacked_max_bytes: number }; // attach files in the app chat (src/app/documents, deploy/chat-uis/parse); optional so hand-built configs read as off
  mcp_upstream?: McpUpstreamConfig; // outside MCP servers mounted on /tools (docs/superpowers/specs/2026-12-20-mcp-upstream-client-design.md); optional so hand-built configs read as off
  mcp?: { enabled: boolean }; // /tools/mcp, the MCP endpoint (mcp-tool-server spec §5.2); optional so hand-built configs read as off
}; // M7.5: /tools, agent-reach subprocesses; chef §5.3: the cookbook corpus
export type GuardrailsConfig = {
  enabled: boolean;
  judge_model: string | null;
  allow_free_judge: boolean;
  models: string[];
  max_usd_per_scan: number;
  max_output_tokens: number;
  concurrency: number;
  data_dir: string;
}; // guardrails spec §6.2
export type Config = {
  port: number;
  data_dir: string;
  providers: Record<string, Provider>;
  models: ModelEntry[];
  aliases: Record<string, { pick?: Tier; model?: string }>;
  defaults: { anthropic?: string; openai?: string };
  memory: MemoryConfig;
  trajectory: {
    store_bodies: "full" | "delta" | "none";
    mask_secrets: boolean;
  };
  clients: Record<string, ClientProfile>; // default {}
  require_token: boolean; // default false (D4)
  agents?: Record<string, { url: string; token: string }>; // coding-agent adapters (C6, deploy/agents/claude-code); default {}
  timezone: string; // IANA; default the system zone
  listen_extra: string[]; // always []: a non-empty list is refused (Stage 0: a container reaches 127.0.0.1)
  dashboard: {
    thresholds: Record<string, number>;
    daily_spend_cap_usd: number;
    storage_warn_gb: number;
  };
  discovery: { refresh_hours: number }; // default 6 (M6.5)
  routing: RoutingConfig;
  tools: ToolsConfig; // default enabled false (M7.5 D2)
  backup?: BackupConfig; // M10.5: always set by loadConfig; absent means off
  spend?: SpendConfig; // M10.5: always set by loadConfig; optional so a hand-built config (tests) has no limit
  measure: MeasureConfig; // M10.6 §3.3
  guardrails?: GuardrailsConfig; // always set by loadConfig; optional so a hand-built config (tests) is off
  outbound?: OutboundConfig; // Outbound hardening Stage A: always set by loadConfig; optional so a hand-built config (tests) is off
};
/** What leaves for a provider (spec 2026-12-21-outbound-hardening-stage-a §3): secrets in user text masked, personal data only counted. */
export type OutboundConfig = { mask_secrets: boolean; pii_detect: boolean; pii_max_scan_chars: number };
/** Classifier defaults, shared by the schema and classify() for hand-built configs. Timeout: live 2026-11-17, deepseek-v4-flash via OpenRouter, short calls p50 2.3 s, p90 4.9 s. */
export const CLASSIFIER_DEFAULTS = {
  timeout_ms: 6000,
  max_chars: 4000,
} as const;

/**
 * M7 D2: `fallback` (default true) tries one other model of a `pick` alias's tier. Wave 3: one jittered retry first, then up to 2 hops; `non_stream_timeout_ms`. M11: smart routing of `commons-auto` chats.
 * The M11 fields are always set by loadConfig; optional so a hand-built config (tests) keeps today's routing (smart off).
 */
export type RoutingConfig = {
  fallback: boolean;
  smart?: boolean; // M11 §5.1: default true in loadConfig
  classifier?: string; // catalog model that sizes the first message
  classifier_timeout_ms?: number;
  classifier_max_chars?: number;
  baseline?: string; // savings are measured against this model; default: the model commons-auto's pick resolves to
  daily_cap_usd?: number | null; // over it, new routed chats bind fast
  min_confidence?: number; // M11 Amendment A §10.1: a `fast` answer below it binds balanced
  signals?: boolean; // M11 Amendment A §10.2: regenerate / correction turns trigger the one upgrade
  explore?: number; // share of new chats bound to another model of the tier, to gather per-model data
  explore_max_ratio?: number; // an explored model's in + out price is at most this multiple of the tier's first
  ladder?: boolean; // routing ladder §5.1: family + rung routing of commons-auto chats; default false
  lambda?: number; // §6.1: score = success − lambda × cost_usd per conversation; default 10
  judge_max_chars?: number; // §6.5: commons judge trims the transcript middle to this; default 6000
  read_agent_timeout_s?: number; // Commons App Stage 3: an @read run with no end after this long is failed (run record); default 900
  read_agent?: string; // OpenClaw Stage B1.5: commons-auto sends a message tagged @read (or naming /projects/) to this catalog model; unset = off
  jev?: JevConfig; // Jev router §4: Jev classifies ladder chats first; absent = the ladder classifier only
  tool_worker?: string; // catalog model used during mid-turn tool loops when that costs less than the bound model, caches included (src/routing/tool-worker.ts)
  max_tool_rounds?: number; // max tool rounds per user turn: the app chat is forced to answer, tool_worker offload ends; default 6
  fallback_retry?: boolean; // Wave 3: one jittered retry of the model itself before the fallback; schema default true, absent (a hand-built config) = off
  fallback_hops?: number; // Wave 3: 1 or 2 fallback models after the first; schema default 2, absent = 1 (M7)
  non_stream_timeout_ms?: number; // Wave 3: a non-stream upstream call with no complete answer by then is unreachable (fallback-class); default 120 s
  tool_result_max_chars?: number; // cuts every tool output, the same way in every turn, so the cached prefix holds; default 4000
  tool_trim?: ToolTrim | false; // old tool results of a long OpenAI-format conversation shrink (src/core/tool-trim.ts); schema default on, false or absent = off
  cache_cold_ms?: number; // Wave 1: a Jev ladder chat idle longer than this (previous request's end to now) is re-judged from scratch, down too; default 30 min
  ladder_prompt?: string; // prompt versions spec §4.4: the LADDER prompt version (src/core/route-prompts.ts); default v1
  prompt_ab?: { jev: string[] }; // prompt versions spec §4.4: Jev versions drawn per new chat; absent = v1 only
};

/** Jev router spec §4: TypeSafe's Jev judges family and complexity; the probability thresholds drive `jevRung`. */
export type JevConfig = {
  key: string;
  model: string;
  url: string;
  timeout_ms: number;
  max_chars: number;
  context_turns: number;
  context_chars: number;
  price_in_per_mtok: number;
  small_p: number;
  min_confidence: number;
  strong_p: number;
  opener_p: number;
  turn_checks: boolean;
  unclear_p?: number; // set → a first message also asks JEV_UNCLEAR, and code at or above it goes to rung 3
};
/** M10.6 §3.3: thresholds and paths of the measurement baseline; review_model null = the paid candidate review is off. */
export type MeasureConfig = {
  tool_result_warn_chars: number;
  search_tools: string[];
  baselines_dir: string;
  review_model: string | null;
  review_max_chars: number;
};
/** M10.5 §2.2: USD per local day over every request except dashboard actions; `false` in YAML (null here) turns a level off. */
/** M10.5 §4.2: serve writes one copy of commons.db a day into `dir` and keeps the newest `keep`; off when dir is null. */
export type BackupConfig = { dir: string | null; keep: number };
export type SpendConfig = { warn_usd: number | null; hard_usd: number | null; conversation_warn_usd?: number | null };
/** A client known by its token (M6 §6.1); project defaults to "personal" in chat mode (D3). */
export type ClientProfile = {
  token?: string; // absent only for clients.app (refused there), which /v1 can therefore never select
  mode: "chat" | "agent";
  project?: string;
  side_models: string[];
  session_header?: string;
  limits?: { daily_usd?: number; rpm?: number }; // row 11: this client's own caps, beside spend.hard_usd
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const TIERS = ["fast", "balanced", "code", "deep", "long_context"] as const;
const KINDS = ["anthropic", "openai"] as const;

/** A spend level in USD, or `false` to turn it off (YAML null means "the default" here, as everywhere in this file). */
const usdOrOff = z
  .union([z.number().nonnegative(), z.literal(false)])
  .transform((v) => (v === false ? null : v));

const schema = z
  .object({
    port: z.number().int().default(4000),
    data_dir: z.string().default("~/.commons"),
    providers: z.record(z.string(), 
      z.object({
        kind: z.enum(KINDS),
        key: z.string().optional(),
        url: z.string().optional(),
        discover: z.boolean().default(false),
        block: z.array(z.string().min(1)).optional(),
        session_user: z.boolean().default(false),
        strip_tools: z.boolean().default(false),
      }),
      { error: "Required" }, // zod 4 words a missing record as "expected record"; keep the plain one
    ),
    models: z
      .array(
        z.object({
          name: z.string(),
          provider: z.string(),
          tier: z.enum(TIERS),
          family: z.enum(["chat", "code", "deep"]).optional(),
          rung: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
          price: z
            .object({
              in: z.number(),
              out: z.number(),
              cache_read: z.number(),
              cache_write: z.number(),
            })
            .partial()
            .optional(),
        }),
      )
      .default([]),
    aliases: z
      .record(z.string(),
        z
          .object({
            pick: z.enum(TIERS).optional(),
            model: z.string().optional(),
          })
          .refine((a) => a.pick || a.model, "needs pick or model")
          .refine((a) => !(a.pick && a.model), "pick or model, not both"),
      )
      .prefault({}),
    defaults: z
      .object({
        anthropic: z.string().optional(),
        openai: z.string().optional(),
      })
      .prefault({}),
    memory: z
      .object({
        enabled: z.boolean().optional(), // default in superRefine: on unless no judge model can be found
        quiet_minutes: z.number().int().positive().default(15),
        judge_model: z.string().optional(),
        reflection_model: z.string().optional(),
        embedding: z
          .object({ provider: z.string(), model: z.string() })
          .optional(),
        max_memories_per_pass: z.number().int().positive().default(5),
        inject_limit: z.number().int().positive().default(5),
        inject_budget_bytes: z.number().int().positive().default(32768),
        skip_projects: z.array(z.string()).default([]),
        withheld_tools: z
          .array(z.string())
          .default([
            "search_web",
            "research_search",
            "web_search_local",
            "fetch_url",
            "web_search",
            "webSearch",
            "WebSearch",
            "WebFetch",
            "reach_read",
            "reach_search",
            "reach_subtitle",
            "dish_lookup",
            "pantry_match",
            "cookbook_read",
            "geo_scrape",
            "geo_compare",
          ]),
      })
      .prefault({}),
    trajectory: z
      .object({
        store_bodies: z.enum(["full", "delta", "none"]).default("full"),
        mask_secrets: z.boolean().default(true),
      })
      .prefault({}),
    clients: z
      .record(z.string(),
        z
          .object({
            token: z.string().optional(), // only clients.app (Commons App, reached through the dashboard session) omits it, and must
            mode: z.enum(["chat", "agent"]).default("agent"),
            project: z.string().optional(),
            side_models: z.array(z.string()).default([]),
            session_header: z
              .string()
              .transform((h) => h.toLowerCase())
              .optional(), // node:http lower-cases header names
            limits: z
              .object({
                daily_usd: z.number().nonnegative().optional(),
                rpm: z.number().int().positive().optional(),
              })
              .optional(),
          })
          .transform((p) =>
            p.mode === "chat" ? { ...p, project: p.project ?? "personal" } : p,
          ),
      )
      .superRefine((clients, ctx) => {
        for (const [name, p] of Object.entries(clients))
          if (name !== "app" && p.token === undefined)
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, "token"], message: "required (only clients.app may omit it)" });
          else if (name === "app" && p.token !== undefined)
            // the app profile is reached only through the dashboard session: a token would let a /v1 request select it
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name, "token"], message: "not allowed: the Commons App is reached through the dashboard session, so /v1 can never select clients.app" });
      })
      .prefault({}),
    require_token: z.boolean().default(false),
    agents: z
      .record(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), z.object({ url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/?$/, "must be http://127.0.0.1:<port>"), token: z.string() }).strict())
      .default({}),
    timezone: z
      .string()
      .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    listen_extra: z
      .array(z.string())
      .max(
        0,
        "not supported: a container reaches 127.0.0.1 via host.docker.internal; see README",
      )
      .default([]),
    dashboard: z
      .object({
        thresholds: z.record(z.string(), z.number()).prefault({}),
        daily_spend_cap_usd: z.number().nonnegative().default(1),
        storage_warn_gb: z.number().positive().default(10),
      })
      .prefault({}),
    spend: z
      .object({ warn_usd: usdOrOff.default(1), hard_usd: usdOrOff.default(3), conversation_warn_usd: usdOrOff.default(1) })
      .refine(
        (s) =>
          s.hard_usd === null ||
          s.warn_usd === null ||
          s.hard_usd >= s.warn_usd,
        { message: "must be at least spend.warn_usd", path: ["hard_usd"] },
      )
      .prefault({}),
    backup: z
      .object({
        dir: z
          .string()
          .min(1)
          .optional()
          .transform((d) => d ?? null),
        keep: z.number().int().min(1).default(7),
      })
      .prefault({}),
    measure: z
      .object({
        tool_result_warn_chars: z.number().int().min(1000).default(30000),
        search_tools: z.array(z.string().min(1)).default(["search_web", "research_search", "web_search_local", "geo_scrape", "geo_compare"]),
        baselines_dir: z.string().min(1).default("docs/notes/baselines"),
        review_model: z
          .string()
          .optional()
          .transform((m) => m ?? null),
        review_max_chars: z.number().int().min(1000).default(12000),
      })
      .prefault({}),
    discovery: z
      .object({ refresh_hours: z.number().min(0.1).default(6) })
      .prefault({}),
    routing: z
      .object({
        fallback: z.boolean().default(true),
        smart: z.boolean().default(true),
        classifier: z.string().min(1).optional(), // default in superRefine: the first catalog fast model that is not :free
        classifier_timeout_ms: z
          .number()
          .int()
          .min(100)
          .default(CLASSIFIER_DEFAULTS.timeout_ms),
        classifier_max_chars: z
          .number()
          .int()
          .min(200)
          .default(CLASSIFIER_DEFAULTS.max_chars),
        baseline: z.string().min(1).optional(),
        daily_cap_usd: z.number().nonnegative().nullable().default(null),
        min_confidence: z.number().min(0).max(1).default(0.7),
        signals: z.boolean().default(true),
        explore: z.number().min(0).max(1).default(0.2),
        explore_max_ratio: z.number().min(1).default(5),
        ladder: z.boolean().default(false),
        lambda: z.number().nonnegative().default(10),
        judge_max_chars: z.number().int().min(500).default(6000),
        read_agent: z.string().min(1).optional(),
        read_agent_timeout_s: z.number().int().min(30).optional(),
        tool_worker: z.string().min(1).optional(),
        max_tool_rounds: z.number().int().min(1).default(6),
        tool_result_max_chars: z.number().int().min(500).default(4000),
        tool_trim: z
          .union([z.literal(false), z.object({ over_chars: z.number().int().min(10_000).default(400_000), keep_rounds: z.number().int().min(1).default(10), keep_chars: z.number().int().min(100).default(300) })])
          .default({ over_chars: 400_000, keep_rounds: 10, keep_chars: 300 }),
        non_stream_timeout_ms: z.number().int().min(1000).default(120_000),
        fallback_retry: z.boolean().default(true),
        fallback_hops: z.number().int().min(1).max(2).default(2),
        cache_cold_ms: z.number().int().min(0).default(30 * 60 * 1000),
        jev: z
          .object({
            key: z.string(), // "" only from an unset $NAME in a read-only command: checked in loadConfig
            model: z.string().min(1).default("jev-1.14.0"),
            url: z
              .string()
              .url()
              .default("https://api.typesafe.ai/v1/systemone"),
            timeout_ms: z.number().int().min(100).default(1000),
            max_chars: z.number().int().min(50).default(6000),
            context_turns: z.number().int().min(0).default(4),
            context_chars: z.number().int().min(50).default(400),
            price_in_per_mtok: z.number().nonnegative().default(0.042),
            small_p: z.number().min(0).max(1).default(0.6),
            min_confidence: z.number().min(0).max(1).default(0.5),
            strong_p: z.number().min(0).max(1).default(0.5),
            opener_p: z.number().min(0).max(1).default(0.7),
            turn_checks: z.boolean().default(true),
            unclear_p: z.number().min(0).max(1).optional(),
          })
          .optional(),
        ladder_prompt: z.string().refine((v) => v in LADDER_VERSIONS, { error: (i) => `unknown LADDER prompt version ${String(i.input)} (src/core/route-prompts.ts)` }).default("v1"),
        prompt_ab: z
          .object({
            jev: z
              .array(z.string().refine((v) => v in JEV_VERSIONS, { error: (i) => `unknown Jev prompt version ${String(i.input)} (src/core/route-prompts.ts)` }))
              .min(2)
              .max(4)
              .refine((a) => new Set(a).size === a.length, { message: "versions must be distinct" }),
          })
          .optional(),
      })
      .prefault({}),
    tools: z
      .object({
        reach: z
          .object({
            enabled: z.boolean().default(false),
            command: z.string().min(1).default("agent-reach"),
            url: z.string().url().regex(/^https?:\/\//, "must be http or https").optional(),
            timeout_s: z.number().int().min(1).default(60),
            max_chars: z.number().int().min(100).default(20000),
            concurrency: z.number().int().min(1).max(32).default(4),
          })
          .prefault({}),
        cookbook: z
          .object({
            enabled: z.boolean().default(false),
            db: z.string().min(1).default("~/commons-data/cookbook.db"),
            max_chars: z.number().int().min(100).default(20000),
          })
          .prefault({}),
        scrape: z
          .object({
            enabled: z.boolean().default(false),
            url: z.string().url().default("http://127.0.0.1:8891"),
            timeout_ms: z.number().int().min(1000).default(25000),
            max_concurrency: z.number().int().min(1).max(8).default(2),
          })
          .prefault({}),
        web: z
          .object({
            enabled: z.boolean().default(false),
            searxng_url: z.string().url().default("http://127.0.0.1:8888"),
            extract_url: z.string().url().default("http://127.0.0.1:8889"),
            timeout_ms: z.number().int().min(1000).default(15000),
            max_chars: z.number().int().min(100).default(12000),
            research: z.object({ enabled: z.boolean().default(false) }).prefault({}),
          })
          .prefault({}),
        documents: z
          .object({
            enabled: z.boolean().default(true),
            pdf_url: z.string().url().optional(),
            file_max_bytes: z.number().int().min(1000).default(10_000_000),
            files_max: z.number().int().min(1).max(10).default(3),
            full_text_chars: z.number().int().min(1000).default(50_000),
            pdf_pages_max: z.number().int().min(1).default(300),
            unpacked_max_bytes: z.number().int().min(1000).default(20_000_000),
          })
          .prefault({}),
        mcp: z.object({ enabled: z.boolean().default(false) }).prefault({}),
        mcp_upstream: z
          .object({
            enabled: z.boolean().default(false),
            servers: z
              .record(
                z.string().regex(/^[a-z0-9-]+$/, "lower-case letters, digits and - only (the tool name is <server>__<tool>)"),
                z.object({
                  url: z.string().url().regex(/^https?:\/\//, "must be http or https"),
                  token_env: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "the NAME of an environment variable (read at call time), never the token itself").optional(), // bare name: a "$NAME" would be expanded to the secret at load
                  allow: z.array(z.string().regex(/^[A-Za-z0-9_.-]+$/)).default([]),
                  clients: z.array(z.string().min(1)).default([]),
                  timeout_ms: z.number().int().min(1000).default(15000),
                  max_chars: z.number().int().min(100).default(8000),
                  max_concurrency: z.number().int().min(1).max(8).default(2),
                }),
              )
              .prefault({}),
          })
          .prefault({}),
      })
      .prefault({}),
    guardrails: z
      .object({
        enabled: z.boolean().default(false),
        judge_model: z.string().min(1).nullable().default(null),
        allow_free_judge: z.boolean().default(false),
        models: z.array(z.string().min(1)).default([]),
        max_usd_per_scan: z.number().positive().default(2),
        max_output_tokens: z.number().int().positive().default(300),
        concurrency: z.number().int().min(1).max(8).default(2),
        data_dir: z.string().min(1).default("~/.commons/guardrails"),
      })
      .prefault({}),
    outbound: z
      .object({
        mask_secrets: z.boolean().default(true),
        pii_detect: z.boolean().default(true),
        pii_max_scan_chars: z.number().int().positive().default(100000),
      })
      .prefault({}),
  })
  .superRefine((c, ctx) => {
    const bad = (path: (string | number)[], name: string) =>
      ctx.addIssue({
        code: "custom",
        path,
        message: `${name} is not a provider`,
      });
    if (c.tools.web.research.enabled && !c.routing.jev) ctx.addIssue({ code: "custom", path: ["tools", "web", "research"], message: "needs routing.jev" });
    c.models.forEach(
      (m, i) =>
        m.provider in c.providers || bad(["models", i, "provider"], m.provider),
    );
    c.models.forEach((m, i) => {
      const prefix = c.providers[m.provider]?.block?.find((b) =>
        m.name.startsWith(b),
      );
      if (prefix)
        ctx.addIssue({
          code: "custom",
          path: ["models", i, "name"],
          message: `${m.name} is blocked on ${m.provider} (block: ${prefix})`,
        });
      if ((m.family === undefined) !== (m.rung === undefined))
        ctx.addIssue({
          code: "custom",
          path: ["models", i],
          message: `model ${m.name}: family and rung go together`,
        });
    });
    for (const [kind, name] of Object.entries(c.defaults))
      if (name && !(name in c.providers)) bad(["defaults", kind], name);
    for (const [name, a] of Object.entries(c.aliases))
      if (a.model && !c.models.some((m) => m.name === a.model))
        ctx.addIssue({
          code: "custom",
          path: ["aliases", name],
          message: `no catalog model named ${a.model}`,
        });
    if (
      c.measure.review_model &&
      !c.models.some((m) => m.name === c.measure.review_model)
    )
      ctx.addIssue({
        code: "custom",
        path: ["measure", "review_model"],
        message: `no catalog model named ${c.measure.review_model}`,
      });
    if (
      c.routing.tool_worker &&
      !c.models.some((m) => m.name === c.routing.tool_worker)
    )
      ctx.addIssue({
        code: "custom",
        path: ["routing", "tool_worker"],
        message: `no catalog model named ${c.routing.tool_worker}`,
      });
    const { memory } = c;
    const fast = c.models.find((m) => m.tier === "fast")?.name;
    for (const field of ["judge_model", "reflection_model"] as const) {
      const name = memory[field];
      if (name && !c.models.some((m) => m.name === name))
        ctx.addIssue({
          code: "custom",
          path: ["memory", field],
          message: `no catalog model named ${name}`,
        });
    }
    // An M1 config with no fast model and no memory block still loads, with memory off; only an explicit `enabled: true` is an error.
    memory.enabled ??= !!(fast || memory.judge_model);
    if (!memory.judge_model && memory.enabled && !fast)
      ctx.addIssue({
        code: "custom",
        path: ["memory", "judge_model"],
        message: "no catalog model with tier fast; set it or disable memory",
      });
    memory.judge_model ??= fast ?? "";
    // Wave 2: no OpenRouter-only default; a :free model 429s under classifier load, so only when it is the sole fast one. None: rules decide.
    c.routing.classifier ??= c.models.find((m) => m.tier === "fast" && !m.name.endsWith(":free"))?.name ?? fast;
    memory.reflection_model ??= fast ?? memory.judge_model;
    try {
      new Intl.DateTimeFormat("en", { timeZone: c.timezone });
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["timezone"],
        message: `${c.timezone} is not an IANA time zone`,
      });
    }
    const e = memory.embedding?.provider;
    if (e && !(e in c.providers)) bad(["memory", "embedding", "provider"], e);
    else if (e && c.providers[e]!.kind !== "openai")
      ctx.addIssue({
        code: "custom",
        path: ["memory", "embedding", "provider"],
        message: `${e} is not kind openai`,
      });
  });

const dotted = (path: PropertyKey[]) =>
  path
    .map((p, i) => (typeof p === "number" ? `[${p}]` : i ? `.${String(p)}` : String(p)))
    .join("");

/** Replaces $NAME in every string with env[NAME]; drops nulls so zod defaults apply to empty yaml sections. */
function expand(
  v: unknown,
  env: NodeJS.ProcessEnv,
  path: string,
  allowMissing: boolean,
): unknown {
  if (v == null) return undefined;
  if (typeof v === "string")
    return v.replace(/\$([A-Za-z_]\w*)/g, (_, name: string) => {
      const value = env[name];
      if (!value && !allowMissing)
        throw new ConfigError(`${path}: $${name} is not set`);
      return value ?? "";
    });
  if (Array.isArray(v))
    return v.map((x, i) => expand(x, env, `${path}[${i}]`, allowMissing));
  if (typeof v === "object")
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        expand(x, env, path ? `${path}.${k}` : k, allowMissing),
      ]),
    );
  return v;
}

/** `~` or `~/…` is the home folder (data_dir, backup.dir). */
const home = (p: string) =>
  p === "~" || /^~[\\/]/.test(p) ? join(homedir(), p.slice(2)) : p;

/** `allowMissingKeys` leaves an unset `$NAME` as "" (read-only commands that never call a provider). */
export function loadConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { allowMissingKeys?: boolean } = {},
): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError(`no ${basename(path)} in ${dirname(resolve(path))}: run \`npx commons init\``);
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    throw new ConfigError(`commons.yaml: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new ConfigError("commons.yaml: top level must be a mapping");
  const result = schema.safeParse(
    expand(raw, env, "", opts.allowMissingKeys === true),
  );
  if (!result.success)
    throw new ConfigError(
      result.error.issues
        .map((i) => `${dotted(i.path)}: ${i.message}`)
        .join("\n"),
    );
  const config = result.data as unknown as Config; // superRefine filled memory.judge_model and reflection_model
  for (const kind of KINDS)
    config.defaults[kind] ??= Object.keys(config.providers).find(
      (n) => config.providers[n].kind === kind,
    );
  config.data_dir = home(config.data_dir);
  if (config.backup?.dir) config.backup.dir = home(config.backup.dir);
  config.tools.cookbook.db = home(config.tools.cookbook.db);
  config.guardrails!.data_dir = home(config.guardrails!.data_dir);
  // a relative baselines_dir is the config file's folder, so `serve` and the CLI find the same files from any cwd
  config.measure.baselines_dir = resolve(
    dirname(resolve(path)),
    home(config.measure.baselines_dir),
  );
  // the masker replaces every literal occurrence of a token, so a short one ("chat") would mask ordinary words; "" only from an unset $NAME in a read-only command
  for (const [name, p] of Object.entries(config.clients))
    if (p.token !== undefined && p.token.length < 16 && !(opts.allowMissingKeys && p.token === ""))
      throw new ConfigError(
        `clients.${name}.token: must be at least 16 characters`,
      );
  for (const [name, a] of Object.entries(config.agents ?? {}))
    if (a.token.length < 16 && !(opts.allowMissingKeys && a.token === ""))
      throw new ConfigError(`agents.${name}.token: must be at least 16 characters`);
  if (config.routing.jev?.key === "" && !opts.allowMissingKeys)
    throw new ConfigError("routing.jev.key: must not be empty");
  return config;
}

/** First run: no provider has a key. The default yaml's keyless Ollama line is written for everyone, so a local provider alone does not count (the app's Skip covers it). */
export const setupNeeded = (config: Config): boolean => !Object.values(config.providers).some((p) => p.key);

/** The provider keys the first-run dialog can save, by the default yaml's provider name. */
export const SETUP_KEYS = { openrouter: "OPENROUTER_API_KEY", anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" } as const;

/** `.env` fills only unset variables: a variable set in the shell wins. No file, nothing. */
export function loadDotEnv(path: string, env: NodeJS.ProcessEnv = process.env): void {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const [k, v] of Object.entries(parseEnv(text))) env[k] ??= v;
}

/** Sets `name=value` in the .env file (replaces its line, else appends), owner-only. The caller checks the value is one token. */
export function writeEnvKey(path: string, name: string, value: string): void {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // no .env yet
  }
  const line = new RegExp(`^${name}=.*$`, "m");
  text = line.test(text) ? text.replace(line, () => `${name}=${value}`) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${name}=${value}\n`;
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600); // mode applies only when the file is created
}

/** The spec §8 example with `embedding` commented out; a provider, its models, its default line and the memory model lines are commented out unless its key is in env. */
export function defaultConfigText(env: NodeJS.ProcessEnv): string {
  const off = (v: string) => (env[v] ? "" : "# ");
  const an = off("ANTHROPIC_API_KEY"),
    oa = off("OPENAI_API_KEY"),
    or = off("OPENROUTER_API_KEY");
  const fast = !an || !or; // the catalog has a fast model only through these two providers
  return `port: 4000
data_dir: ~/.commons

providers:
  ${an}anthropic:  { kind: anthropic, key: $ANTHROPIC_API_KEY }
  ${oa}openai:     { kind: openai,    key: $OPENAI_API_KEY }
  ${or}openrouter: { kind: openai,    key: $OPENROUTER_API_KEY, url: https://openrouter.ai/api/v1, discover: true }
  ollama:     { kind: openai,    url: http://localhost:11434/v1 }
  # openclaw: { kind: openai, key: $OPENCLAW_GATEWAY_TOKEN, url: http://127.0.0.1:18789/v1, session_user: true, strip_tools: true }   # OpenClaw's gateway (deploy/agents/openclaw): one agent session per chat; the chat UI's tools never reach the agent

models:
  ${an}- { name: claude-sonnet-5,    provider: anthropic,  tier: balanced, price: { in: 2,  out: 10, cache_read: 0.2, cache_write: 2.5 } }
  ${an}- { name: claude-haiku-4-5,   provider: anthropic,  tier: fast,     price: { in: 1,  out: 5,  cache_read: 0.1, cache_write: 1.25 } }
  ${oa}- { name: gpt-6-astra,        provider: openai,     tier: deep,     price: { in: 10, out: 50, cache_read: 1 } }
  ${or}- { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
  - { name: qwen3-coder,        provider: ollama,     tier: code,     price: { in: 0, out: 0 } }
  # - { name: openclaw/read, provider: openclaw, tier: long_context, price: { in: 0, out: 0 } }   # long_context: no route tier or alias picks it; the real cost is on the agent's own calls
  # add family: chat|code|deep and rung: 1|2|3 to a model to make it a routing.ladder candidate

aliases:
  commons-auto: { pick: balanced }      # first catalog model with that tier

defaults:                               # where an uncatalogued model name is passed through
  ${an}anthropic: anthropic
  ${or}openai: openrouter

memory:
  enabled: ${fast ? "true" : "false                   # needs a catalog model with tier fast"}
  quiet_minutes: 15
  ${an}reflection_model: claude-haiku-4-5    # any catalog name; defaults to the first \`fast\` model
  ${an}judge_model: claude-haiku-4-5
  # embedding: { provider: openai, model: text-embedding-3-small }   # optional; without it, keyword search
  max_memories_per_pass: 5
  inject_limit: 5
  inject_budget_bytes: 32768   # bytes of memory items across one conversation; a turn over it gets no new memories
  withheld_tools: [search_web, research_search, web_search_local, fetch_url, web_search, webSearch, WebSearch, WebFetch, reach_read, reach_search, reach_subtitle, dish_lookup, pantry_match, cookbook_read, geo_scrape, geo_compare]   # results reflection never reads; exact names; [] to turn off
  skip_projects: []            # projects never reflected (smokes, tests), e.g. [model-trial]

spend:                    # USD per local day over every request except dashboard actions
  warn_usd: 1             # one spend.warn event a day and a red Overview line; false = off
  hard_usd: 3             # new requests refused (403 spend_cap) until "Allow more today" or tomorrow; false = no limit
  conversation_warn_usd: 1   # one spend.conversation_warn event the first time a conversation's reported cost passes this; warns only; false = off
                          # per client: clients.<name>.limits: { daily_usd: 1, rpm: 20 } (403 client_spend_cap, 429 client_rate_limit)

backup:
  # dir: ~/commons-backups/db   # serve writes commons-<day>.db here daily; off while unset
  keep: 7

measure:
  tool_result_warn_chars: 30000   # a tool result longer than this is flagged on the Tools page and in the Inbox
  search_tools: [search_web, research_search, web_search_local, geo_scrape, geo_compare]      # tool names counted as searches per turn
  baselines_dir: docs/notes/baselines   # where commons baseline writes its snapshot files; relative to this file
  # review_model: claude-sonnet-5       # catalog model for the optional paid benchmark review; off while unset
  review_max_chars: 12000

trajectory:
  store_bodies: full      # full | delta (only what each request added) | none (no conversation text on disk; memory cannot learn from chats)
  mask_secrets: true

routing:
  fallback: true          # a tier alias (pick:) retries once, then tries up to 2 other models of the tier on 429, 5xx or no connection
  fallback_retry: true    # one quick retry of the same model (300-800 ms, or a Retry-After up to 1 s) before the fallback
  fallback_hops: 2        # how many other models of the tier to try after it (1 or 2), always before the first byte
  smart: true             # commons-auto chats (mode: chat) pick a tier from the first message; false = always the alias's pick
  # classifier: deepseek/deepseek-v4-flash   # small model that sizes the first message (default: the first fast catalog model not :free); rules decide when it fails
  classifier_timeout_ms: 6000   # the first message of a chat waits at most this long for the classifier
  classifier_max_chars: 4000
  # baseline: z-ai/glm-5.3    # savings are measured against this model; default: what commons-auto's pick resolves to
  # read_agent: openclaw/read   # commons-auto sends a message tagged @read (or naming /projects/) to OpenClaw's read agent; never the write agent
  # read_agent_timeout_s: 900   # the app chat marks an @read run with no end after this long as failed (default 900)
  max_tool_rounds: 6            # app chat: max tool rounds per turn before forcing the answer; also ends tool_worker offload
  tool_result_max_chars: 4000   # a longer tool result is cut to this, the same way in every turn, so the prompt cache holds
  tool_trim: { over_chars: 400000, keep_rounds: 10, keep_chars: 300 }   # OpenAI-format requests over ~100k tokens: tool results older than the last 10 assistant turns shrink to 300 chars; false = off
  non_stream_timeout_ms: 120000 # a non-stream upstream call with no complete answer by then counts as unreachable (retry, then fallback)
  cache_cold_ms: 1800000        # with jev: a chat idle this long (provider prompt cache cold) is re-judged and may move down
  daily_cap_usd: null     # USD a day; over it new routed chats bind fast (nothing is blocked)
  min_confidence: 0.7     # a "fast" answer below this confidence binds balanced instead
  signals: true           # a regenerate or "that's wrong" turn upgrades the chat once
  explore: 0.2            # share of new chats sent to another model of the tier, to compare models; 0 = off
  explore_max_ratio: 5    # an explored model costs at most 5x the tier's first (in + out per million tokens)
  ladder: false           # true routes commons-auto chats by family + complexity rung (models need family and rung)
  lambda: 10              # ladder table score = success - lambda x cost_usd per conversation
  judge_max_chars: 6000   # commons judge trims the middle of a transcript to this
  # jev:                    # Jev (TypeSafe) classifies ladder chats first, then the classifier above, then the rules; absent = off
  #   key: $TYPESAFE_API_KEY
  #   model: jev-1.14.0     # pinned; the answering model is logged per call
  #   url: https://api.typesafe.ai/v1/systemone
  #   timeout_ms: 1000      # then the ladder classifier, then the rules
  #   max_chars: 6000       # newest message sent to Jev
  #   context_turns: 4      # earlier user/assistant messages sent with a later turn
  #   context_chars: 400    # per earlier message
  #   price_in_per_mtok: 0.042   # output is free
  #   small_p: 0.6          # rung 1 when P(level 1) + P(level 2) >= this ...
  #   min_confidence: 0.5   # ... and the complexity confidence is at least this (else rung 2)
  #   strong_p: 0.5         # rung 3 only when P(level 5) >= this and cheap_fails >= 0.6 (else rung 2); small is checked first
  #   unclear_p: 0.38       # off unless set: a first code message Jev calls underspecified goes to rung 3 (measured 2026-12-29, Python tasks only)
  #   opener_p: 0.7         # first message: opener >= this binds a provisional chat/1
  #   turn_checks: true     # judge every new person turn of a bound chat
  # ladder_prompt: v1       # the LADDER prompt version (src/core/route-prompts.ts, docs/routing-prompts/)
  # prompt_ab:              # a live A/B of Jev prompt versions: each new chat draws one and keeps it; absent = v1 only
  #   jev: [v1, v2]

tools:
  reach:
    enabled: false          # true mounts /tools; needs agent-reach on PATH (uv tool install …; agent-reach setup)
    command: agent-reach    # or a full path
    # url: http://127.0.0.1:8890   # read through the Open WebUI reach service instead of the agent-reach command: reach_read and reach_subtitle only, no reach_search
    timeout_s: 60
    max_chars: 20000        # per item text in a response
    concurrency: 4
  cookbook:
    enabled: false          # true mounts the chef tools on /tools; build the file first (docs/modules/cookbook.md)
    db: ~/commons-data/cookbook.db
    max_chars: 20000        # cookbook_read page text
  scrape:
    enabled: false          # true mounts geo_scrape and geo_compare; needs the scrape sidecar (deploy/chat-uis/scrape, docs/modules/tools.md)
    url: http://127.0.0.1:8891
    timeout_ms: 25000
    max_concurrency: 2
  web:
    enabled: false          # true gives the Commons App chat search_web and fetch_url (its Search toggle); needs searxng and extract (deploy/chat-uis, docs/modules/chat-tools.md)
    searxng_url: http://127.0.0.1:8888
    extract_url: http://127.0.0.1:8889
    timeout_ms: 15000
    max_chars: 12000        # one tool result as the model reads it
    research:
      enabled: false        # true: the app chat's Search uses research_search (one call, Jev ranks and filters); needs routing.jev
  documents:
    enabled: true           # attach PDF, docx, txt, md, csv, json and html files in the Commons App chat
    # pdf_url: http://127.0.0.1:8892   # the parse service (deploy/chat-uis/parse); without it a PDF is refused, other files still work
    file_max_bytes: 10000000
    files_max: 3            # files per message
    full_text_chars: 50000  # a longer text is refused as too long
    pdf_pages_max: 300
    unpacked_max_bytes: 20000000   # a docx that unpacks past this is refused (zip bomb)
  mcp:
    enabled: false          # true serves MCP at /tools/mcp (Streamable HTTP, same client tokens); mounts nothing by itself
  mcp_upstream:
    enabled: false          # true connects OUT to the MCP servers below (Streamable HTTP only) and mounts their allowed tools
    servers: {}             # name: { url: http://127.0.0.1:9000/mcp, token_env: NAME, allow: [tool], clients: [profile], timeout_ms: 15000, max_chars: 8000, max_concurrency: 2 }; clients default [] = nobody sees it

guardrails:                 # only enabled is read today; the other keys wait for the scan stages
  enabled: false            # passive sensor on new client requests
  judge_model: null         # e.g. an Ollama model name in the catalog; null = layer one only
  allow_free_judge: false
  models: []                # tier A scan list; [] = every catalog model the user's formats can reach
  max_usd_per_scan: 2       # the scan stops before the call that would pass it
  max_output_tokens: 300
  concurrency: 2
  data_dir: ~/.commons/guardrails

outbound:
  mask_secrets: true        # secrets (keys, tokens, passwords, private keys ...) leave as SECRET_<12 hex>, tool results included; the value is put back in the answer before the client gets it
  pii_detect: true          # count personal data (Israeli ID with a keyword, phone, email, card, IBAN) in new text; nothing is changed or stored, only kinds and counts
  pii_max_scan_chars: 100000  # a body with more new text than this is not scanned

# Coding agents (deploy/agents/claude-code, contract C6): the Commons App sends coding tasks to an adapter on this machine.
# agents:
#   claude-code: { url: http://127.0.0.1:4020, token: $COMMONS_AGENT_TOKEN }   # 16+ characters; the same value the adapter reads
`;
}
