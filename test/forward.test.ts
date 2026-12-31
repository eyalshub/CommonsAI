import { test, expect, beforeAll, afterAll } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Resolved } from "../src/models/catalog.ts";
import { forward, prepareBody, withoutThinking, type Captured, type UpstreamRequest } from "../src/gateway/forward.ts";
import { toAnthropicError, toAnthropicMessage } from "../src/translate/anthropic.ts";
import { toOpenAIRequest } from "../src/translate/openai.ts";

// --- mock upstream: one script at a time, set by each test -----------------

type Script = {
  status?: number;
  contentType?: string;
  headers?: Record<string, string>;
  body?: string; // whole body
  frames?: string[]; // written one by one
  delayMs?: number; // before the headers
  dieAfterFrames?: boolean; // destroy the socket after the frames instead of ending
  hang?: boolean; // never end
};

let server: Server;
let base: string;
let script: Script = {};
let byModel: Record<string, Script> | null = null; // M7 fallback: a script per requested model, over `script`
const models: string[] = []; // the model of every call, in order
let received: { url: string; headers: IncomingMessage["headers"]; body: unknown } | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received = { url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      const model = (received.body as { model?: string } | null)?.model ?? "";
      models.push(model);
      const s = byModel?.[model] ?? script;
      setTimeout(() => {
        res.writeHead(s.status ?? 200, { "content-type": s.contentType ?? "application/json", ...s.headers });
        if (s.body !== undefined) res.write(s.body);
        for (const f of s.frames ?? []) res.write(f);
        if (s.hang) return;
        if (s.dieAfterFrames) setTimeout(() => res.destroy(), 30); // headers and frames are flushed first
        else res.end();
      }, s.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

// --- helpers ----------------------------------------------------------------

function resolved(kind: "anthropic" | "openai", url = base, providerName: string = kind): Resolved {
  return { requested: "x", model: "served-model", providerName, provider: { kind, key: "sk-test-provider-key", url }, source: "catalog" };
}

function req(over: Partial<UpstreamRequest> & { kind?: "anthropic" | "openai"; url?: string }): UpstreamRequest {
  const kind = over.kind ?? "anthropic";
  return {
    resolved: resolved(kind, over.url ?? base, over.url?.includes("openrouter") ? "openrouter" : kind),
    format: kind,
    body: { model: "x", messages: [{ role: "user", content: "hi" }] },
    headers: { "content-type": "application/json" },
    signal: new AbortController().signal,
    ...over,
  };
}

function sink() {
  const chunks: Uint8Array[] = [];
  const s = {
    status: 0,
    headers: {} as Record<string, string>,
    ended: false,
    writeHead(status: number, headers: Record<string, string>) { s.status = status; s.headers = headers; },
    write(c: Uint8Array) { chunks.push(c); },
    end() { s.ended = true; },
    text: () => Buffer.concat(chunks).toString(),
  };
  return s;
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const chunk = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

const anthropicScript = [
  sse("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "served-model", content: [], usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 90, output_tokens: 1 } } }),
  sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
  sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } }),
  sse("content_block_stop", { type: "content_block_stop", index: 0 }),
  sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "add", input: {} } }),
  sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } }),
  sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "1}" } }),
  sse("content_block_stop", { type: "content_block_stop", index: 1 }),
  sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } }),
  sse("message_stop", { type: "message_stop" }),
];

const openaiScript = [
  chunk({ id: "c1", object: "chat.completion.chunk", model: "served-model", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a"' } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "sub", arguments: "{}" } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] }),
  chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  chunk({ id: "c1", choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 } } }),
  chunk("[DONE]"),
];

const nullUsage = { input: null, output: null, cache_read: null, cache_write: null };

// --- prepareBody --------------------------------------------------------------

test("prepareBody: anthropic passthrough changes only the model", () => {
  const body = { model: "sonnet", max_tokens: 5, stream: true, messages: [{ role: "user", content: "hi" }], tools: [{ name: "t" }], metadata: { user_id: "u" } };
  const out = prepareBody(req({ body }));
  expect(out).toEqual({ ...body, model: "served-model" });
  expect(body.model).toBe("sonnet"); // input untouched
});

test("prepareBody: openai stream adds stream_options.include_usage=true; non-stream adds nothing", () => {
  const streamed = prepareBody(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }));
  expect(streamed).toEqual({ model: "served-model", stream: true, messages: [], stream_options: { include_usage: true } });
  const plain = prepareBody(req({ kind: "openai", body: { model: "x", messages: [] } }));
  expect(plain).toEqual({ model: "served-model", messages: [] });
});

// Stage B: a provider with session_user gets the conversation as the OpenAI `user` (OpenClaw keys its session on it)
const sessionReq = (session: string | undefined, sessionUser: boolean, body: Record<string, unknown>) => {
  const r = req({ kind: "openai", body, session });
  return { ...r, resolved: { ...r.resolved, provider: { ...r.resolved.provider, session_user: sessionUser } } };
};

test("prepareBody: session_user sets user to the conversation key", () => {
  expect(prepareBody(sessionReq("owui:abc", true, { model: "x", messages: [], user: "account-7" })).user).toBe("owui:abc");
});

test("prepareBody: session_user without a session leaves user unset", () => {
  expect("user" in prepareBody(sessionReq(undefined, true, { model: "x", messages: [] }))).toBe(false);
});

test("prepareBody: without session_user the body's user passes through", () => {
  expect(prepareBody(sessionReq("owui:abc", false, { model: "x", messages: [], user: "account-7" })).user).toBe("account-7");
});

// Stage 0b: a provider with strip_tools gets no client tools (Open WebUI's tools would run on the host, outside the sandbox)
const toolBody = () => ({
  model: "x",
  tools: [{ type: "function", function: { name: "search_web" } }],
  tool_choice: "auto",
  parallel_tool_calls: true,
  functions: [{ name: "f" }],
  function_call: "auto",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_web", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "result" },
    { role: "function", name: "f", content: "old" },
    { role: "assistant", content: "answer", tool_calls: [{ id: "c2" }], function_call: { name: "f" } },
    { role: "user", content: "next" },
  ],
});
const stripReq = (stripTools: boolean, body: Record<string, unknown>) => {
  const r = req({ kind: "openai", body });
  return { ...r, resolved: { ...r.resolved, provider: { ...r.resolved.provider, strip_tools: stripTools } } };
};

test("prepareBody: strip_tools removes the tool keys and tool/function messages, keeps user and assistant text, leaves the input untouched", () => {
  const body = toolBody();
  const out = prepareBody(stripReq(true, body));
  for (const k of ["tools", "tool_choice", "parallel_tool_calls", "functions", "function_call"]) expect(k in out).toBe(false);
  expect(out.messages).toEqual([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "answer" },
    { role: "user", content: "next" },
  ]);
  expect(body).toEqual(toolBody()); // input untouched
});

test("prepareBody: without strip_tools the tools pass through", () => {
  const out = prepareBody(stripReq(false, toolBody()));
  expect(out).toEqual({ ...toolBody(), model: "served-model" });
});

test("prepareBody: openrouter adds usage.include=true", () => {
  const out = prepareBody(req({ kind: "openai", url: "https://openrouter.ai/api/v1", body: { model: "x", messages: [] } }));
  expect(out).toEqual({ model: "served-model", messages: [], usage: { include: true } });
});

