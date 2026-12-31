import type { Catalog, Format, Resolved } from "./catalog.ts";
import type { Provider } from "../core/config.ts";
import type { RecordStore, RequestRecord, TypedError, Usage } from "../store/record.ts";
import { toOpenAIRequest } from "../translate/openai.ts";
import { priceRequests, type PricedRow } from "./cost.ts";
import type { Outbound } from "../gateway/forward.ts";
import { scanOwn, type Scan } from "../safety/pii.ts";
import { maskOutbound } from "../safety/redact.ts";
import { hideSecrets } from "../safety/secret-markers.ts";

export type OwnCallDeps = {
  catalog: Catalog; store: RecordStore; conversationId: string; log: (e: TypedError) => void; reflectionRunId?: string;
  outbound?: Outbound; // Outbound hardening Stage A: absent = off (a hand-built deps in a test)
  purposePrefix?: string; // M6: "dashboard." on a dashboard action's calls, so the daily spend cap counts them (dashboard-api.md §3)
};
export type Completion = { text: string; usage: Usage; model: string; ms: number; costUsd: number | null; servedProvider: string; toolCalls?: number; stopReason?: string | null };
/** send's answer also names the row it wrote (an eval arm hides exactly that row); a thrown failure carries it as `requestId` too. */
export type Sent = Completion & { requestId?: string };
/** Conversation row for own calls not tied to a client conversation; the first write creates it with client "commons". */
export const COMMONS_CONVERSATION = "cv_commons";

type Obj = Record<string, any>;
type Call = {
  endpoint: RequestRecord["endpoint"];
  purpose: string;
  url: string;
  provider: Provider;
  providerName: string;
  requested: string;
  served: string;
  body: Obj;
  timeoutMs: number;
  signal?: AbortSignal;
  compareGroup?: string;
  scope?: "client" | "own"; // a replayed client body (send) is "client": hideSecrets, and the stored answer keeps the markers; Commons's own prompts and embedding input are "own" (default): maskOutbound
  check: (body: Obj) => boolean; // false: a 2xx without the expected shape, recorded as upstream.bad_response
};
type Outcome = { body: unknown; usage: Usage; error: TypedError | null; ms: number; costUsd: number | null; servedProvider: string; requestId?: string; stopReason?: string | null };

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const nullUsage = (): Usage => ({ input: null, output: null, cache_read: null, cache_write: null });

