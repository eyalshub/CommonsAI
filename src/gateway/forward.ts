import type { Format, Resolved } from "../models/catalog.ts";
import { reasonOf, type Attempt } from "./fallback.ts";
import { scanRequest, type Scan } from "../safety/pii.ts";
import { redactCount, type SecretKind } from "../safety/redact.ts";
import { hideSecrets, MarkerChanged, revealAnswer } from "../safety/secret-markers.ts";
import type { TypedError, Usage } from "../store/record.ts";
import { sseEvents } from "./sse.ts";
import { toAnthropicError, toAnthropicMessage } from "../translate/anthropic.ts";
import { hasCacheControl, toOpenAIRequest } from "../translate/openai.ts";
import { anthropicStream } from "../translate/stream.ts";
import type { ResponseSummary } from "../store/turns.ts";

/** Outbound hardening Stage A: what leaves for a provider. Absent on a request = off (hand-built requests in tests). */
export type Outbound = { maskSecrets: boolean; piiDetect: boolean; piiMaxChars: number; ownSecrets: readonly string[] };

export type UpstreamRequest = {
  resolved: Resolved;
  format: Format;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  signal: AbortSignal;
  effort?: "low"; // the app chat: reasoning effort, sent to OpenRouter only
  session?: string; // the conversation id; sent as the OpenAI `user` when the provider has session_user (OpenClaw Stage B)
  endpoint?: "messages" | "count_tokens"; // anthropic only; default messages
  fallback?: Resolved[]; // M7, Wave 3: up to 2 hops, each tried in order when the one before fails before its first byte (429, 5xx, no connection); never after
  retry?: boolean; // Wave 3: one jittered retry of `resolved` itself (retryDelay) before the first hop
  onAttempt?: (a: Attempt) => void; // M7: called as soon as an attempt is classified as failed for good, before the next hop runs (the server cools the model here)
  headersTimeoutMs?: number; // default HEADERS_TIMEOUT_MS; tests set it short
  nonStreamTimeoutMs?: number; // Wave 3: default NON_STREAM_TIMEOUT_MS; the whole non-stream answer, headers and body
  outbound?: Outbound;
  memoryBlocks?: boolean; // the body carries stored memory blocks, which may render differently than when a thinking block was produced
};

/** A stream request with no response headers by then is aborted as upstream.unreachable (a fallback-class failure). */
export const HEADERS_TIMEOUT_MS = 60_000;
/** Wave 3: a non-stream request with no complete answer by then is aborted as upstream.unreachable. Its headers wait for the whole answer, so longer than HEADERS_TIMEOUT_MS. */
export const NON_STREAM_TIMEOUT_MS = 120_000;
/** Wave 3: at most this many fallback hops after `resolved`. */
export const MAX_HOPS = 2;

export type Captured = {
  status: number;
  stream: boolean;
  summary: ResponseSummary;
  usage: Usage;
  costUsd: number | null;
  servedModel: string; // the model of the attempt that answered
  servedProvider: string;
  attempts: Attempt[]; // the failed first attempt, when the fallback ran
  retryAfter: string | null; // the answering attempt's Retry-After header (M7 review: a failed fallback model is cooled by it)
  firstByteMs: number | null;
  responseBody: unknown | null;
  error: TypedError | null;
  parseFault: TypedError | null; // a frame Commons could not assemble; the caller logs it, the row is not an error
  translated: boolean; // an Anthropic client on an OpenAI-kind provider
  droppedFields: string[]; // what translation dropped, both directions (toOpenAIRequest, toAnthropicMessage, anthropicStream)
  outboundMasked?: number | null; // occurrences hidden in the body the answering attempt sent; null/absent = masking off
  secrets?: ReadonlyMap<string, SecretKind>; // the distinct secrets hidden, by marker (never a value); absent = masking off
  piiScan?: Promise<Scan | null>; // the detect-only sensor on the client body (never rejects; null = it failed); absent = off
};

export type Sink = { writeHead(status: number, headers: Record<string, string>): void; write(chunk: Uint8Array): void; end(): void };
type Obj = Record<string, any>;

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const nullUsage = (): Usage => ({ input: null, output: null, cache_read: null, cache_write: null });
const parseArgs = (s: string): unknown => { try { return JSON.parse(s); } catch { return s; } };
/** An Anthropic client on an OpenAI-kind provider (D1 = A: the only direction translated). */
const translating = (req: UpstreamRequest): boolean => req.format === "anthropic" && req.resolved.provider.kind === "openai";