test("prepareBody: OpenRouter gets the conversation as session_id, unless the client named one; other providers never do", () => {
  const to = (url: string, body = {}) => prepareBody({ ...req({ kind: "openai", url, body: { model: "x", messages: [], ...body } }), session: "cv_1", outbound: { maskSecrets: true, ownSecrets: [] } as never });
  expect(to("https://openrouter.ai/api/v1").session_id).toBe("cv_1");
  expect(to("https://openrouter.ai/api/v1", { session_id: "mine" }).session_id).toBe("mine");
  expect(to("http://127.0.0.1:1/v1")).not.toHaveProperty("session_id");
  expect(prepareBody(req({ kind: "openai", url: "https://openrouter.ai/api/v1" }))).not.toHaveProperty("session_id"); // a side call
});

test("prepareBody: Claude on OpenRouter is asked to cache a request that comes back, never one with its own markers", () => {
  const to = (body: Record<string, unknown>, model = "anthropic/claude-sonnet-5.6") => {
    const r = req({ kind: "openai", url: "https://openrouter.ai/api/v1", body: { model: "x", ...body } });
    return prepareBody({ ...r, resolved: { ...r.resolved, model } }).cache_control;
  };
  const ask = { role: "user", content: "hi" };
  const second = [ask, { role: "assistant", content: "yes" }, ask];
  expect(to({ messages: second })).toEqual({ type: "ephemeral" });
  expect(to({ messages: [ask], tools: [{ type: "function" }] })).toEqual({ type: "ephemeral" });
  expect(to({ messages: [ask] })).toBeUndefined(); // may be the only one: a write nobody reads
  expect(to({ messages: [{ role: "system", content: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }] }, ...second] })).toBeUndefined();
  expect(to({ messages: second }, "z-ai/glm-5.3")).toBeUndefined();
});

test("OpenRouter's cache_write_tokens are recorded as cache_write", async () => {
  script = { body: JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 300 } } }) };
  const cap = await forward(req({ kind: "openai" }), sink());
  expect(cap.usage).toMatchObject({ input: 1000, cache_read: 600, cache_write: 300 });
});

test("prepareBody: gpt-6 on openai gets max_completion_tokens, and reasoning_effort none with tools", () => {
  const gpt6 = (body: Record<string, unknown>) => prepareBody({ ...req({ kind: "openai", body }), resolved: { ...resolved("openai"), model: "gpt-6-sol" } });
  expect(gpt6({ messages: [], max_tokens: 9, tools: [{ type: "function" }] })).toEqual({ model: "gpt-6-sol", messages: [], max_completion_tokens: 9, tools: [{ type: "function" }], reasoning_effort: "none" });
  expect(gpt6({ messages: [], tools: [{ type: "function" }], reasoning_effort: "low" }).reasoning_effort).toBe("low"); // the client's choice stays
  expect(gpt6({ messages: [] })).toEqual({ model: "gpt-6-sol", messages: [] });
});

test("prepareBody: gpt-6 on openai drops a non-default temperature into dropped; temperature 1 and other models keep it", () => {
  const dropped: string[] = [];
  const gpt6 = (body: Record<string, unknown>, model = "gpt-6-luna") => prepareBody({ ...req({ kind: "openai", body }), resolved: { ...resolved("openai"), model } }, dropped);
  expect(gpt6({ messages: [], temperature: 0 })).toEqual({ model: "gpt-6-luna", messages: [] });
  expect(dropped).toEqual(["temperature"]);
  expect(gpt6({ messages: [], temperature: 1 }).temperature).toBe(1);
  expect(gpt6({ messages: [], temperature: 0 }, "gpt-5-mini").temperature).toBe(0);
  expect(dropped).toEqual(["temperature"]);
});

test("prepareBody: other openai models keep max_tokens and get no reasoning_effort", () => {
  const out = prepareBody(req({ kind: "openai", body: { model: "x", messages: [], max_tokens: 9, tools: [{ type: "function" }] } }));
  expect(out).toEqual({ model: "served-model", messages: [], max_tokens: 9, tools: [{ type: "function" }] });
});

// --- headers ------------------------------------------------------------------

test("headers: inbound x-api-key and authorization are replaced by the provider key; anthropic-version and anthropic-beta pass through", async () => {
  script = { body: JSON.stringify({ type: "message", content: [], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) };
  await forward(req({ headers: { "content-type": "application/json", "x-api-key": "client-secret", authorization: "Bearer client-secret", "anthropic-version": "2024-01-01", "anthropic-beta": "tools-2024" } }), sink());
  expect(received?.headers["x-api-key"]).toBe("sk-test-provider-key");
  expect(received?.headers.authorization).toBeUndefined();
  expect(received?.headers["anthropic-version"]).toBe("2024-01-01");
  expect(received?.headers["anthropic-beta"]).toBe("tools-2024");
  expect(received?.url).toBe("/v1/messages");

  await forward(req({ kind: "openai", headers: { "content-type": "application/json", authorization: "Bearer client-secret" } }), sink());
  expect(received?.headers.authorization).toBe("Bearer sk-test-provider-key");
  expect(received?.headers["x-api-key"]).toBeUndefined();
  expect(received?.headers["anthropic-version"]).toBeUndefined();
  expect(received?.url).toBe("/chat/completions");

  await forward(req({ headers: { "content-type": "application/json" } }), sink());
  expect(received?.headers["anthropic-version"]).toBe("2023-06-01");
});

// --- streams ----------------------------------------------------------------

test("anthropic stream: captures text, tool_use input (joined json deltas), stop_reason, usage from message_start + message_delta; bytes reach the sink unchanged", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.status).toBe(200);
  expect(s.headers["content-type"]).toBe("text/event-stream");
  expect(s.ended).toBe(true);
  expect(s.text()).toBe(anthropicScript.join(""));
  expect(cap.status).toBe(200);
  expect(cap.stream).toBe(true);
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBeNull();
  expect(cap.servedProvider).toBe("anthropic");
  expect(cap.responseBody).toMatchObject({ type: "message", stop_reason: "tool_use", content: [{ type: "text", text: "Hello" }, { type: "tool_use", id: "toolu_1", name: "add", input: { a: 1 } }], usage: { input_tokens: 10, output_tokens: 7 } });
});

test("anthropic stream with CRLF delimiters: same capture, bytes unchanged", async () => {
  const crlf = anthropicScript.map((f) => f.replaceAll("\n", "\r\n"));
  script = { contentType: "text/event-stream", frames: crlf };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(crlf.join(""));
  expect(cap.error).toBeNull();
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
});

