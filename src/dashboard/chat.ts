import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { ChatStore, type ChatMessage, type Part } from "../chats.ts";
import { conversationIdOf } from "../identity.ts";
import { complete, type OwnCallDeps } from "../llm.ts";
import { APP_SESSION_HEADER, appProfile } from "../profiles.ts";
import type { AppCall } from "../server.ts";
import { ApiError, parse } from "./api.ts";
import { SECURITY, type DashboardDeps } from "./http.ts";
import { logOf } from "./own.ts";

const IMAGES_MAX = 4;
const TEXT_MAX = 200_000;
/** 4 images of 5 MB and the text, with room for JSON; every other API route keeps its 1 MB. */
export const CHAT_BODY_LIMIT = 21 * 1024 * 1024;
const PartBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().max(200_000) }).strict(),
  z.object({ type: z.literal("image"), data_url: z.string().max(5_000_000, "an image is at most 5 MB").regex(/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$/, "an image is a png, jpeg, gif or webp data URL") }).strict(),
]);

/**
 * The Commons App's chat request (Stage 2, G3): the store holds the thread, so the page sends the parent and the new user message only.
 * `parts` absent = regenerate the reply to `parent_id`, a user message; otherwise `parent_id` is null (a new root) or a reply.
 */
export const ChatBody = z
  .object({
    chat_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    model: z.string().min(1).max(200),
    parent_id: z.string().min(1).max(64).nullable(),
    parts: z.array(PartBody).min(1).max(50).optional(),
  })
  .strict()
  .refine((b) => b.parts !== undefined || b.parent_id !== null, { message: "regenerate needs the user message's id", path: ["parent_id"] })
  .refine((b) => (b.parts ?? []).filter((p) => p.type === "image").length <= IMAGES_MAX, { message: `at most ${IMAGES_MAX} images`, path: ["parts"] })
  .refine((b) => !b.parts || b.parts.some((p) => p.type === "image" || p.text.trim() !== ""), { message: "the message is empty", path: ["parts"] }) // no empty paid call
  .refine((b) => (b.parts ?? []).reduce((n, p) => n + (p.type === "text" ? p.text.length : 0), 0) <= TEXT_MAX, { message: "a message is at most 200,000 characters of text", path: ["parts"] });

const textOf = (parts: Part[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n");
/** The most messages sent upstream. */
const THREAD_MAX = 400;
/** The most JSON bytes of messages sent upstream: the /v1 body limit a client would meet (server.ts BODY_LIMIT), so old images do not ride along on every turn. */
export const THREAD_BYTES = 20 * 1024 * 1024;

/**
 * The OpenAI messages for a branch (stored, so masked) plus the new user parts (as typed); a reply with no text is left out.
 * Only the newest messages that fit THREAD_MAX and THREAD_BYTES go (the last one always), starting with a user message.
 */
export function threadMessages(branch: ChatMessage[], extra?: Part[]): { role: string; content: string | object[] }[] {
  const all = [...branch.map((m) => ({ role: m.role, parts: m.parts })), ...(extra ? [{ role: "user" as const, parts: extra }] : [])]
    .filter((m) => m.role === "user" || textOf(m.parts) !== "")
    .map((m) =>
      m.parts.some((p) => p.type === "image")
        ? { role: m.role, content: m.parts.map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: p.data_url } })) }
        : { role: m.role, content: textOf(m.parts) },
    );
  // shortcut: the oldest messages drop past the caps; upgrade when a summarised context exists
  let start = all.length;
  for (let bytes = 2; start > 0 && all.length - start < THREAD_MAX; start--) {
    bytes += JSON.stringify(all[start - 1]).length + 1;
    if (bytes > THREAD_BYTES && start < all.length) break;
  }
  while (start < all.length - 1 && all[start]!.role !== "user") start++;
  return all.slice(start);
}

export const TITLE_SYSTEM = "Write a title of at most 6 words for this chat, in the chat's language. Reply with the title only.";