/** What prepareBody hid: occurrences, marker → value for the way back, and the distinct secrets by kind. */
type Sent = { masked: number; markers?: ReadonlyMap<string, string>; found?: ReadonlyMap<string, SecretKind> };

/** Claude models that check a thinking block against everything before it (preserved thinking). */
const PRESERVED = /^claude-(fable-5-[12]|mythos-5-[12]|opus-5-[56]|sonnet-5-[56]|haiku-5-5)(?!\d)/;
const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const isThinking = (b: unknown) => ["thinking", "redacted_thinking"].includes((b as Obj | null)?.type);
const messagesOf = (body: Obj): Obj[] => (Array.isArray(body.messages) ? body.messages : []);

/** Whether this attempt asks the API to drop, not refuse, thinking blocks whose prefix a re-rendered memory block changed. */
function bindsThinking(req: UpstreamRequest): boolean {
  const type = (req.body.thinking as Obj | undefined)?.type;
  return !!req.memoryBlocks && req.resolved.provider.kind === "anthropic" && PRESERVED.test(req.resolved.model) && (type === undefined || type === "adaptive") &&
    messagesOf(req.body).some((m) => Array.isArray(m.content) && m.content.some(isThinking));
}

/** For a replay (compare, eval): no thinking block, and no assistant message left empty. */
export function withoutThinking(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;
  const messages = messagesOf(body).flatMap((m) => {
    if (!Array.isArray(m.content)) return [m];
    const content = m.content.filter((b: unknown) => !isThinking(b));
    return content.length ? [{ ...m, content }] : [];
  });
  return { ...body, messages };
}

/** What the API says it dropped, or let through although its prefix changed (`input_transformations`, sent with the binding beta). */
export function thinkingDrops(responseBody: unknown): { type: string; path: string; reason: string }[] {
  const list = (responseBody as Obj | null)?.input_transformations;
  return Array.isArray(list) ? list : [];
}

/** A request whose prefix another one will repeat: it offers tools, or it is past its first answer. */
const comesBack = (body: Obj): boolean => (Array.isArray(body.tools) && body.tools.length > 0) || messagesOf(body).some((m) => m.role === "assistant");

/** The body as sent upstream: translated when the formats differ (what was dropped goes to `dropped`), then the plan's allowed edits only; the input is not touched. */
export function prepareBody(req: UpstreamRequest, dropped?: string[], sent?: Sent): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(translating(req) ? toOpenAIRequest(req.body, dropped) : req.body), model: req.resolved.model };
  const { kind, url } = req.resolved.provider;
  if (kind === "openai" && out.stream === true) out.stream_options = { ...(out.stream_options as Obj), include_usage: true };
  if (url?.includes("openrouter.ai")) {
    out.usage = { ...(out.usage as Obj), include: true };
    // one chat, one provider: a prompt cache lives at the provider that wrote it, and OpenRouter keeps a session there from its first request on
    if (req.session) out.session_id ??= req.session;
    // Claude caches only when asked; a first message with no tools may have no second one to read what it wrote
    if (req.resolved.model.startsWith("anthropic/") && comesBack(out) && !hasCacheControl(out)) out.cache_control = { type: "ephemeral" };
  }
  // Claude does not think unless asked, so "low" there would turn thinking on; every other model gets less of what it does by default
  if (req.effort && url?.includes("openrouter.ai") && !req.resolved.model.startsWith("anthropic/")) out.reasoning ??= { effort: req.effort };
  if (req.resolved.provider.session_user && req.session) out.user = req.session; // one OpenClaw session per chat; replaces a client-wide `user`
  if (req.resolved.provider.strip_tools) stripTools(out); // a chat UI's tools would run on the host, outside the agent's sandbox (OpenClaw Stage 0b)
  // shortcut: OpenAI's gpt-6 family rejects max_tokens, and tools while reasoning is on (chat completions); widen the prefix when a new family does the same.
  // gpt-6.1-sol and gpt-6-astra also reject "none", so they cannot take tools here at all (2026-11-19): that needs /v1/responses.
  if (kind === "openai" && req.resolved.model.startsWith("gpt-6")) {
    if (out.max_tokens !== undefined && out.max_completion_tokens === undefined) { out.max_completion_tokens = out.max_tokens; delete out.max_tokens; }
    if (Array.isArray(out.tools) && out.tools.length && out.reasoning_effort === undefined) out.reasoning_effort = "none";
    // it also rejects any temperature but the default 1 (7 commons-auto 400s, 2026-12-16): drop it and say so.
    if (out.temperature !== undefined && out.temperature !== 1) { delete out.temperature; dropped?.push("temperature"); }
  }
  if (bindsThinking(req)) {
    const thinking = (out.thinking ?? { type: "adaptive" }) as Obj;
    out.thinking = { ...thinking, block_binding: { prefix_mismatch_behavior: "drop_block", ...thinking.block_binding } }; // the client's own choice wins
  }
  if (!req.outbound?.maskSecrets) return out;
  const h = hideSecrets(out, req.outbound.ownSecrets); // tool results too: `attempt` puts the values back in the answer; the body shape is the one just built
  if (sent) Object.assign(sent, { masked: h.count, markers: h.markers, found: h.found });
  return h.body;
}

