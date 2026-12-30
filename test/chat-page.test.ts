import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ToolFrameFilter } from "../src/app/chat-loop.ts";
import { post } from "../ui/lib/api.js";
import { Chat } from "../ui/pages/chat.js";
import { textOf } from "./helpers/vnodes.ts";

// The chat page run in node over a fake server: `reply` answers POST chat, `messages` is what GET chats/:id has stored.
type Stored = { id: string; parent_id: string | null; role: string; parts: { type: string; text: string }[]; model: null; status: string; redact_count: number; request_id: null };
let messages: Stored[];
let sent: any[];
let reply: (body: any, signal: AbortSignal) => Response;
let page: any;
let tools: { general: string[]; space: string[] }; // what GET chat/tools offers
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
  tools = { general: [], space: [] };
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
    if (path === "chats/chat_in_space") return json(200, { chat: { conversation_id: "cv2", title: "S", space_id: "cook" }, messages: [], run: null, tasks: [], files: [] });
    if (path.startsWith("chat/tools")) return json(200, { tools: (path.includes("space=") ? tools.space : tools.general).map((name) => ({ name, description: "", group: name === "search_web" ? "search" : "tools" })), web: { searxng: true, extract: true } });
    if (path === "chats/chat_projectx") return json(200, { chat: { conversation_id: "cv3", title: "P", space_id: null, project: "WordJam" }, messages: [...messages], run: null, tasks: [], files: [] });
    if (path === "inbox") return json(200, { projects: ["Commons", "WordJam"] });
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

/** The first vnode of the page that `is` accepts. */
const node = (is: (n: any) => boolean) => (function find(n: any): any {
  if (Array.isArray(n)) return n.map(find).find(Boolean);
  if (!n || typeof n !== "object") return undefined;
  return is(n) ? n : find(n.props?.children);
})(page.render());
const button = (label: string) => node((n) => n.type === "button" && textOf(n) === label);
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