test("openai stream: accumulates tool_calls by index, reads usage from the final chunk, stops at [DONE]", async () => {
  script = { contentType: "text/event-stream", frames: openaiScript };
  const s = sink();
  const cap = await forward(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(openaiScript.join(""));
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_1", name: "add", arguments: { a: 1 } }, { id: "call_2", name: "sub", arguments: {} }], stopReason: "tool_calls" });
  expect(cap.usage).toEqual({ input: 12, output: 8, cache_read: 4, cache_write: null });
  expect(cap.error).toBeNull();
  expect(cap.responseBody).toMatchObject({ object: "chat.completion", choices: [{ message: { role: "assistant", content: "Hi", tool_calls: [{ id: "call_1", function: { name: "add", arguments: '{"a":1}' } }, { id: "call_2" }] }, finish_reason: "tool_calls" }] });
});

test("openrouter: servedProvider from the response `provider` field and costUsd from usage.cost", async () => {
  const url = `${base}/openrouter.ai`;
  script = { contentType: "text/event-stream", frames: [
    chunk({ id: "c1", provider: "DeepInfra", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
    chunk({ id: "c1", provider: "DeepInfra", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.00042 } }),
    chunk("[DONE]"),
  ] };
  const cap = await forward(req({ kind: "openai", url, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(received?.body).toMatchObject({ usage: { include: true }, stream_options: { include_usage: true } });
  expect(cap.servedProvider).toBe("DeepInfra");
  expect(cap.costUsd).toBe(0.00042);
  expect(cap.usage).toEqual({ input: 3, output: 1, cache_read: null, cache_write: null });

  script = { body: JSON.stringify({ id: "c2", provider: "Fireworks", choices: [{ index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 } }) };
  const plain = await forward(req({ kind: "openai", url, body: { model: "x", messages: [] } }), sink());
  expect(plain.servedProvider).toBe("Fireworks");
  expect(plain.costUsd).toBe(0.001);
});

// --- non-stream ---------------------------------------------------------------

test("non-stream json: usage and stop reason from the body; responseBody kept", async () => {
  const body = { id: "msg_2", type: "message", role: "assistant", content: [{ type: "text", text: "Hey" }, { type: "tool_use", id: "toolu_2", name: "add", input: { a: 2 } }], stop_reason: "tool_use", usage: { input_tokens: 4, output_tokens: 3 } };
  script = { body: JSON.stringify(body) };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", messages: [] } }), s);
  expect(s.status).toBe(200);
  expect(s.text()).toBe(JSON.stringify(body));
  expect(cap.stream).toBe(false);
  expect(cap.responseBody).toEqual(body);
  expect(cap.summary).toEqual({ text: "Hey", toolCalls: [{ id: "toolu_2", name: "add", arguments: { a: 2 } }], stopReason: "tool_use" });
  expect(cap.usage).toEqual({ input: 4, output: 3, cache_read: null, cache_write: null });
  expect(cap.servedProvider).toBe("anthropic");

  const oa = { id: "c3", choices: [{ index: 0, message: { role: "assistant", content: "Yo", tool_calls: [{ id: "call_3", type: "function", function: { name: "sub", arguments: '{"b":3}' } }] }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } };
  script = { body: JSON.stringify(oa) };
  const cap2 = await forward(req({ kind: "openai", body: { model: "x", messages: [] } }), sink());
  expect(cap2.summary).toEqual({ text: "Yo", toolCalls: [{ id: "call_3", name: "sub", arguments: { b: 3 } }], stopReason: "stop" });
  expect(cap2.usage).toEqual({ input: 5, output: 2, cache_read: null, cache_write: null });
});

test("count_tokens: upstream path is /v1/messages/count_tokens; usage stays null", async () => {
  script = { body: JSON.stringify({ input_tokens: 42 }) };
  const cap = await forward(req({ endpoint: "count_tokens", body: { model: "x", messages: [] } }), sink());
  expect(received?.url).toBe("/v1/messages/count_tokens");
  expect(cap.usage).toEqual(nullUsage);
  expect(cap.responseBody).toEqual({ input_tokens: 42 });
  expect(cap.error).toBeNull();
});

test("stream request answered with json: stream is false, body kept, no error", async () => {
  const body = { type: "message", content: [{ type: "text", text: "plain" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } };
  script = { body: JSON.stringify(body) };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(JSON.stringify(body));
  expect(cap.stream).toBe(false);
  expect(cap.error).toBeNull();
  expect(cap.summary.text).toBe("plain");
  expect(cap.usage).toEqual({ input: 2, output: 1, cache_read: null, cache_write: null });
});

// --- failures -----------------------------------------------------------------

test("stream dies mid-way: usage seen so far is kept (message_start's input), stopReason 'aborted', error upstream.stream_closed owner provider retry unknown", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 4), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(anthropicScript.slice(0, 4).join(""));
  expect(s.ended).toBe(true);
  expect(cap.usage).toEqual({ input: 10, output: 1, cache_read: 90, cache_write: 5 }); // billed by the provider though the stream was cut
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.summary.text).toBe("Hello");
  expect(cap.error).toEqual({ code: "upstream.stream_closed", owner: "provider", retry: "unknown" });

  // an openai stream that ends cleanly but before [DONE] is the same case
  script = { contentType: "text/event-stream", frames: openaiScript.slice(0, 2) };
  const cap2 = await forward(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }), sink());
  expect(cap2.usage).toEqual(nullUsage);
  expect(cap2.summary.stopReason).toBe("aborted");
  expect(cap2.error?.code).toBe("upstream.stream_closed");
});

test("upstream 429: status and body pass through unchanged; error upstream.http_429 retry backoff; 400 → retry never", async () => {
  const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(body);
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(429);
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429, message: "slow down" });
  expect(cap.usage).toEqual(nullUsage);
  expect(cap.summary.stopReason).toBeNull();
  expect(cap.responseBody).toEqual(JSON.parse(body));

  script = { status: 400, body: "nope" };
  const cap2 = await forward(req({}), sink());
  expect(cap2.error).toEqual({ code: "upstream.http_400", owner: "provider", retry: "never", status: 400, message: "nope" });
  expect(cap2.responseBody).toBe("nope");

  script = { status: 503, body: "" };
  const cap3 = await forward(req({}), sink());
  expect(cap3.error?.retry).toBe("backoff");
});

test("firstByteMs measured at the first upstream byte", async () => {
  script = { body: JSON.stringify({ type: "message", content: [], stop_reason: "end_turn", usage: {} }), delayMs: 80 };
  const cap = await forward(req({}), sink());
  expect(cap.firstByteMs).toBeGreaterThanOrEqual(60);
  expect(cap.firstByteMs).toBeLessThan(2000);
  expect(cap.usage).toEqual(nullUsage); // empty usage object fills nothing
});

test("client abort: signal aborts the upstream fetch; error client.aborted; usage seen before the abort is kept", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 3), hang: true };
  const ac = new AbortController();
  const s = sink();
  const original = s.write;
  s.write = (c) => { original(c); ac.abort(); }; // abort as soon as the first bytes arrive
  const cap: Captured = await forward(req({ body: { model: "x", stream: true, messages: [] }, signal: ac.signal }), s);
  expect(cap.error).toEqual({ code: "client.aborted", owner: "client", retry: "never" });
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.usage).toEqual({ input: 10, output: 1, cache_read: 90, cache_write: 5 }); // message_start arrived before the abort
  expect(s.ended).toBe(true);

  // already aborted before the call: nothing is sent upstream
  received = null;
  const pre = new AbortController();
  pre.abort();
  const cap2 = await forward(req({ signal: pre.signal }), sink());
  expect(cap2.error?.code).toBe("client.aborted");
  expect(received).toBeNull();
});