/** The sensor on the client's own body (by reference: prepareBody copies, nothing mutates it), off the response path; never rejects. */
function startScan(req: UpstreamRequest): Promise<Scan | null> {
  const o = req.outbound!;
  return new Promise((done) =>
    setImmediate(() => {
      try { done(scanRequest(req.body, { maxChars: o.piiMaxChars, countSecrets: (t) => redactCount(t, o.ownSecrets).count })); } catch { done(null); }
    }),
  );
}

const TOOL_KEYS = ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"];

/** OpenAI shape, on prepareBody's copy: no tool keys, no tool/function messages, assistant messages without tool calls; a new messages array. */
function stripTools(out: Obj) {
  for (const k of TOOL_KEYS) delete out[k];
  if (!Array.isArray(out.messages)) return;
  out.messages = (out.messages as Obj[]).flatMap((m) => {
    if (m.role === "tool" || m.role === "function") return [];
    if (m.role !== "assistant" || (m.tool_calls === undefined && m.function_call === undefined)) return [m];
    const { tool_calls: _calls, function_call: _call, ...rest } = m;
    const c = rest.content;
    return (typeof c === "string" && c !== "") || (Array.isArray(c) && c.length) ? [rest] : [];
  });
}

function upstreamUrl(req: UpstreamRequest): string {
  const { kind, url } = req.resolved.provider;
  if (kind === "anthropic") return `${url ?? "https://api.anthropic.com"}/v1/messages${req.endpoint === "count_tokens" ? "/count_tokens" : ""}`;
  return `${url ?? "https://api.openai.com/v1"}/chat/completions`;
}

/** Outbound headers: the inbound credential is dropped here and never seen again. */
function upstreamHeaders(req: UpstreamRequest): Record<string, string> {
  const { kind, key } = req.resolved.provider;
  const h: Record<string, string> = { "content-type": req.headers["content-type"] ?? "application/json", accept: req.headers.accept ?? "*/*" };
  if (kind === "anthropic") {
    h["anthropic-version"] = req.headers["anthropic-version"] ?? "2023-06-01";
    const beta = req.headers["anthropic-beta"];
    const betas = bindsThinking(req) && !beta?.includes(BINDING_BETA) ? [beta, BINDING_BETA].filter(Boolean).join(",") : beta;
    if (betas) h["anthropic-beta"] = betas;
    if (key) h["x-api-key"] = key;
  } else if (key) h.authorization = `Bearer ${key}`;
  return h;
}

/** Usage from an Anthropic `usage` object or an OpenAI one; fields absent stay as they were. */
function fillUsage(u: Usage, raw: Obj | undefined) {
  if (!raw) return;
  u.input = num(raw.input_tokens) ?? num(raw.prompt_tokens) ?? u.input;
  u.output = num(raw.output_tokens) ?? num(raw.completion_tokens) ?? u.output;
  u.cache_write = num(raw.cache_creation_input_tokens) ?? num(raw.prompt_tokens_details?.cache_write_tokens) ?? u.cache_write; // the second is OpenRouter's, inside prompt_tokens
  u.cache_read = num(raw.cache_read_input_tokens) ?? num(raw.prompt_tokens_details?.cached_tokens) ?? u.cache_read;
  // Wave 3: shown only; already inside output (completion_tokens), never priced again
  const reasoning = num(raw.completion_tokens_details?.reasoning_tokens) ?? num(raw.output_tokens_details?.reasoning_tokens);
  if (reasoning !== null) u.reasoning = reasoning;
}

