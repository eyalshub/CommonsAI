import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToolFrameFilter } from "../src/dashboard/chat-loop.ts";
import { post } from "../ui/lib/api.js";
import { Chat } from "../ui/pages/chat.js";
import { textOf } from "./helpers/vnodes.ts";

// The chat page run in node over a fake server: `reply` answers POST chat, `messages` is what GET chats/:id has stored.
type Stored = { id: string; parent_id: string | null; role: string; parts: { type: string; text: string }[]; model: null; status: string; redact_count: number; request_id: null };
let messages: Stored[];
let sent: any[];
let reply: (body: any, signal: AbortSignal) => Response;
let page: any;
const row = (id: string, parent_id: string | null, role: string, text: string, status = "done"): Stored => ({ id, parent_id, role, parts: [{ type: "text", text }], model: null, status, redact_count: 0, request_id: null });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const shown = () => textOf(page.render());

/** Opens the page at a hash, as app.js does on every hash change. */
async function open(hash: string, id: string | null) {
  page?.componentWillUnmount();
  (location as any).hash = hash;
  page = new Chat({ id, state: {}, tz: "UTC" } as never);
  page.setState = (s: object) => Object.assign(page.state, s); // never mounted: preact would only queue it
  page.componentDidMount();
  await tick(20);
}
const type = (text: string) => page.onInput({ target: { value: text } });
const send = (text: string) => (type(text), page.submit());

beforeEach(async () => {
  vi.useFakeTimers();
  messages = [row("u1", null, "user", "first question"), row("a1", "u1", "assistant", "first answer")];
  sent = [];
  vi.stubGlobal("location", { hash: "" });
  vi.stubGlobal("history", { replaceState: (_: unknown, __: string, h: string) => void ((location as any).hash = h) });
  vi.stubGlobal("document", { documentElement: { scrollHeight: 0 }, activeElement: null, body: null });
  for (const f of ["scrollTo", "addEventListener", "removeEventListener", "dispatchEvent"]) vi.stubGlobal(f, () => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = url.replace("/_commons/api/v1/", "");
    if (path === "chat") {
      const body = JSON.parse(String(init!.body));
      sent.push(body);
      return reply(body, init!.signal!);
    }
    if (path === "chats/chat_aaaaaaaa") return json(200, { chat: { conversation_id: "cv", title: "A", space_id: null }, messages: [...messages], run: null, tasks: [], files: [] });
    if (path === "models") return json(200, { catalog: [{ name: "x/y" }] });
    if (path === "chat/tools") return json(200, { tools: [], web: { searxng: true, extract: true } });
    if (path.startsWith("chats/")) return json(404, { error: "chat not found" });
    return json(200, { items: [] });
  });
  await open("#/chat?new=1", null);
  await open("#/chat/chat_aaaaaaaa", "chat_aaaaaaaa");
});
afterEach(() => {
  page.componentWillUnmount();
  page = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const refuse = () => json(429, { error: { message: "spend cap reached", type: "invalid_request_error", code: "client_spend_cap" } });

test("a refused message stays on screen with its reason, and its text goes back to the composer", async () => {
  reply = refuse;
  send("my long message");
  await tick(20);
  expect(shown()).toContain("first answer");
  expect(shown()).toContain("my long message");
  expect(shown()).toContain("spend cap reached");
  expect(page.state.draft).toBe("my long message");
  page.submit();
  await tick(20);
  expect(sent.map((b) => b.parent_id)).toEqual(["a1", "a1"]);
});

test("a refusal does not overwrite what was typed meanwhile", async () => {
  reply = refuse;
  send("first try");
  type("typed since");
  await tick(20);
  expect(page.state.draft).toBe("typed since");
});

test("a refused regenerate keeps the old reply, and the next message follows it", async () => {
  reply = refuse;
  const regen = (function find(n: any): any {
    if (Array.isArray(n)) return n.map(find).find(Boolean);
    if (!n || typeof n !== "object") return undefined;
    return n.type === "button" && textOf(n) === "Regenerate" ? n : find(n.props?.children);
  })(page.render());
  regen.props.onClick();
  await tick(20);
  expect(shown()).toContain("first answer");
  expect(shown()).toContain("spend cap reached");
  send("next");
  await tick(20);
  expect(sent.at(-1).parent_id).toBe("a1");
});

test("a message sent right after Stop waits for the stopped reply to be stored, then follows it", async () => {
  // the engine stores the partial reply a moment after the page leaves
  reply = (_b, signal) => {
    signal.addEventListener("abort", () => setTimeout(() => messages.push(row("u2", "a1", "user", "slow one"), row("a2", "u2", "assistant", "partial", "stopped")), 300));
    return new Response(new ReadableStream({ start: (c) => signal.addEventListener("abort", () => c.error(new Error("aborted"))) }), { headers: { "content-type": "text/event-stream" } });
  };
  send("slow one");
  await tick(20);
  page.stop();
  await tick(20);
  send("second message");
  expect(sent).toHaveLength(1);
  expect(page.state.draft).toBe("second message"); // kept, not lost
  await tick(1000);
  expect(shown()).toContain("partial");
  page.submit();
  await tick(20);
  expect(sent.at(-1).parent_id).toBe("a2");
  expect(shown()).toContain("second message");
});

test("the palette's model is picked while a chat is open, and the chat stays", async () => {
  await open("#/chat?model=x%2Fy", null);
  expect(page.state.model).toBe("x/y");
  expect(location.hash).toBe("#/chat/chat_aaaaaaaa");
});

test("an error object from the server reads as its message", async () => {
  vi.stubGlobal("fetch", async () => refuse());
  await expect(post("x", {})).rejects.toThrow("spend cap reached");
  vi.stubGlobal("fetch", async () => json(400, { error: "plain text" }));
  await expect(post("x", {})).rejects.toThrow("plain text");
});

test("ToolFrameFilter: the same text at every byte split, with \\n and \\r\\n; an empty tool_calls is no tool call", () => {
  const frame = (delta: object, nl: string) => `data: ${JSON.stringify({ choices: [{ delta }] })}${nl}${nl}`;
  for (const nl of ["\n", "\r\n"]) {
    const bytes = Buffer.from(frame({ content: "שלום" }, nl) + frame({ tool_calls: [{ index: 0 }] }, nl) + frame({ content: "a", tool_calls: null }, nl) + frame({ content: "b", tool_calls: [] }, nl));
    for (let i = 0; i <= bytes.length; i++) {
      const f = new ToolFrameFilter();
      const out = f.push(bytes.subarray(0, i)) + f.push(bytes.subarray(i));
      expect(out).toBe(frame({ content: "שלום" }, "\n") + frame({ content: "a", tool_calls: null }, "\n") + frame({ content: "b", tool_calls: [] }, "\n"));
      expect(f.flush()).toBe("");
    }
  }
});