test("upstream unreachable: 502 to the client, error upstream.unreachable retry backoff", async () => {
  const s = sink();
  const cap = await forward(req({ url: "http://127.0.0.1:1" }), s);
  expect(s.status).toBe(502);
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(502);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff" });
});

test("a frame the assembler cannot parse is logged as commons.parse_failed; the rest of the stream is still drained and assembled", async () => {
  const frames = [...anthropicScript.slice(0, 5), "data: not-json\n\n", ...anthropicScript.slice(5)];
  script = { contentType: "text/event-stream", frames };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(s.text()).toBe(frames.join(""));
  expect(s.ended).toBe(true);
  expect(cap.error).toBeNull();
  expect(cap.parseFault).toEqual({ code: "commons.parse_failed", owner: "commons", retry: "never" });
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
  expect(cap.summary).toEqual({ text: "Hello", toolCalls: [{ id: "toolu_1", name: "add", arguments: { a: 1 } }], stopReason: "tool_use" });
});

// --- translation (M5 Task 4): anthropic client, openai-kind provider ------------

const claudeBody = { model: "claude-x", system: "Be terse.", max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
const translatedReq = (over: Partial<UpstreamRequest> & { url?: string } = {}) => req({ kind: "openai", format: "anthropic", body: claudeBody, ...over });
const sequentialScript = [
  chunk({ id: "c7", object: "chat.completion.chunk", model: "served-model", choices: [{ index: 0, delta: { role: "assistant", content: "Hi" }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "add", arguments: '{"a"' } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "sub", arguments: "{}" } }] }, finish_reason: null }] }),
  chunk({ id: "c7", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  chunk({ id: "c7", choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 4 } } }),
  chunk("[DONE]"),
];
const eventTypes = (text: string) => [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

test("translated non-stream: upstream got an OpenAI body at /chat/completions; client got an Anthropic message; Captured has the provider's usage", async () => {
  const oa = { id: "c9", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Hi", tool_calls: [{ id: "call_9", type: "function", function: { name: "add", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } } };
  script = { body: JSON.stringify(oa) };
  const s = sink();
  const cap = await forward(translatedReq(), s);
  expect(received?.url).toBe("/chat/completions");
  expect(received?.body).toEqual({ ...toOpenAIRequest(claudeBody), model: "served-model" });
  expect(s.status).toBe(200);
  expect(s.text()).toBe(JSON.stringify(toAnthropicMessage(oa, "claude-x")));
  expect(cap.responseBody).toEqual(oa); // the record keeps the provider's answer
  expect(cap.usage).toEqual({ input: 20, output: 4, cache_read: 8, cache_write: null });
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_9", name: "add", arguments: { a: 1 } }], stopReason: "tool_calls" });
  expect(cap.error).toBeNull();

  script = { body: "not json", contentType: "text/plain" }; // a 2xx that is not JSON passes raw
  const raw = sink();
  await forward(translatedReq(), raw);
  expect(raw.text()).toBe("not json");
});

test("translated stream: upstream got stream_options.include_usage; client got legal Anthropic events ending in message_stop; Captured usage from the usage chunk", async () => {
  script = { contentType: "text/event-stream", frames: sequentialScript };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  expect(received?.body).toMatchObject({ model: "served-model", stream: true, stream_options: { include_usage: true }, messages: [{ role: "system", content: "Be terse." }, { role: "user", content: "hi" }] });
  expect(s.headers["content-type"]).toBe("text/event-stream");
  expect(eventTypes(s.text())).toEqual([ // M7 §9: each tool call is emitted whole at [DONE], its argument pieces joined into one delta
    "message_start",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop",
    "message_delta", "message_stop",
  ]);
  expect(cap.stream).toBe(true);
  expect(cap.usage).toEqual({ input: 12, output: 8, cache_read: 4, cache_write: null });
  expect(cap.summary).toEqual({ text: "Hi", toolCalls: [{ id: "call_1", name: "add", arguments: { a: 1 } }, { id: "call_2", name: "sub", arguments: {} }], stopReason: "tool_calls" });
  expect(cap.responseBody).toMatchObject({ object: "chat.completion", choices: [{ finish_reason: "tool_calls" }] });

  // Task 3's last check: the client's frames, re-assembled by forward's Anthropic assembler, equal toAnthropicMessage of the same answer
  script = { contentType: "text/event-stream", frames: [s.text()] };
  const again = await forward(req({ body: { model: "claude-x", stream: true, messages: [] } }), sink());
  expect(again.error).toBeNull();
  expect(again.parseFault).toBeNull();
  expect(again.responseBody).toEqual(toAnthropicMessage(cap.responseBody as Record<string, unknown>, "claude-x"));
});

test("translated stream that dies before [DONE]: no message_stop to the client; error upstream.stream_closed, stopReason aborted, NULL usage", async () => {
  script = { contentType: "text/event-stream", frames: sequentialScript.slice(0, 3), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  // M7 §9: tool calls are collected until [DONE], so a stream that dies before it leaves the text block open and the collected calls unsent
  expect(eventTypes(s.text())).toEqual(["message_start", "content_block_start", "content_block_delta"]);
  expect(s.ended).toBe(true);
  expect(cap.error).toEqual({ code: "upstream.stream_closed", owner: "provider", retry: "unknown" });
  expect(cap.summary.stopReason).toBe("aborted");
  expect(cap.usage).toEqual(nullUsage);
});

test("translated 429: client gets the Anthropic error envelope rate_limit_error with status 429; retry-after passed", async () => {
  const body = JSON.stringify({ error: { message: "slow down", type: "rate_limit_exceeded", code: null } });
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), s);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(toAnthropicError(429, body));
  expect(JSON.parse(s.text())).toMatchObject({ type: "error", error: { type: "rate_limit_error" } });
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429, message: "slow down" });
  expect(cap.responseBody).toEqual(JSON.parse(body));
});