/** Summary of a complete (non-stream shaped) body of either format. */
function summarize(body: Obj, kind: Format): ResponseSummary {
  if (kind === "anthropic") {
    const content: Obj[] = Array.isArray(body.content) ? body.content : [];
    return {
      text: content.filter((b) => b.type === "text").map((b) => b.text ?? "").join(""),
      toolCalls: content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, arguments: b.input })),
      stopReason: typeof body.stop_reason === "string" ? body.stop_reason : null,
    };
  }
  const choice: Obj = body.choices?.[0] ?? {};
  const msg: Obj = choice.message ?? {};
  return {
    text: typeof msg.content === "string" ? msg.content : "",
    toolCalls: (msg.tool_calls ?? []).map((t: Obj) => ({ id: t.id, name: t.function?.name, arguments: parseArgs(t.function?.arguments ?? "") })),
    stopReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

/** Assembles a stream into the non-stream body shape. `done` is true once the terminal frame was seen. */
function assembler(kind: Format) {
  const usage = nullUsage();
  let done = false;
  let cost: number | null = null;
  let provider: string | null = null;
  if (kind === "anthropic") {
    const body: Obj = { content: [] };
    const partial: string[] = [];
    return {
      usage, body, get done() { return done; }, get cost() { return cost; }, get provider() { return provider; },
      feed(ev: Obj | "[DONE]") {
        if (ev === "[DONE]") return;
        switch (ev.type) {
          case "message_start":
            Object.assign(body, ev.message, { content: [] });
            fillUsage(usage, ev.message?.usage);
            if (typeof ev.message?.provider === "string") provider = ev.message.provider; // OpenRouter puts it here only (D5 capture)
            break;
          case "content_block_start": body.content[ev.index] = { ...ev.content_block }; partial[ev.index] = ""; break;
          case "content_block_delta":
            if (ev.delta?.type === "text_delta") body.content[ev.index].text += ev.delta.text;
            else if (ev.delta?.type === "input_json_delta") partial[ev.index] += ev.delta.partial_json;
            break;
          case "content_block_stop": if (body.content[ev.index]?.type === "tool_use" && partial[ev.index]) body.content[ev.index].input = parseArgs(partial[ev.index]); break;
          case "message_delta": Object.assign(body, ev.delta); Object.assign((body.usage ??= {}), ev.usage); fillUsage(usage, ev.usage); cost = num(ev.usage?.cost) ?? cost; break;
          case "message_stop": done = true; break;
        }
      },
    };
  }
  const message: Obj = { role: "assistant", content: null };
  const body: Obj = { object: "chat.completion", choices: [{ index: 0, message, finish_reason: null }] };
  return {
    usage, body, get done() { return done; }, get cost() { return cost; }, get provider() { return provider; },
    feed(ev: Obj | "[DONE]") {
      if (ev === "[DONE]") { done = true; return; }
      const { choices, usage: u, ...rest } = ev;
      Object.assign(body, rest, { object: "chat.completion" });
      if (typeof rest.provider === "string") provider = rest.provider;
      if (u) { fillUsage(usage, u); cost = num(u.cost) ?? cost; body.usage = u; }
      const delta: Obj = choices?.[0]?.delta ?? {};
      if (typeof delta.content === "string") message.content = (message.content ?? "") + delta.content;
      for (const t of delta.tool_calls ?? []) {
        const calls: Obj[] = (message.tool_calls ??= []);
        const cur = (calls[t.index] ??= { id: t.id, type: "function", function: { name: "", arguments: "" } });
        if (t.id) cur.id = t.id;
        if (t.function?.name) cur.function.name = t.function.name;
        cur.function.arguments += t.function?.arguments ?? "";
      }
      if (choices?.[0]?.finish_reason) body.choices[0].finish_reason = choices[0].finish_reason;
    },
  };
}

/**
 * One upstream call for `req.resolved`, the response streamed to `sink`. A first attempt that fails before its first byte (reasonOf ≠ null,
 * client not aborted) is drained; with `req.retry` the same model is asked once more after `retryDelay` (skipped for a Retry-After over 1 s),
 * then each `req.fallback` hop (at most MAX_HOPS) in order. The client is headed only by the attempt that answers or by the last one.
 */
export async function forward(req: UpstreamRequest, sink: Sink): Promise<Captured> {
  const t0 = Date.now();
  const chain = [req.resolved, ...(req.fallback ?? []).slice(0, MAX_HOPS)];
  const attempts: Attempt[] = [];
  const piiScan = req.outbound?.piiDetect ? startScan(req) : undefined; // once per request, not per hop
  for (let i = 0; ; i++) {
    const hop = { ...req, resolved: chain[i]! };
    const more = i < chain.length - 1;
    let got = await attempt(hop, sink, t0, more || (i === 0 && req.retry === true));
    if (i === 0 && req.retry && "reason" in got && got.reason !== "payment_required") { // a 402 does not pass in a second
      const wait = retryDelay(got.retryAfter);
      if (wait !== null) {
        attempts.push(got); // not cooled: a transient failure the retry fixes must not bench the model
        await sleep(wait, req.signal);
        got = await attempt(hop, sink, t0, more);
      }
    }
    if ("reason" in got) {
      req.onAttempt?.(got);
      attempts.push(got);
      continue;
    }
    got.attempts = attempts;
    if (piiScan) got.piiScan = piiScan;
    // M7 review: the last model's own fallback-class failure cools it too; it stays the request's error and is never one more call
    const code = got.error?.code;
    const reason = code === "upstream.unreachable" ? "unreachable" : code === "client.aborted" ? null : reasonOf(got.status, false);
    if (reason && attempts.length) req.onAttempt?.({ model: hop.resolved.model, provider: hop.resolved.providerName, reason, status: reason === "unreachable" ? null : got.status, retryAfter: got.retryAfter, ms: Date.now() - t0 });
    return got;
  }
}

/** The provider's own words from an error body (`error.message`, else the text), at most 300 chars; the record masks it. */
export function errorMessage(text: string): string | undefined {
  let m: unknown = text;
  try { const e = JSON.parse(text)?.error; m = typeof e === "string" ? e : e?.message ?? text; } catch { /* not JSON: the text itself */ }
  return typeof m === "string" && m.trim() ? m.trim().slice(0, 300) : undefined;
}

/** The error body of a response about to be dropped, read for at most 1 s; undefined when it does not come. */
async function peekError(res: Response): Promise<string | undefined> {
  const text = await Promise.race([res.text().catch(() => ""), new Promise<string>((done) => setTimeout(() => done(""), 1000).unref())]);
  return errorMessage(text);
}

/** Wave 3: the pause before the one retry: 300–800 ms jittered, or a Retry-After of at most 1 s; null (no retry) for a longer one. */
export function retryDelay(retryAfter: string | null, random = Math.random, now = Date.now()): number | null {
  const jitter = 300 + random() * 500;
  if (retryAfter === null) return jitter;
  const t = retryAfter.trim();
  const s = /^\d+(\.\d+)?$/.test(t) ? Number(t) : (Date.parse(t) - now) / 1000; // an HTTP date; one already past → ≤ 0 → jitter; garbage → NaN → no retry
  if (s > 1) return null;
  return Number.isNaN(s) ? null : Math.max(jitter, s * 1000);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
  });