test("the day's spend cap: a stop card adds money and keeps the message; a client's own cap offers no button", async () => {
  const cap = (code: string) => () => json(403, { error: { message: "limit reached", type: "invalid_request_error", code } });
  reply = cap("client_spend_cap");
  send("hello");
  await tick(20);
  expect(shown()).toContain("limits.daily_usd");
  expect(button("Add $1 for today")).toBeUndefined();
  reply = cap("spend_cap");
  page.submit();
  await tick(20);
  const posted: unknown[] = [];
  const real = fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (url.endsWith("spend/allow") ? (posted.push(JSON.parse(String(init!.body))), json(200, {})) : real(url, init)));
  button("Add $1 for today").props.onClick();
  await tick(20);
  expect(posted).toEqual([{ usd: 1 }]);
  expect(shown()).toContain("Added. Send the message again.");
  expect(page.state.draft).toBe("hello");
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
  button("Regenerate").props.onClick();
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

const answer = (...frames: string[]) => new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
const toolFrame = 'event: commons.tool\ndata: {"id":"c1","name":"search_web","status":"ok","summary":"1 results"}\n\n';
const doneFrame = 'event: commons.done\ndata: {"message_id":"a2","conversation_id":"cv"}\n\n';

test("Search on and not used is said under the reply; used, or Search off, says nothing", async () => {
  tools.general = ["search_web"];
  await open("#/chat/chat_aaaaaaaa", "chat_aaaaaaaa");
  const ask = async (...frames: string[]) => {
    messages = messages.slice(0, 2);
    reply = () => (messages.push(row("u2", "a1", "user", "q"), row("a2", "u2", "assistant", "ok")), answer(...frames, doneFrame));
    send("q");
    await tick(20);
    const text = shown();
    messages = messages.slice(0, 2);
    await open("#/chat?new=1", null);
    await open("#/chat/chat_aaaaaaaa", "chat_aaaaaaaa");
    return text;
  };
  expect(await ask()).not.toContain("Search was on, not used");
  button("Search").props.onClick();
  expect(await ask()).toContain("Search was on, not used");
  expect(await ask(toolFrame)).not.toContain("Search was on, not used");
  button("Search").props.onClick();
});

test("a space without web search says so instead of dropping the button, and Tools counts only what the space offers", async () => {
  tools = { general: ["search_web", "wikipedia_lookup", "view_chat"], space: ["view_chat"] };
  await open("#/chat/chat_aaaaaaaa", "chat_aaaaaaaa");
  const summary = () => textOf(node((n) => n.type === "details" && n.props.class === "tools-picker").props.children).slice(0, 9);
  const pick = (name: string) => node((n) => n.type === "label" && textOf(n).trim() === name).props.children.flat().find((c: any) => c?.type === "input").props.onChange();
  pick("wikipedia_lookup");
  expect(summary()).toBe("Tools (1)");
  expect(shown()).not.toContain("No web search in this space");
  await open("#/chat/chat_in_space", "chat_in_space");
  await tick(20);
  expect(summary()).not.toContain("(");
  expect(node((n) => n.type === "a" && textOf(n) === "No web search in this space").props.href).toBe("#/spaces/cook");
});

test("the picker locks at 10, so a message never asks for more than the 12 tools the server takes", async () => {
  tools.space = ["search_web", ...Array.from({ length: 13 }, (_, i) => `tool_${i}`)];
  await open("#/chat/chat_in_space", "chat_in_space");
  await tick(20);
  const box = (i: number) => node((n) => n.type === "label" && textOf(n).trim() === `tool_${i}`).props.children.flat().find((c: any) => c?.type === "input").props;
  for (let i = 0; i < 9; i++) box(i).onChange();
  expect(box(9).disabled).toBe(false);
  expect(shown()).not.toContain("Up to 10 tools");
  box(9).onChange();
  expect(box(10).disabled).toBe(true);
  expect(box(0).disabled).toBe(false); // a picked one can still be taken off
  expect(shown()).toContain("Up to 10 tools");
  for (let i = 0; i < 10; i++) box(i).onChange();
});

test("Search stays on after a reload of the page", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  tools.general = ["search_web"];
  await open("#/chat/chat_aaaaaaaa", "chat_aaaaaaaa");
  button("Search").props.onClick();
  vi.resetModules();
  const fresh: any = new (await import("../ui/pages/chat.js")).Chat({ id: null, state: {}, tz: "UTC" } as never);
  page.componentWillUnmount();
  page = fresh;
  page.setState = (s: object) => Object.assign(page.state, s);
  page.componentDidMount();
  await tick(20);
  expect(button("Search").props["aria-pressed"]).toBe("true");
});

test("the Project picker lists known projects and no project before the first message; the pick goes with it, none sends null; then it is a label", async () => {
  reply = refuse;
  const select = () => node((n) => n.type === "select" && n.props["aria-label"] === "Project");
  expect(select()).toBeUndefined(); // the chat has messages: its project is fixed
  await open("#/chat?new=1", null);
  expect(select().props.children.flat().map(textOf)).toEqual(["No project", "Commons", "WordJam", "New project…"]);
  select().props.onChange({ target: { value: "WordJam" } });
  send("hello");
  await tick(20);
  expect(sent.at(-1).project).toBe("WordJam");
  expect(select()).toBeUndefined(); // the message is on screen: the pick is made
  await open("#/chat?new=1", null);
  select().props.onChange({ target: { value: "WordJam" } });
  select().props.onChange({ target: { value: "" } });
  send("again");
  await tick(20);
  expect(sent.at(-1).project).toBeNull();
  await open("#/chat/chat_projectx", "chat_projectx");
  expect(select()).toBeUndefined();
  expect(shown()).toContain("Project: WordJam");
  await open("#/chat?new=1", null);
  await open("#/chat/chat_in_space", "chat_in_space");
  expect(select()).toBeUndefined(); // a space has its own project
});