test("translated OpenRouter stream: usage.cost and provider land on Captured", async () => {
  script = { contentType: "text/event-stream", frames: [
    chunk({ id: "c8", provider: "DeepInfra", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
    chunk({ id: "c8", provider: "DeepInfra", choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.00042 } }),
    chunk("[DONE]"),
  ] };
  const s = sink();
  const cap = await forward(translatedReq({ url: `${base}/openrouter.ai`, body: { ...claudeBody, stream: true } }), s);
  expect(received?.body).toMatchObject({ usage: { include: true }, stream_options: { include_usage: true } });
  expect(cap.servedProvider).toBe("DeepInfra");
  expect(cap.costUsd).toBe(0.00042);
  expect(eventTypes(s.text()).at(-1)).toBe("message_stop");
});

test("passthrough unchanged: the M1 prepareBody and byte-identity tests still pass untouched", () => {
  // same-format bodies are never translated: no system message is added, nothing is dropped
  expect(prepareBody(req({ body: claudeBody }))).toEqual({ ...claudeBody, model: "served-model" });
  const oa = { model: "x", messages: [{ role: "user", content: "hi" }], metadata: { keep: true } };
  expect(prepareBody(req({ kind: "openai", body: oa }))).toEqual({ ...oa, model: "served-model" });
});

// --- OpenRouter's Anthropic endpoint (M5 Task 5): frames shaped as the D5 capture shows them ----------

test("Anthropic stream from an openrouter.ai url: cost_usd and served_provider from the frames that carry them", async () => {
  const [start, ...rest] = anthropicScript;
  const message = JSON.parse(start!.split("data: ")[1]!).message;
  script = { contentType: "text/event-stream", frames: [
    sse("message_start", { type: "message_start", message: { ...message, provider: "Claude Platform on AWS" } }),
    ...rest.slice(0, -2),
    sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7, cost: 0.0000083, cost_details: { upstream_inference_cost: 0.0000083 }, is_byok: false } }),
    rest.at(-1)!,
  ] };
  const cap = await forward(req({ url: `${base}/openrouter.ai`, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(received?.body).toMatchObject({ usage: { include: true } });
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBe(0.0000083);
  expect(cap.servedProvider).toBe("Claude Platform on AWS");
  expect(cap.usage).toEqual({ input: 10, output: 7, cache_read: 90, cache_write: 5 });
});

test("Anthropic stream without cost fields: costUsd null and servedProvider the configured name, as before", async () => {
  script = { contentType: "text/event-stream", frames: anthropicScript };
  const cap = await forward(req({ url: `${base}/openrouter.ai`, body: { model: "x", stream: true, messages: [] } }), sink());
  expect(cap.error).toBeNull();
  expect(cap.costUsd).toBeNull();
  expect(cap.servedProvider).toBe("openrouter");
});

// --- review round 1 (stage 2) -----------------------------------------------------

test("a translator throw (tool_calls not an array) is a parseFault; the assembler still gets the event and its usage", async () => {
  script = { contentType: "text/event-stream", frames: [
    sequentialScript[0]!,
    chunk({ id: "c7", choices: [{ index: 0, delta: { tool_calls: {} }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    chunk("[DONE]"),
  ] };
  const cap = await forward(translatedReq({ body: { ...claudeBody, stream: true } }), sink());
  expect(cap.parseFault).toEqual({ code: "commons.parse_failed", owner: "commons", retry: "never" });
  expect(cap.error).toBeNull();
  expect(cap.usage).toEqual({ input: 5, output: 2, cache_read: null, cache_write: null });
});

test("translated 2xx JSON array passes raw under the upstream content-type", async () => {
  script = { contentType: "text/plain", body: "[1,2]" };
  const s = sink();
  await forward(translatedReq(), s);
  expect(s.text()).toBe("[1,2]");
  expect(s.headers["content-type"]).toBe("text/plain");
});

test("translated JSON the translator built is sent as application/json; a raw 2xx keeps the upstream content-type", async () => {
  script = { status: 500, contentType: "text/html", body: "<html>oops</html>", headers: { "retry-after": "3" } };
  const s = sink();
  await forward(translatedReq(), s);
  expect(s.status).toBe(500);
  expect(s.headers).toMatchObject({ "content-type": "application/json", "retry-after": "3" });
  expect(s.text()).toBe(toAnthropicError(500, "<html>oops</html>"));

  script = { contentType: "text/plain", body: JSON.stringify({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }) };
  const ok = sink();
  await forward(translatedReq(), ok);
  expect(ok.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(ok.text())).toMatchObject({ type: "message", content: [{ type: "text", text: "ok" }] });

  script = { contentType: "text/plain", body: "plain" };
  const raw = sink();
  await forward(translatedReq(), raw);
  expect(raw.headers["content-type"]).toBe("text/plain");
});

test("translated non-stream body cut mid-way: the client still gets one head, a 502 envelope", async () => {
  script = { body: '{"id":"c1","choi', dieAfterFrames: true };
  const s = sink();
  const cap = await forward(translatedReq(), s);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable" });
  expect(s.status).toBe(502);
  expect(s.headers["content-type"]).toBe("application/json");
  expect(JSON.parse(s.text())).toMatchObject({ type: "error", error: { type: "upstream.unreachable" } });
  expect(s.ended).toBe(true);
});

// --- M7 Task 4: one fallback attempt before anything is headed --------------------------------------------------

const ok = (text: string) => ({ status: 200, body: JSON.stringify({ id: "msg_2", type: "message", role: "assistant", model: "fallback-model", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }) });
const fallbackReq = (over: Partial<UpstreamRequest> & { url?: string } = {}) =>
  req({ fallback: [{ ...resolved("anthropic"), model: "fallback-model" }], ...over });
const fresh = () => { byModel = null; models.length = 0; script = {}; };

test("429 on the first attempt with fallback set: the client gets the fallback's 200 body, servedModel = fallback, attempts = [{ reason rate_limited, status 429, retryAfter '2' }], the mock saw both models once", async () => {
  fresh();
  byModel = { "served-model": { status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}', headers: { "retry-after": "2" } }, "fallback-model": ok("from b") };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model", "fallback-model"]);
  expect(s.status).toBe(200);
  expect(s.headers["retry-after"]).toBeUndefined();
  expect(JSON.parse(s.text())).toMatchObject({ content: [{ type: "text", text: "from b" }] });
  expect(s.ended).toBe(true);
  expect(cap.status).toBe(200);
  expect(cap.error).toBeNull();
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.summary.text).toBe("from b");
  expect(cap.usage).toMatchObject({ input: 3, output: 2 });
  expect(cap.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "rate_limited", status: 429, retryAfter: "2", ms: expect.any(Number) }]);
});

test("refused connection then 200: attempts [{ reason unreachable, status null }]", async () => {
  fresh();
  script = ok("from b");
  const s = sink();
  const cap = await forward(fallbackReq({ url: "http://127.0.0.1:1", fallback: [{ ...resolved("anthropic", base), model: "fallback-model" }] }), s);
  expect(models).toEqual(["fallback-model"]);
  expect(s.status).toBe(200);
  expect(cap.status).toBe(200);
  expect(cap.error).toBeNull();
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "unreachable", status: null, retryAfter: null, ms: expect.any(Number) }]);
});

test("stream with no headers within headersTimeoutMs: aborted as upstream.unreachable, 502; with a fallback set, the fallback answers", async () => {
  fresh();
  script = { contentType: "text/event-stream", frames: anthropicScript, delayMs: 400 };
  const s = sink();
  const cap = await forward(req({ body: { model: "x", stream: true, messages: [] }, headersTimeoutMs: 50 }), s);
  expect(s.status).toBe(502);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable", owner: "provider", retry: "backoff", message: "no response headers within 0.05 s" });

  fresh();
  byModel = { "served-model": { contentType: "text/event-stream", frames: anthropicScript, delayMs: 400 }, "fallback-model": { contentType: "text/event-stream", frames: anthropicScript } };
  const s2 = sink();
  const cap2 = await forward(fallbackReq({ body: { model: "x", stream: true, messages: [] }, headersTimeoutMs: 50 }), s2);
  expect(cap2.error).toBeNull();
  expect(cap2.servedModel).toBe("fallback-model");
  expect(cap2.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "unreachable", status: null, retryAfter: null, ms: expect.any(Number) }]);

  // a non-stream call is never timed out here: its headers wait for the whole answer
  fresh();
  script = { ...ok("slow but fine"), delayMs: 150 };
  const cap3 = await forward(req({ headersTimeoutMs: 50 }), sink());
  expect(cap3.error).toBeNull();
});