/** The call for `req.resolved`; with `mayFallBack`, a fallback-class failure returns the Attempt instead of answering the client. */
async function attempt(req: UpstreamRequest, sink: Sink, t0: number, mayFallBack: boolean): Promise<Captured | Attempt> {
  const kind = req.resolved.provider.kind;
  const stream = req.body.stream === true;
  const translated = translating(req);
  const clientModel = req.body.model as string;
  const cap: Captured = {
    status: 0, stream, summary: { text: "", toolCalls: [], stopReason: null }, usage: nullUsage(), costUsd: null,
    servedModel: req.resolved.model, servedProvider: req.resolved.providerName, attempts: [], retryAfter: null, firstByteMs: null, responseBody: null, error: null, parseFault: null,
    translated, droppedFields: [],
  };
  const failed = (status: number | null, retryAfter: string | null, message?: string): Attempt =>
    ({ model: req.resolved.model, provider: req.resolved.providerName, reason: reasonOf(status, status === null)!, status, retryAfter, ms: Date.now() - t0, ...(message ? { message } : {}) });
  let headed = false;
  const head = (status: number, headers: Record<string, string>) => { headed = true; sink.writeHead(status, headers); };
  const fault = () => { cap.parseFault ??= { code: "commons.parse_failed", owner: "commons", retry: "never" }; };
  const aborted = (): TypedError | null => (req.signal.aborted ? { code: "client.aborted", owner: "client", retry: "never" } : null);
  // a stream that sends no headers in time is a hung provider: abort it as unreachable, so the fallback runs. A non-stream call's headers
  // wait for the whole answer (a long reasoning reply is legitimately slow), so it gets the longer NON_STREAM_TIMEOUT_MS for headers and body (Wave 3).
  const hung = new AbortController();
  const limitMs = stream ? (req.headersTimeoutMs ?? HEADERS_TIMEOUT_MS) : (req.nonStreamTimeoutMs ?? NON_STREAM_TIMEOUT_MS);
  const timer = setTimeout(() => hung.abort(), limitMs);
  try {
    const sent: Sent = { masked: 0 };
    const payload = JSON.stringify(prepareBody(req, cap.droppedFields, sent));
    if (req.outbound?.maskSecrets) {
      cap.outboundMasked = sent.masked;
      cap.secrets = sent.found;
    }
    // set only when something was hidden: every other answer passes byte for byte. `cap` keeps the markers, so no value is recorded from the answer
    const reveal = sent.markers?.size && req.endpoint !== "count_tokens" ? revealAnswer(sent.markers, kind) : null;
    const stopped = (e: MarkerChanged): TypedError => ({ code: "outbound.marker_changed", owner: "commons", retry: "never", message: e.message });
    const errorJson = (e: TypedError) => (req.format === "anthropic" ? { type: "error", error: { type: "api_error", message: e.message } } : { error: { type: e.code, code: e.code, message: e.message } });
    const res = await fetch(upstreamUrl(req), { method: "POST", headers: upstreamHeaders(req), body: payload, signal: AbortSignal.any([req.signal, hung.signal]) })
      .finally(() => { if (stream) clearTimeout(timer); });
    cap.status = res.status;
    cap.retryAfter = res.headers.get("retry-after");
    if (mayFallBack && reasonOf(res.status, false) && !aborted()) {
      // the failed body is never sent; a 402's is read (1 s at most) so the event says why (balance cap or key limit); the rest is cancelled, not awaited
      const message = res.status === 402 ? await peekError(res) : undefined;
      res.body?.cancel().catch(() => undefined);
      return failed(res.status, res.headers.get("retry-after"), message);
    }
    const outHeaders: Record<string, string> = {};
    for (const name of ["content-type", "retry-after", "request-id", "x-request-id"]) { const v = res.headers.get(name); if (v) outHeaders[name] = v; }
    const isSse = stream && res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream");
    cap.stream = isSse; // "received as a stream"
    const rewritten = translated || (reveal !== null && res.ok); // the client gets our bytes, not the provider's
    if (!rewritten || isSse) head(res.status, outHeaders); // a rewritten JSON answer is headed once its body is known
    // passthrough: every byte goes to the sink first, the same bytes are then parsed; rewritten: the client gets its bytes below
    const tapped = (res.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, ctrl) { cap.firstByteMs ??= Date.now() - t0; if (!rewritten) sink.write(chunk); ctrl.enqueue(chunk); } }),
    );
    if (isSse) {
      const a = assembler(kind);
      let streamError: Obj | null = null; // a provider's own `{ "error": {...} }` frame inside a 2xx stream
      const out = translated ? anthropicStream(clientModel, cap.droppedFields) : null;
      try {
        for await (const ev of sseEvents(tapped)) {
          // a frame the assembler cannot take is a Commons fault, never a reason to stop draining the client's bytes
          let data: Obj | "[DONE]";
          try { data = ev.data === "[DONE]" ? "[DONE]" : JSON.parse(ev.data); } catch { fault(); if (rewritten && !translated && !cap.error) sink.write(ev.raw); continue; }
          // separate guards: a translator throw must not cost the assembler the event (and the row its usage)
          if (rewritten && !cap.error) // after a stopped tool call the rest is only read, for its usage
            try {
              for (const d of reveal && data !== "[DONE]" ? reveal.event(data) : [data]) {
                if (out) for (const f of out.feed(d)) sink.write(Buffer.from(f)); // written before the next upstream event is read
                else sink.write(d === data ? ev.raw : Buffer.from(`${ev.event ? `event: ${(d as Obj).type ?? ev.event}\n` : ""}data: ${JSON.stringify(d)}\n\n`));
              }
            } catch (e) {
              if (!(e instanceof MarkerChanged)) fault();
              else {
                cap.error = stopped(e);
                sink.write(Buffer.from(`${req.format === "anthropic" ? "event: error\n" : ""}data: ${JSON.stringify(errorJson(cap.error))}\n\n`));
              }
            }
          try { a.feed(data); } catch { fault(); }
          if (data !== "[DONE]" && data.error && typeof data.error === "object") streamError ??= data.error;
        }
      } catch (e) {
        if (!aborted()) cap.error ??= { code: "upstream.stream_closed", owner: "provider", retry: "unknown" };
      }
      cap.responseBody = a.body;
      cap.summary = summarize(a.body, kind);
      cap.usage = a.usage;
      cap.costUsd = a.cost;
      if (a.provider) cap.servedProvider = a.provider;
      if (streamError && !cap.error) {
        const slug = String(streamError.code ?? streamError.type ?? "stream_error").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60);
        cap.error = { code: `upstream.${slug}`, owner: "provider", retry: "unknown", ...(typeof streamError.message === "string" ? { message: streamError.message.slice(0, 500) } : {}) };
      }
      if (!a.done && !cap.error) cap.error = aborted() ?? { code: "upstream.stream_closed", owner: "provider", retry: "unknown" };
    } else {
      const parts: Uint8Array[] = [];
      for await (const c of tapped) parts.push(c);
      const text = Buffer.concat(parts).toString();
      try { cap.responseBody = JSON.parse(text); } catch { cap.responseBody = text; }
      if (rewritten) {
        const json = cap.responseBody !== null && typeof cap.responseBody === "object" && !Array.isArray(cap.responseBody);
        let built: string | null = null; // null: the provider's text as it is
        try {
          const answer = json && res.ok && reveal ? reveal.body(cap.responseBody as Obj) : (cap.responseBody as Obj);
          if (!translated) built = json ? JSON.stringify(answer) : null;
          else built = !res.ok ? toAnthropicError(res.status, text) : json ? JSON.stringify(toAnthropicMessage(answer, clientModel, cap.droppedFields)) : null;
        } catch (e) {
          if (!(e instanceof MarkerChanged)) throw e;
          cap.error = stopped(e);
          built = JSON.stringify(errorJson(cap.error));
        }
        head(cap.error ? 502 : res.status, built === null ? outHeaders : { ...outHeaders, "content-type": "application/json" });
        sink.write(Buffer.from(built ?? text));
      }
      if (!res.ok) {
        const message = errorMessage(text);
        cap.error = { code: `upstream.http_${res.status}`, owner: "provider", retry: res.status === 429 || res.status >= 500 ? "backoff" : "never", status: res.status, ...(message ? { message } : {}) };
      } else if (req.endpoint !== "count_tokens" && cap.responseBody && typeof cap.responseBody === "object") {
        const body = cap.responseBody as Obj;
        cap.summary = summarize(body, kind);
        fillUsage(cap.usage, body.usage);
        cap.costUsd = num(body.usage?.cost);
        if (typeof body.provider === "string") cap.servedProvider = body.provider;
      }
    }
  } catch (e) {
    if (mayFallBack && cap.status === 0 && !aborted()) return failed(null, null); // the fetch itself threw: nothing was headed
    const message = hung.signal.aborted ? (stream ? `no response headers within ${limitMs / 1000} s` : `no complete answer within ${limitMs / 1000} s`) : e instanceof Error ? e.message : String(e);
    cap.error = aborted() ?? { code: "upstream.unreachable", owner: "provider", retry: "backoff", message };
    if (!headed && !aborted()) {
      if (cap.status === 0) cap.status = 502;
      head(502, { "content-type": "application/json" });
      sink.write(Buffer.from(JSON.stringify({ type: "error", error: { type: cap.error.code, message: cap.error.message } })));
    }
  } finally {
    clearTimeout(timer); // also on the early Attempt returns
  }
  // usage and cost already seen stay: the provider bills the input of a stream that was cut (message_start carries it)
  if (cap.error?.code === "client.aborted" || cap.error?.code === "upstream.stream_closed") cap.summary.stopReason = "aborted";
  sink.end();
  return cap;
}