/** POSTs JSON to the provider with the configured key, parses the answer, and writes the request row either way. */
async function call(deps: OwnCallDeps, c: Call): Promise<Outcome> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const { kind, key } = c.provider;
  if (kind === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (key) headers["x-api-key"] = key;
  } else if (key) headers.authorization = `Bearer ${key}`;
  const timeout = AbortSignal.timeout(c.timeoutMs);
  const signal = c.signal ? AbortSignal.any([c.signal, timeout]) : timeout;
  // forward's rule: OpenRouter reports the real cost only when asked
  const masked = deps.outbound?.maskSecrets ? (c.scope === "client" ? hideSecrets : maskOutbound)(c.body, deps.outbound.ownSecrets) : null;
  const outBody = (masked?.body ?? c.body) as Obj;
  // the detect-only sensor reads the body as given, off this path; the row write below waits for it (long settled by then)
  const scan: Promise<Scan | null> | undefined = deps.outbound?.piiDetect
    ? new Promise((done) => setImmediate(() => { try { done(scanOwn(c.body, deps.outbound!.piiMaxChars)); } catch { done(null); } }))
    : undefined;
  const sent = c.provider.url?.includes("openrouter.ai") ? { ...outBody, usage: { ...outBody.usage, include: true } } : outBody;
  const at = new Date().toISOString();
  const t0 = Date.now();
  const out: Outcome = { body: null, usage: nullUsage(), error: null, ms: 0, costUsd: null, servedProvider: c.providerName };
  let stopReason: string | null = null;
  try {
    const res = await fetch(c.url, { method: "POST", headers, body: JSON.stringify(sent), signal });
    const text = await res.text();
    let body: Obj | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      out.body = text;
    }
    if (body) out.body = body;
    if (!res.ok) out.error = { code: `upstream.http_${res.status}`, owner: "provider", retry: res.status === 429 || res.status >= 500 ? "backoff" : "never", status: res.status };
    else if (!body || typeof body !== "object") out.error = { code: "upstream.bad_response", owner: "provider", retry: "unknown", message: `not a JSON object: ${text.slice(0, 80)}` };
    else if (!c.check(body)) out.error = { code: "upstream.bad_response", owner: "provider", retry: "never", message: "answer without the expected content" };
    else {
      const u: Obj = body.usage ?? {};
      out.usage.input = num(u.input_tokens) ?? num(u.prompt_tokens);
      out.usage.output = num(u.output_tokens) ?? num(u.completion_tokens);
      out.usage.cache_read = num(u.cache_read_input_tokens) ?? num(u.prompt_tokens_details?.cached_tokens);
      out.usage.cache_write = num(u.cache_creation_input_tokens) ?? num(u.prompt_tokens_details?.cache_write_tokens);
      out.costUsd = num(u.cost);
      if (typeof body.provider === "string") out.servedProvider = body.provider;
      stopReason = typeof body.stop_reason === "string" ? body.stop_reason : typeof body.choices?.[0]?.finish_reason === "string" ? body.choices[0].finish_reason : null;
    }
  } catch (e) {
    out.error = c.signal?.aborted
      ? { code: "commons.aborted", owner: "commons", retry: "never" }
      : (e as Error).name === "TimeoutError"
        ? { code: "upstream.timeout", owner: "provider", retry: "backoff" }
        : { code: "upstream.unreachable", owner: "provider", retry: "backoff", message: e instanceof Error ? e.message : String(e) };
  }
  out.ms = Date.now() - t0;
  if (out.error) out.usage = nullUsage();
  // memory A2: an embedding with no reported cost gets the catalog price, through the same priceRequests the cost views read (cost_usd was NULL on every embedding row)
  if (!out.error && out.costUsd === null && c.endpoint === "embeddings") {
    const row = { endpoint: c.endpoint, served_model: c.served, origin: "commons", purpose: c.purpose, cost_usd: null, seq: 0, response_json: null, provider_kind: kind, price_json: null,
      usage_input: out.usage.input, usage_output: out.usage.output, cache_read: out.usage.cache_read, cache_write: out.usage.cache_write } as unknown as PricedRow;
    const line = priceRequests([row], deps.catalog).lines[0];
    if (line && !line.unknown) out.costUsd = line.computed;
  }
  // the upstream call already happened (and was paid for): a failed row write is logged, never thrown, so embed's null-on-failure contract holds
  const seen = await scan;
  try {
    out.requestId = deps.store.write({
      identity: { conversationId: deps.conversationId, conversationKey: "commons", client: "commons" },
      at,
      endpoint: c.endpoint,
      origin: "commons",
      purpose: (deps.purposePrefix ?? "") + c.purpose,
      requestedModel: c.requested,
      servedModel: c.served,
      servedProvider: out.servedProvider,
      stream: false,
      requestBody: sent,
      responseBody: out.body,
      delta: { kind: "side_call" },
      usage: out.usage,
      costUsd: out.costUsd,
      firstByteMs: null,
      durationMs: out.ms,
      stopReason,
      error: out.error,
      compareGroup: c.compareGroup,
      meta: { providerKind: kind, reflectionRunId: deps.reflectionRunId ?? null, outboundMasked: masked ? masked.count : null, pii: seen?.pii ?? null, piiSkipped: seen?.skipped ?? null },
    }).requestId;
  } catch (e) {
    deps.log({ code: "record.write_failed", owner: "commons", retry: "unknown", message: e instanceof Error ? e.message : String(e) });
  }
  return { ...out, stopReason };
}

type Run = { requested: string; body: Obj; purpose: string; timeoutMs: number; signal?: AbortSignal; compareGroup?: string; scope?: "client" | "own" };

/** Posts a built body to the resolved provider in its own format and returns the text; throws the TypedError fields on any failure. */
async function run(deps: OwnCallDeps, r: Resolved, req: Run): Promise<Sent> {
  const anthropic = r.provider.kind === "anthropic";
  const { url } = r.provider;
  const out = await call(deps, {
    endpoint: anthropic ? "messages" : "chat_completions",
    purpose: req.purpose,
    url: anthropic ? `${url ?? "https://api.anthropic.com"}/v1/messages` : `${url ?? "https://api.openai.com/v1"}/chat/completions`,
    provider: r.provider,
    providerName: r.providerName,
    requested: req.requested,
    served: r.model,
    body: req.body,
    timeoutMs: req.timeoutMs,
    signal: req.signal,
    compareGroup: req.compareGroup,
    scope: req.scope,
    check: (b) => (anthropic ? Array.isArray(b.content) : Array.isArray(b.choices)),
  });
  if (out.error) throw Object.assign(new Error(out.error.message ?? out.error.code), out.error, { requestId: out.requestId });
  const body = out.body as Obj;
  const text: string = anthropic
    ? (Array.isArray(body.content) ? body.content : []).filter((b: Obj) => b.type === "text").map((b: Obj) => b.text ?? "").join("")
    : typeof body.choices?.[0]?.message?.content === "string" ? body.choices[0].message.content : "";
  const toolCalls: number = anthropic
    ? (Array.isArray(body.content) ? body.content : []).filter((b: Obj) => b.type === "tool_use").length
    : Array.isArray(body.choices?.[0]?.message?.tool_calls) ? body.choices[0].message.tool_calls.length : 0;
  return { text, usage: out.usage, model: r.model, ms: out.ms, costUsd: out.costUsd, servedProvider: out.servedProvider, requestId: out.requestId, toolCalls, stopReason: out.stopReason };
}