test("503 then 503: the client gets the second 503, attempts has one entry, no third call", async () => {
  fresh();
  const err = (text: string) => ({ status: 503, body: JSON.stringify({ type: "error", error: { type: "api_error", message: text } }) });
  byModel = { "served-model": err("first"), "fallback-model": err("second") };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model", "fallback-model"]);
  expect(s.status).toBe(503);
  expect(JSON.parse(s.text()).error.message).toBe("second");
  expect(cap.status).toBe(503);
  expect(cap.error).toMatchObject({ code: "upstream.http_503", retry: "backoff" });
  expect(cap.servedModel).toBe("fallback-model");
  expect(cap.attempts).toHaveLength(1);
  expect(cap.attempts[0]).toMatchObject({ model: "served-model", reason: "unavailable", status: 503, retryAfter: null });
});

test("400 with fallback set: passed through, attempts [], one call", async () => {
  fresh();
  script = { status: 400, body: '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}' };
  const s = sink();
  const cap = await forward(fallbackReq(), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(400);
  expect(JSON.parse(s.text()).error.message).toBe("bad");
  expect(cap.error).toMatchObject({ code: "upstream.http_400", retry: "never" });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
});

test("stream that closes after its first byte: upstream.stream_closed, attempts [], one call", async () => {
  fresh();
  script = { contentType: "text/event-stream", frames: anthropicScript.slice(0, 2), dieAfterFrames: true };
  const s = sink();
  const cap = await forward(fallbackReq({ body: { model: "x", stream: true, messages: [] } }), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(200);
  expect(cap.error).toMatchObject({ code: "upstream.stream_closed" });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
});

test("no fallback set: a 429 is passed through exactly as before (existing assertions)", async () => {
  fresh();
  const body = '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}';
  script = { status: 429, body, headers: { "retry-after": "7" } };
  const s = sink();
  const cap = await forward(req({}), s);
  expect(models).toEqual(["served-model"]);
  expect(s.status).toBe(429);
  expect(s.headers["retry-after"]).toBe("7");
  expect(s.text()).toBe(body);
  expect(cap.error).toEqual({ code: "upstream.http_429", owner: "provider", retry: "backoff", status: 429, message: expect.any(String) });
  expect(cap.servedModel).toBe("served-model");
  expect(cap.attempts).toEqual([]);
  fresh();
});

// --- Wave 3: non-stream timeout, one retry, two hops, reasoning tokens -----------------------------------------

test("wave 3: a non-stream call with no complete answer within nonStreamTimeoutMs is upstream.unreachable (502); with a fallback the fallback answers", async () => {
  fresh();
  script = { ...ok("too slow"), delayMs: 400 };
  const s = sink();
  const cap = await forward(req({ nonStreamTimeoutMs: 50 }), s);
  expect(s.status).toBe(502);
  expect(cap.error).toMatchObject({ code: "upstream.unreachable", retry: "backoff", message: "no complete answer within 0.05 s" });
  fresh();
  byModel = { "served-model": { ...ok("too slow"), delayMs: 400 }, "fallback-model": ok("from b") };
  const cap2 = await forward(fallbackReq({ nonStreamTimeoutMs: 50 }), sink());
  expect(cap2.error).toBeNull();
  expect(cap2.servedModel).toBe("fallback-model");
});

test("wave 3: retry — a 503 then a 200 on the same model after a 300–800 ms pause: no fallback call, the failed try is in attempts, onAttempt (cooling) not called", async () => {
  fresh();
  let calls = 0;
  const flaky = { status: 503, body: '{"type":"error","error":{"type":"api_error","message":"busy"}}' };
  byModel = { "fallback-model": ok("from b") };
  // the mock serves `script` for served-model: switch it to a 200 after the first call
  script = flaky;
  const cooled: string[] = [];
  const t = Date.now();
  const p = forward(fallbackReq({ retry: true, onAttempt: (a) => cooled.push(a.model) }), sink());
  const timer = setInterval(() => { if (models.length >= 1 && calls++ === 0) script = ok("second try"); }, 5);
  const cap = await p;
  clearInterval(timer);
  expect(Date.now() - t).toBeGreaterThanOrEqual(290);
  expect(models).toEqual(["served-model", "served-model"]);
  expect(cap.servedModel).toBe("served-model");
  expect(cap.summary.text).toBe("second try");
  expect(cap.attempts).toEqual([expect.objectContaining({ model: "served-model", reason: "unavailable", status: 503 })]);
  expect(cooled).toEqual([]);
});

test("wave 3: retryDelay — no Retry-After → 300–800 ms; '1' → 1000 ms; '0' → the jitter; '2' or garbage → null (no retry, straight to the fallback)", async () => {
  const { retryDelay } = await import("../src/gateway/forward.ts");
  expect(retryDelay(null, () => 0)).toBe(300);
  expect(retryDelay(null, () => 1)).toBe(800);
  expect(retryDelay("1", () => 0)).toBe(1000);
  expect(retryDelay("0", () => 0.5)).toBe(550);
  expect(retryDelay("2", () => 0)).toBeNull();
  expect(retryDelay("soon", () => 0)).toBeNull();
});

test("wave 3: two hops — the first model and the first hop fail (429 Retry-After 5: no retry), the second hop answers; both failures cooled, in order", async () => {
  fresh();
  const busy = { status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}', headers: { "retry-after": "5" } };
  byModel = { "served-model": busy, "hop-1": { status: 502, body: "{}" }, "hop-2": ok("from c") };
  const cooled: string[] = [];
  const hops = [{ ...resolved("anthropic"), model: "hop-1" }, { ...resolved("anthropic"), model: "hop-2" }, { ...resolved("anthropic"), model: "hop-3" }];
  const cap = await forward(req({ fallback: hops, retry: true, onAttempt: (a) => cooled.push(a.model) }), sink());
  // served-model: Retry-After 5 > 1 s skips the retry; hop-1 has no retry; hop-3 is past MAX_HOPS and never called
  expect(models).toEqual(["served-model", "hop-1", "hop-2"]);
  expect(cap.servedModel).toBe("hop-2");
  expect(cap.summary.text).toBe("from c");
  expect(cap.attempts.map((a) => [a.model, a.reason])).toEqual([["served-model", "rate_limited"], ["hop-1", "unavailable"]]);
  expect(cooled).toEqual(["served-model", "hop-1"]);
});

test("wave 3: reasoning tokens from completion_tokens_details (non-stream and stream) land on usage.reasoning; output keeps the full completion count", async () => {
  fresh();
  const usage = { prompt_tokens: 10, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 30 } };
  script = { status: 200, body: JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }) };
  const cap = await forward(req({ kind: "openai" }), sink());
  expect(cap.usage).toMatchObject({ input: 10, output: 50, reasoning: 30 });
  fresh();
  script = { contentType: "text/event-stream", frames: [chunk({ id: "c", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }), chunk({ id: "c", choices: [], usage }), chunk("[DONE]")] };
  const cap2 = await forward(req({ kind: "openai", body: { model: "x", stream: true, messages: [] } }), sink());
  expect(cap2.usage).toMatchObject({ output: 50, reasoning: 30 });
  fresh();
});