/** G5: one cheap side call naming a chat from its first exchange; null (logged) when there is no fast model or the call fails. Inputs are masked first. */
export async function chatTitle(deps: OwnCallDeps, firstUser: string, reply: string): Promise<string | null> {
  const model = deps.catalog.ofTier("fast", "openai")[0]?.model;
  if (!model) return null;
  try {
    const r = await complete(deps, { model, system: TITLE_SYSTEM, user: `${firstUser.slice(0, 2000)}\n\n${reply.slice(0, 2000)}`, maxTokens: 30, purpose: "title", timeoutMs: 15000, reasoning: "off" });
    const t = r.text.trim().replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "").trim().slice(0, 80);
    return t || null;
  } catch (e) {
    deps.log({ code: "title.failed", owner: "commons", retry: "never", message: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** One server-sent event. */
export const sseFrame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** The most of a non-SSE provider body kept to read its error message from; the rest is dropped. */
const ERROR_KEEP = 64 * 1024;
const MESSAGE_MAX = 500;

/** The provider's `error.message` (or a string `error`) from a JSON error body, best effort. */
function providerMessage(raw: Buffer): string | undefined {
  try {
    const j = JSON.parse(raw.toString()) as { error?: unknown; message?: unknown };
    const e = j?.error;
    if (typeof e === "string") return e;
    if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") return (e as { message: string }).message;
    if (typeof j?.message === "string") return j.message;
  } catch {
    // not JSON: no message
  }
  return undefined;
}

/**
 * POST /_commons/api/v1/chat (G1, G2): the body validated (400 naming the field), then the /v1 pipeline in-process under the app profile.
 * A refusal before the provider answers is JSON with its own status; otherwise one 200 event stream: `commons.route`, `commons.memory`
 * (when the context step ran), the provider's frames unchanged, then `commons.done`, and the response ends.
 * A provider answer that is not a 2xx event stream never reaches the page: its bytes are dropped and `commons.done` carries the error.
 */
export async function chatRoute(deps: DashboardDeps, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const b = parse(ChatBody, body);
  const chats = new ChatStore(deps.db, (t) => deps.store.maskCount(t));
  // every check before the paid call: a deleted chat, a parent from elsewhere, a turn in the wrong place
  if (chats.state(b.chat_id) === "deleted") throw new ApiError(404, `chat ${b.chat_id} not found`);
  const parent = b.parent_id === null ? undefined : chats.message(b.parent_id);
  if (b.parent_id !== null && (!parent || parent.chat_id !== b.chat_id)) throw new ApiError(404, `message ${b.parent_id} not found in this chat`);
  if (!b.parts && parent?.role !== "user") throw new ApiError(400, "parent_id: regenerate needs the user message's id");
  if (b.parts && parent?.role === "user") throw new ApiError(400, "parent_id: a new message follows a reply, or starts a branch with null");
  const messages = threadMessages(parent ? chats.branch(parent.id) : [], b.parts);
  const sentAt = new Date().toISOString();
  const matched = appProfile(deps.config);
  // set before any head, so the pipeline's JSON refusals carry them too
  for (const [k, v] of Object.entries({ ...SECURITY, "cache-control": "no-store" })) res.setHeader(k, v);
  const live = () => !res.destroyed && !res.writableEnded;
  let early: string[] = []; // commons.route and commons.memory, written right after the head
  let swallow = false; // the provider answered something other than a 2xx event stream
  const kept: Buffer[] = [];
  let keptBytes = 0;
  const open = () => {
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
    for (const f of early) if (live()) res.write(f);
    early = [];
  };
  const call: AppCall = {
    matched,
    headers: { "content-type": "application/json", accept: "text/event-stream", [matched.profile.session_header ?? APP_SESSION_HEADER]: b.chat_id },
    body: JSON.stringify({ model: b.model, messages, stream: true }),
    sink: {
      // the provider's status and content type are not passed on: the page always gets a 200 event stream
      writeHead: (status, headers) => {
        const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
        if (status < 200 || status > 299 || !type.includes("text/event-stream")) swallow = true;
        open();
      },
      write: (chunk) => {
        if (!swallow) {
          if (live()) res.write(chunk);
        } else if (keptBytes < ERROR_KEEP) {
          const part = Buffer.from(chunk).subarray(0, ERROR_KEEP - keptBytes);
          kept.push(part);
          keptBytes += part.length;
        }
      },
      end: () => {}, // commons.done ends the response
    },
    facts: {
      route: (f) => void early.push(sseFrame("commons.route", f)),
      memory: (f) => void early.push(sseFrame("commons.memory", f)),
      done: ({ text, ...f }) => {
        // stored only once the pipeline ran (a refusal before it stores nothing, so no orphan turn), and before the page check:
        // a reply the page stopped (or left) is kept as `stopped`
        let userMessageId = parent && !b.parts ? parent.id : null;
        let messageId: string | null = null;
        try {
          chats.ensure(b.chat_id, conversationIdOf(b.chat_id), b.model, new Date().toISOString());
          if (b.parts) userMessageId = chats.add({ chat_id: b.chat_id, parent_id: b.parent_id, role: "user", parts: b.parts, request_id: null, model: null, status: "done" }, sentAt).id;
          messageId = chats.add(
            { chat_id: b.chat_id, parent_id: userMessageId, role: "assistant", parts: [{ type: "text", text }], request_id: f.request_id, model: f.served_model, status: !live() || f.error?.code === "client.aborted" ? "stopped" : f.error ? "error" : "done" },
            new Date().toISOString(),
          ).id;
        } catch (e) {
          // the reply is still shown, with no id to branch from
          deps.event({ kind: "error", code: "chat.store_failed", owner: "commons", message: e instanceof Error ? e.message : String(e), conversationId: f.conversation_id });
        }
        if (messageId && !f.error && live()) void titleChat(deps, b.chat_id, f.conversation_id, (b.parts ?? parent?.parts ?? []), text);
        let error = f.error;
        if (error) {
          const raw = error.message ?? (kept.length ? providerMessage(Buffer.concat(kept)) : undefined);
          // masked before the cut, so a secret across the 500th character is never left half-shown
          error = {
            code: error.code,
            ...(error.status !== undefined ? { status: error.status } : {}),
            ...(raw !== undefined ? { message: deps.store.mask(raw).slice(0, MESSAGE_MAX) } : {}),
          };
        }
        if (!live()) return; // the page left: nobody to tell
        open();
        res.write(sseFrame("commons.done", { ...f, error, user_message_id: userMessageId, message_id: messageId }));
        res.end();
      },
    },
  };
  try {
    await deps.chat!(req, res, call);
  } finally {
    if (!res.writableEnded) res.end();
  }
}

/** After the first good reply of an untitled chat: the side call, then the title stored; never delays the done frame, never throws. */
async function titleChat(deps: DashboardDeps, chatId: string, conversationId: string, userParts: Part[], reply: string): Promise<void> {
  try {
    const row = deps.db.prepare("select title from chats where id = ? and deleted_at is null").get(chatId) as { title: string | null } | undefined;
    if (!row || row.title !== null) return;
    const user = deps.store.mask(userParts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"));
    const title = await chatTitle({ catalog: deps.catalog, store: deps.store, conversationId, log: logOf(deps) }, user, deps.store.mask(reply));
    if (title) new ChatStore(deps.db, (t) => deps.store.maskCount(t)).setTitleIfEmpty(chatId, title);
  } catch (e) {
    deps.event({ kind: "error", code: "title.failed", owner: "commons", message: e instanceof Error ? e.message : String(e) });
  }
}