// shortcut: reasoning "off" is sent only to OpenRouter (its unified `reasoning` field); add a provider's own switch when a classifier runs elsewhere
const temperatureOf = (t: number | undefined): Obj => (t === undefined ? {} : { temperature: t });
function reasoningOff(r: Resolved, reasoning: "off" | undefined): Obj {
  return reasoning === "off" && r.provider.url?.includes("openrouter.ai") ? { reasoning: { effort: "none" } } : {};
}

/** One non-streamed completion on a catalog model; `system: ""` sends no system prompt. Throws an Error carrying the TypedError fields on any failure; a row is written either way. */
export async function complete(
  deps: OwnCallDeps,
  req: { model: string; system: string; user: string; maxTokens: number; temperature?: number; purpose: "judge" | "route_judge" | "reflection" | "compare" | "route" | "benchmark.review" | "title" | "wizard.propose"; timeoutMs: number; signal?: AbortSignal; compareGroup?: string; reasoning?: "off" },
): Promise<Sent> {
  const r = deps.catalog.resolve(req.model, "anthropic"); // the format only matters for passthrough names; memory models are catalog names
  const user = { role: "user", content: req.user };
  const body =
    r.provider.kind === "anthropic"
      ? { model: r.model, max_tokens: req.maxTokens, ...temperatureOf(req.temperature), ...(req.system ? { system: req.system } : {}), messages: [user] }
      : { model: r.model, max_tokens: req.maxTokens, ...temperatureOf(req.temperature), messages: req.system ? [{ role: "system", content: req.system }, user] : [user], ...reasoningOff(r, req.reasoning) };
  return run(deps, r, { requested: req.model, body, purpose: req.purpose, timeoutMs: req.timeoutMs, signal: req.signal, compareGroup: req.compareGroup });
}

/**
 * Replays a client-format body on one model (compare). An Anthropic body to an openai-kind model is translated first (the row stores the
 * translated body as sent); an OpenAI body to an anthropic-kind model throws commons.format_mismatch before any call and writes no row (D1 = A).
 */
export async function send(
  deps: OwnCallDeps,
  req: { model: string; format: Format; body: Record<string, unknown>; purpose: "compare" | "eval"; timeoutMs: number; compareGroup?: string },
): Promise<Sent> {
  const r = deps.catalog.resolve(req.model, req.format);
  if (req.format === "openai" && r.provider.kind === "anthropic") {
    const message = `${req.model} is served by an anthropic provider; OpenAI bodies are not translated`;
    throw Object.assign(new Error(message), { code: "commons.format_mismatch", owner: "commons", retry: "never", message } satisfies TypedError);
  }
  const { stream, stream_options, ...body } = r.provider.kind === req.format ? req.body : toOpenAIRequest(req.body);
  return run(deps, r, { requested: req.model, body: { ...body, model: r.model }, purpose: req.purpose, timeoutMs: req.timeoutMs, compareGroup: req.compareGroup, scope: "client" });
}

/** One embedding from an OpenAI-compatible provider. Null on any failure (logged as commons.embed_failed); null without a call when the provider is not configured. */
export async function embed(deps: OwnCallDeps, req: { provider: string; model: string; text: string; timeoutMs: number }): Promise<Float32Array | null> {
  const fail = (cause: TypedError) => {
    // `cause`: the failed call's code; the events row keeps it in json, and the embed_failing sensor names the most common one (memory Stage 1c)
    const line = { code: "commons.embed_failed", owner: "commons" as const, retry: cause.retry, message: `${req.provider}: ${cause.message ?? cause.code}`, cause: cause.code };
    deps.log(line);
    return null;
  };
  const provider = deps.catalog.provider(req.provider);
  if (!provider) return fail({ code: "config.no_provider", owner: "commons", retry: "never", message: "not a configured provider" });
  const out = await call(deps, {
    endpoint: "embeddings",
    purpose: "embedding",
    url: `${provider.url ?? "https://api.openai.com/v1"}/embeddings`,
    provider,
    providerName: req.provider,
    requested: req.model,
    served: req.model,
    body: { model: req.model, input: req.text },
    timeoutMs: req.timeoutMs,
    check: (b) => Array.isArray(b.data?.[0]?.embedding) && b.data[0].embedding.length > 0 && b.data[0].embedding.every((x: unknown) => typeof x === "number"),
  });
  if (out.error) return fail(out.error);
  return Float32Array.from((out.body as Obj).data[0].embedding);
}