test("402: falls back at once (no same-model retry), the attempt keeps the provider's message, a final 402 keeps it in error.message", async () => {
  fresh();
  const msg = JSON.stringify({ error: { message: "Insufficient credits", code: 402 } });
  byModel = { "served-model": { status: 402, body: msg }, "fallback-model": ok("from b") };
  const cap = await forward(fallbackReq({ retry: true }), sink());
  expect(models).toEqual(["served-model", "fallback-model"]);
  expect(cap.attempts).toEqual([{ model: "served-model", provider: "anthropic", reason: "payment_required", status: 402, retryAfter: null, ms: expect.any(Number), message: "Insufficient credits" }]);
  fresh();
  script = { status: 402, body: msg };
  const last = await forward(req({}), sink());
  expect(last.error).toEqual({ code: "upstream.http_402", owner: "provider", retry: "never", status: 402, message: "Insufficient credits" });
});

// --- Outbound hardening Stage A: what the provider receives ------------------------

const SK = "sk-ant-abcdefghijklmnopqrstu"; // masked as sk-ant…rstu
const MASKED = expect.stringMatching(/^(key|file) SECRET_[0-9A-F]{12}$/);
const OUT = { maskSecrets: true, piiDetect: true, piiMaxChars: 100_000, ownSecrets: [] as string[] };
const anthropicOk = JSON.stringify({ id: "m", type: "message", role: "assistant", model: "served-model", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
const openaiOk = JSON.stringify({ id: "c", object: "chat.completion", model: "served-model", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
const loopBody = () => ({
  model: "x",
  max_tokens: 10,
  messages: [
    { role: "user", content: `key ${SK}` },
    { role: "assistant", content: [{ type: "tool_use", id: "a", name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: `file ${SK}` }, { type: "text", text: "ת.ז. 123456782 and dana@example.com" }] },
  ],
});
const deepFreeze = <T>(v: T): T => {
  if (v && typeof v === "object") for (const x of Object.values(v)) deepFreeze(x);
  return Object.freeze(v);
};

test("outbound: the provider gets markers in user text and tool results; the count and the PII scan ride on Captured; the input is not mutated", async () => {
  script = { body: anthropicOk };
  const body = deepFreeze(loopBody());
  const cap = await forward(req({ body, outbound: OUT }), sink());
  const got = received!.body as any;
  expect(got.messages[0].content).toEqual(MASKED);
  expect(got.messages[2].content[0].content).toEqual(MASKED);
  expect(cap.outboundMasked).toBe(2);
  const scan = await cap.piiScan;
  expect(scan).toEqual({ pii: { il_id: 1, email: 1 }, toolResultSecrets: 1, skipped: false }); // new content only: the first message is not scanned again
  for (const leak of ["123456782", "dana", SK]) expect(JSON.stringify(scan)).not.toContain(leak);
});

test("outbound off, or absent: the body goes as typed and Captured carries nothing", async () => {
  script = { body: anthropicOk };
  for (const outbound of [undefined, { ...OUT, maskSecrets: false, piiDetect: false }]) {
    const cap = await forward(req({ body: loopBody(), outbound }), sink());
    expect((received!.body as any).messages[0].content).toBe(`key ${SK}`);
    expect(cap.outboundMasked ?? null).toBeNull();
    expect(cap.piiScan).toBeUndefined();
  }
});

test("outbound: a translated body (anthropic client, openai provider) is masked in the shape sent, tool messages too", async () => {
  script = { body: openaiOk };
  await forward(req({ kind: "openai", format: "anthropic", body: loopBody(), outbound: OUT }), sink());
  const msgs = (received!.body as any).messages as any[];
  expect(msgs.find((m) => m.role === "user").content).toEqual(MASKED);
  expect(msgs.find((m) => m.role === "tool").content).toEqual(MASKED);
});

test("outbound: a fallback hop is masked too, and the count is the answering hop's", async () => {
  byModel = { "served-model": { status: 503, body: "{}" }, "fb-model": { body: anthropicOk } };
  try {
    const cap = await forward(req({ body: loopBody(), outbound: OUT, fallback: [{ ...resolved("anthropic"), model: "fb-model" }] }), sink());
    expect(models.slice(-2)).toEqual(["served-model", "fb-model"]);
    expect((received!.body as any).messages[0].content).toEqual(MASKED);
    expect(cap.outboundMasked).toBe(2);
  } finally {
    byModel = null;
  }
});

test("outbound: prepareBody reports the count through its third argument (0 for a clean body)", () => {
  const sent = { masked: 0 };
  prepareBody(req({ body: loopBody(), outbound: OUT }), undefined, sent);
  expect(sent.masked).toBe(2);
  const clean = req({ outbound: OUT });
  const out = prepareBody(clean, undefined, sent);
  expect(sent.masked).toBe(0);
  expect((out.messages as any[])[0].content).toBe("hi");
});

// --- Layer 2: the value comes back on the way to the client -------------------------

/** the marker a provider would see for SK, learned from a first call */
async function marker(): Promise<string> {
  script = { body: anthropicOk };
  await forward(req({ body: loopBody(), outbound: OUT }), sink());
  return (received!.body as any).messages[0].content.slice(4);
}
const pieces = (s: string, n: number) => s.match(new RegExp(`[^]{1,${n}}`, "g"))!;
const events = (text: string) => text.split("\n\n").flatMap((e) => { const d = e.split("\n").find((l) => l.startsWith("data: "))?.slice(6); return d && d !== "[DONE]" ? [JSON.parse(d)] : []; });
const anthropicFrames = (text: string, args: string, n: number) => [
  anthropicScript[0]!,
  anthropicScript[1]!,
  ...pieces(text, n).map((t) => sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })),
  anthropicScript[4]!,
  anthropicScript[5]!,
  ...pieces(args, n).map((t) => sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: t } })),
  ...anthropicScript.slice(8),
];
const openaiFrames = (text: string, args: string, n: number) => [
  ...pieces(text, n).map((t) => chunk({ id: "c1", choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })),
  chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "w", arguments: "" } }] }, finish_reason: null }] }),
  ...pieces(args, n).map((t) => chunk({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: t } }] }, finish_reason: null }] })),
  chunk({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  chunk({ id: "c1", choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } }),
  chunk("[DONE]"),
];
const anthropicOut = (text: string) => {
  const d = events(text).filter((e) => e.type === "content_block_delta");
  return { text: d.map((e) => e.delta.text ?? "").join(""), args: d.map((e) => e.delta.partial_json ?? "").join("") };
};
const openaiOut = (text: string) => {
  const d = events(text).map((e) => e.choices?.[0]?.delta ?? {});
  return { text: d.map((x) => x.content ?? "").join(""), args: d.map((x) => x.tool_calls?.[0]?.function.arguments ?? "").join("") };
};

test.each(["anthropic", "openai", "translated"] as const)("reveal: a %s stream split anywhere gives the client the value; what Commons keeps has the marker", async (mode) => {
  const m = await marker();
  const kind = mode === "anthropic" ? "anthropic" : "openai";
  for (const n of [1, 5, 500]) {
    script = { contentType: "text/event-stream", frames: (kind === "anthropic" ? anthropicFrames : openaiFrames)(`key is ${m}`, `{"content":"K=${m}"}`, n) };
    const s = sink();
    const cap = await forward(req({ kind, format: mode === "openai" ? "openai" : "anthropic", body: { ...loopBody(), stream: true }, outbound: OUT }), s);
    expect((mode === "openai" ? openaiOut : anthropicOut)(s.text())).toEqual({ text: `key is ${SK}`, args: `{"content":"K=${SK}"}` });
    expect(cap.error).toBeNull();
    expect(cap.summary.toolCalls[0]!.arguments).toEqual({ content: `K=${m}` });
    expect(JSON.stringify(cap.responseBody)).not.toContain(SK);
    expect(cap.usage.output).toBe(kind === "anthropic" ? 7 : 4);
  }
});

test.each(["anthropic", "openai", "translated"] as const)("reveal: a changed marker in a %s tool call ends in an error and the call is never complete", async (mode) => {
  const m = await marker();
  const kind = mode === "anthropic" ? "anthropic" : "openai";
  for (const n of [4, 500]) {
    script = { contentType: "text/event-stream", frames: (kind === "anthropic" ? anthropicFrames : openaiFrames)("ok", `{"content":"${m.slice(0, 14)}"}`, n) };
    const s = sink();
    const cap = await forward(req({ kind, format: mode === "openai" ? "openai" : "anthropic", body: { ...loopBody(), stream: true }, outbound: OUT }), s);
    const evs = events(s.text());
    expect(evs.at(-1).error.message).toMatch(/hidden secret/);
    expect((mode === "openai" ? openaiOut : anthropicOut)(s.text()).args).not.toContain("}");
    expect(evs.some((e) => e.type === "message_stop" || e.choices?.[0]?.finish_reason)).toBe(false);
    expect(s.text()).not.toContain("[DONE]");
    expect(cap.error).toMatchObject({ code: "outbound.marker_changed", owner: "commons" });
    expect(cap.usage.output).toBe(kind === "anthropic" ? 7 : 4); // drained: the call was billed
  }
});

test("reveal: non-stream answers of both formats and the translated one; a changed marker is a 502", async () => {
  const m = await marker();
  const a = (v: string) => JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: `t ${v}` }, { type: "tool_use", id: "x", name: "w", input: { c: v } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } });
  const o = (v: string) => JSON.stringify({ id: "c", choices: [{ index: 0, message: { role: "assistant", content: `t ${v}`, tool_calls: [{ id: "x", type: "function", function: { name: "w", arguments: JSON.stringify({ c: v }) } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  for (const [kind, format, make] of [["anthropic", "anthropic", a], ["openai", "openai", o], ["openai", "anthropic", o]] as const) {
    script = { body: make(m) };
    const s = sink();
    const cap = await forward(req({ kind, format, body: loopBody(), outbound: OUT }), s);
    expect(s.status).toBe(200);
    expect(s.text().split(SK)).toHaveLength(3);
    expect(s.text()).not.toContain(m);
    expect(JSON.stringify(cap.responseBody)).not.toContain(SK);
    script = { body: make(m.toLowerCase()) };
    const bad = sink();
    const failed = await forward(req({ kind, format, body: loopBody(), outbound: OUT }), bad);
    expect(bad.status).toBe(502);
    expect(JSON.parse(bad.text()).error.message).toMatch(/hidden secret/);
    expect(failed.error?.code).toBe("outbound.marker_changed");
  }
});

test("reveal: with no secret in the request the stream passes byte for byte", async () => {
  script = { contentType: "text/event-stream", frames: [": ping\n\n", ...anthropicScript] };
  const s = sink();
  await forward(req({ body: { model: "x", stream: true, messages: [{ role: "user", content: "hi" }] }, outbound: OUT }), s);
  expect(s.text()).toBe([": ping\n\n", ...anthropicScript].join(""));
});

const past = { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "S" }, { type: "tool_use", id: "t", name: "n", input: {} }] };
const chat = { messages: [{ role: "user", content: "q" }, past] };
const sentTo = (model: string, body: Record<string, unknown>, memoryBlocks: boolean, kind = "anthropic") =>
  prepareBody({ resolved: { model, provider: { kind } }, format: "anthropic", body, memoryBlocks, headers: {} } as any) as any;

test("memory blocks + thinking history: a preserved-thinking model is told to drop mismatched blocks; the client's own choice wins", () => {
  expect(sentTo("claude-sonnet-5-6", chat, true).thinking).toEqual({ type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  const own = { ...chat, thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "error" } } };
  expect(sentTo("claude-sonnet-5-6", own, true).thinking.block_binding.prefix_mismatch_behavior).toBe("error");
});

test("no drop_block without a stored block, without thinking in the history, on an older model, with thinking disabled, or translated", () => {
  expect(sentTo("claude-sonnet-5-6", chat, false).thinking).toBeUndefined();
  expect(sentTo("claude-sonnet-5-6", { messages: [chat.messages[0]] }, true).thinking).toBeUndefined();
  expect(sentTo("claude-sonnet-4-6", chat, true).thinking).toBeUndefined();
  expect(sentTo("claude-sonnet-5-6", { ...chat, thinking: { type: "disabled" } }, true).thinking).toEqual({ type: "disabled" });
  expect(JSON.stringify(sentTo("claude-sonnet-5-6", chat, true, "openai"))).not.toContain("block_binding");
});

test("withoutThinking: every thinking block goes, an emptied assistant message goes, the input is not mutated", () => {
  const body = { messages: [...chat.messages, { role: "assistant", content: [{ type: "redacted_thinking", data: "D" }] }] };
  const before = JSON.stringify(body);
  expect((withoutThinking(body) as any).messages).toEqual([chat.messages[0], { role: "assistant", content: [past.content[1]] }]);
  expect(JSON.stringify(body)).toBe(before);
});

test("drop_block adds its beta beside the client's own, once", async () => {
  script = { body: JSON.stringify({ type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 1 } }) };
  const send = async (beta: string) => {
    await forward(req({ body: { model: "x", ...chat }, resolved: { ...resolved("anthropic"), model: "claude-sonnet-5-6" }, memoryBlocks: true, headers: { "anthropic-beta": beta } }), sink());
    return received!.headers["anthropic-beta"];
  };
  expect(await send("context-1m-2025-08-07")).toBe("context-1m-2025-08-07,thinking-binding-controls-2026-08-01");
  expect(await send("thinking-binding-controls-2026-08-01")).toBe("thinking-binding-controls-2026-08-01");
});

test("prepareBody: the app's effort goes to OpenRouter only, never to Claude, and never over the client's own", () => {
  const to = (url: string, model: string, body: Record<string, unknown> = { model: "x", messages: [] }) => {
    const r = req({ kind: "openai", body });
    return prepareBody({ ...r, effort: "low", resolved: { ...r.resolved, model, provider: { ...r.resolved.provider, url } } });
  };
  const or = "https://openrouter.ai/api/v1";
  expect(to(or, "z-ai/glm-5.3").reasoning).toEqual({ effort: "low" });
  expect(to("http://127.0.0.1:1/v1", "z-ai/glm-5.3")).not.toHaveProperty("reasoning");
  expect(to(or, "anthropic/claude-sonnet-5-6")).not.toHaveProperty("reasoning"); // off by default there: "low" would turn it on
  expect(to(or, "z-ai/glm-5.3", { model: "x", messages: [], reasoning: { effort: "high" } }).reasoning).toEqual({ effort: "high" });
});
