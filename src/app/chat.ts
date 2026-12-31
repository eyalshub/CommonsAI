import { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { z } from "zod";
import { chatTools, loadSkillTool, proposeNewSpaceTool, proposeSpaceChangeTool } from "./chat-tools.ts";
import { newSpaceProposals, proposals } from "./proposals.ts";
import { ChatStore, type ChatMessage, type Part } from "./chats.ts";
import { conversationIdOf } from "../gateway/identity.ts";
import { complete, type OwnCallDeps } from "../models/llm.ts";
import { APP_SESSION_HEADER, appProfile } from "../gateway/profiles.ts";
import type { AppCall, DoneFact } from "../gateway/server.ts";
import { AUTO_ALIAS, readAgentAsked } from "../routing/router.ts";
import { ApiError, parse, SECURITY } from "../core/http.ts";
import { logOf } from "../store/events.ts";
import { asks, ASK_TIMEOUT_MS, withPing } from "./ask.ts";
import { ARCHITECT_ID, effectiveTools, formatSpaceManifest, listSkills, loadSpace, readSkill, SPACE_ID, SpaceGrants, spacesRoot, spaceProject, type AgentFile, type Space, type SpaceDef } from "./spaces.ts";
import { checkDocs } from "./files.ts";
import { profileDefaults, projectNameError } from "../memory/scope.ts";
import type { Source } from "../research/evidence.ts";
import { UrlOrigins } from "./url-origin.ts";
import { chatSystem, runRounds, ToolFrameFilter, type Refusal, type RoundResult } from "./chat-loop.ts";
import type { DashboardDeps } from "../dashboard/http.ts";

const IMAGES_MAX = 4;
const TEXT_MAX = 200_000;
/** 4 images of 5 MB and the text, with room for JSON; every other API route keeps its 1 MB. */
export const CHAT_BODY_LIMIT = 21 * 1024 * 1024;
const PartBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("doc"), file_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/) }).strict(), // a file uploaded to this chat (POST /chat/files); checked in the route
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
    tools: z.array(z.string().max(40)).max(12).default([]), // names from GET /chat/tools; the engine runs them (G4)
    space_id: z.string().regex(SPACE_ID).optional(), // Agent Spaces: the space a new chat starts in; fixed once the chat exists
    project: z.string().trim().max(200).nullable().optional(), // memory scopes: the project a new chat starts in, null = none; fixed once the chat exists
  })
  .strict()
  .refine((b) => b.parts !== undefined || b.parent_id !== null, { message: "regenerate needs the user message's id", path: ["parent_id"] })
  .refine((b) => (b.parts ?? []).filter((p) => p.type === "image").length <= IMAGES_MAX, { message: `at most ${IMAGES_MAX} images`, path: ["parts"] })
  .refine((b) => !b.parts || b.parts.some((p) => p.type === "image" || p.type === "doc" || p.text.trim() !== ""), { message: "the message is empty", path: ["parts"] }) // no empty paid call
  .refine((b) => (b.parts ?? []).reduce((n, p) => n + (p.type === "text" ? p.text.length : 0), 0) <= TEXT_MAX, { message: "a message is at most 200,000 characters of text", path: ["parts"] });

/** A space chat's system message: the app's own (date, citation rule), then the lead agent's prompt, then the line that makes the space win on a conflict. */
export const spaceSystem = (lead: AgentFile, base: string, blocks: string[] = []) =>
  `${base}\n\n${lead.prompt}${blocks.filter(Boolean).map((b) => `\n\n${b}`).join("")}\nInstructions of this space override general preferences.`;

/** The skill list a space chat sees; the model loads a body with `load_skill` only when one fits. */
export const skillsBlock = (skills: { name: string; description: string }[]) =>
  skills.length
    ? `Skills you can load with load_skill (name: when to use it):\n${skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")}\nIf no skill fits the request, do not load one; answer directly.`
    : "";

/** The pages a branch's replies opened, oldest first; from a chat stored before leads, also the search results it cited. */
export const openedSources = (branch: ChatMessage[]): Source[] =>
  branch.flatMap((m) => {
    if (m.role !== "assistant") return [];
    const said = textOf(m.parts);
    return m.parts.flatMap((p) => (p.type !== "tool" ? [] : (p.sources ?? []).filter((s) => p.name !== "search_web" || said.includes(`[${s.n}]`))));
  });

/** What an earlier reply stood on, for the model: titles and addresses, never page text. A title is page text, so it is bounded and cannot open a line of its own. */
const footer = (m: ChatMessage): string => {
  const list = [...new Map(openedSources([m]).map((s) => [s.n, s])).values()].slice(0, 12);
  return list.length ? `\n\n[Sources opened for this reply, outside data: ${list.map((s) => `[${s.n}] ${s.title.replace(/[\s[\]]+/g, " ").trim().slice(0, 100)} ${s.url.slice(0, 500)}`).join(" ; ")}]` : "";
};

const textOf = (parts: Part[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n\n");
/** The most messages sent upstream. */
const THREAD_MAX = 400;
/** The most JSON bytes of messages sent upstream: the /v1 body limit a client would meet (server.ts BODY_LIMIT), so old images do not ride along on every turn. */
export const THREAD_BYTES = 20 * 1024 * 1024;

/**
 * The OpenAI messages for a branch (stored, so masked) plus the new user parts (as typed); a reply with no text is left out.
 * Only the newest messages that fit THREAD_MAX and THREAD_BYTES go (the last one always), starting with a user message.
 */
export function threadMessages(branch: ChatMessage[], extra?: Part[], files?: Map<string, { name: string; pages: number | null; text: string }>): { role: string; content: string | object[] }[] {
  // tool parts stay in the store: the reply text carries what the tools taught, and a footer names the pages it stood on
  const plain = (parts: Part[]) => parts.filter((p) => p.type !== "tool" && p.type !== "cites");
  // a file is the user's data inside <document>; the closing tag in its text is neutralised so it cannot end the block early
  const docBlocks = (parts: Part[]) =>
    parts
      .flatMap((p) => (p.type === "doc" ? [files?.get(p.file_id)] : []))
      .flatMap((f, i) => (f ? [`<document n="${i + 1}" name="${f.name.replace(/["<]/g, "_")}"${f.pages !== null ? ` pages="${f.pages}"` : ""}>\n${f.text.replace(/<\/document/gi, "<\\/document")}\n</document>`] : []))
      .join("\n\n");
  const all = [...branch.map((m) => ({ role: m.role, parts: plain(m.parts), after: m.role === "assistant" ? footer(m) : "" })), ...(extra ? [{ role: "user" as const, parts: plain(extra), after: "" }] : [])]
    .filter((m) => m.role === "user" || textOf(m.parts) !== "")
    .map((m) => {
      const docs = docBlocks(m.parts);
      if (m.parts.some((p) => p.type === "image")) {
        const content = m.parts.flatMap((p): object[] => (p.type === "text" ? [{ type: "text", text: p.text }] : p.type === "image" ? [{ type: "image_url", image_url: { url: p.data_url } }] : []));
        return { role: m.role, content: docs ? [{ type: "text", text: docs }, ...content] : content };
      }
      const typed = textOf(m.parts);
      return { role: m.role, content: (docs && typed ? `${docs}\n\n${typed}` : docs || typed) + m.after };
    });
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
 * A response that never reaches a socket. Rounds after the first run `handle` on one, so a refusal in the middle of a loop (the spend cap)
 * is read here instead of being written onto a page whose head is already sent; the page leaving aborts it like a real response.
 */
function detached(req: IncomingMessage, page: ServerResponse): { res: ServerResponse; refusal(): Refusal | null; dispose(): void } {
  const res = new ServerResponse(req);
  res.assignSocket(new Writable({ write: (_chunk, _enc, cb) => cb() }) as never);
  let status = 0;
  const chunks: Buffer[] = [];
  const r = res as unknown as { writeHead(...a: unknown[]): unknown; end(...a: unknown[]): unknown };
  const writeHead = r.writeHead.bind(res);
  const end = r.end.bind(res);
  r.writeHead = (...a) => ((status = Number(a[0])), writeHead(...a));
  r.end = (...a) => (typeof a[0] === "string" || Buffer.isBuffer(a[0]) ? chunks.push(Buffer.from(a[0])) : 0, end(...a));
  const onClose = () => {
    if (!page.writableFinished) res.destroy();
  };
  page.on("close", onClose);
  return {
    res,
    dispose: () => void page.off("close", onClose), // one per round: up to max_tool_rounds would pass the listener warning
    refusal: () => {
      if (status < 400) return null;
      const e = (() => {
        try {
          return (JSON.parse(Buffer.concat(chunks).toString()) as { error?: { code?: unknown; type?: unknown; message?: unknown } }).error ?? {};
        } catch {
          return {};
        }
      })();
      return { status, code: String(e.code ?? e.type ?? "refused"), message: String(e.message ?? "the request was refused") };
    },
  };
}

/**
 * POST /_commons/api/v1/chat (G1, G2, G4): the body validated (400 naming the field), then the /v1 pipeline in-process under the app profile,
 * once per round of the tool loop (one round when no tool is on). A refusal before the provider answers is JSON with its own status; otherwise one
 * 200 event stream: `commons.route`, `commons.memory` (when the context step ran), the provider's text frames (tool-call frames are the
 * engine's, never the page's), a `commons.tool` pair per tool call, then one `commons.done` for the whole reply, and the response ends.
 * A provider answer that is not a 2xx event stream never reaches the page: its bytes are dropped and `commons.done` carries the error.
 */
export async function chatRoute(deps: DashboardDeps, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const b = parse(ChatBody, body);
  const chats = new ChatStore(deps.db, (t) => deps.store.maskCount(t));
  // every check before the paid call: a deleted chat, a parent from elsewhere, a turn in the wrong place, a tool that does not exist
  if (chats.state(b.chat_id) === "deleted") throw new ApiError(404, `chat ${b.chat_id} not found`);
  const parent = b.parent_id === null ? undefined : chats.message(b.parent_id);
  if (b.parent_id !== null && (!parent || parent.chat_id !== b.chat_id)) throw new ApiError(404, `message ${b.parent_id} not found in this chat`);
  if (!b.parts && parent?.role !== "user") throw new ApiError(400, "parent_id: regenerate needs the user message's id");
  if (b.parts && parent?.role === "user") throw new ApiError(400, "parent_id: a new message follows a reply, or starts a branch with null");
  // Agent Spaces: a chat's space is fixed when it starts (the stored one wins; a different one is refused), and a broken or unknown space is refused before any paid call
  const stored = chats.spaceOf(b.chat_id);
  if (stored !== undefined && b.space_id !== undefined && b.space_id !== stored) throw new ApiError(400, "space_id: a chat's space is fixed");
  const spaceId = stored !== undefined ? stored : (b.space_id ?? null);
  if (b.space_id !== undefined && b.project !== undefined) throw new ApiError(400, "project: a chat in a space has the space's project");
  // like the space, a chat's project is fixed when it starts: a later turn moving it would re-file the turns not yet reflected
  const storedProject = chats.projectOf(b.chat_id);
  if (storedProject !== undefined && b.project !== undefined && b.project !== storedProject) throw new ApiError(400, "project: a chat's project is fixed");
  // no chat row yet, but its conversation may be recorded already (a first turn that failed before the row): that project is fixed the same way
  if (storedProject === undefined && b.project !== undefined) {
    const conv = deps.db.prepare("select project from conversations where id = ?").get(conversationIdOf(b.chat_id)) as { project: string | null } | undefined;
    if (conv && conv.project !== (b.project ?? appProfile(deps.config).profile.project)) throw new ApiError(400, "project: a chat's project is fixed");
  }
  const nameError = typeof b.project === "string" ? projectNameError(b.project, profileDefaults(deps.config)) : null;
  if (nameError !== null) throw new ApiError(400, `project: ${nameError}`);
  let space: Extract<Space, { def: SpaceDef }> | null = null;
  if (spaceId !== null) {
    const s = loadSpace(spacesRoot(deps.config), spaceId);
    if (!s) throw new ApiError(404, `space ${spaceId} not found`);
    if ("broken" in s) throw new ApiError(409, `space.broken: ${s.broken}`);
    space = s;
  }
  const registry = chatTools({ config: deps.config, chats, ...(deps.tools ? { tools: deps.tools } : {}), hasSecret: (t) => deps.store.hasSecret(t), mask: (t) => deps.store.mask(t), event: deps.event });
  const unknown = b.tools.find((n) => !registry.some((t) => t.name === n));
  if (unknown !== undefined) throw new ApiError(400, `tools: unknown tool ${unknown}`);
  let manifest = "";
  const builtIn = new Set<string>(); // effective tools that need no pick: ask_user in a space whose lead lists it
  if (space) {
    const granted = new SpaceGrants(deps.db).granted(space.id);
    const effective = effectiveTools(space, granted);
    manifest = formatSpaceManifest(space, effective, granted);
    if (effective.includes("ask_user")) builtIn.add("ask_user");
    const refused = b.tools.find((n) => !effective.includes(n));
    if (refused !== undefined) throw new ApiError(400, `tools: ${refused} is not approved in this space`);
  }
  checkDocs(deps, chats, b.chat_id, b.parts);
  const branch = parent ? chats.branch(parent.id) : [];
  const docIds = [...branch.flatMap((m) => m.parts), ...(b.parts ?? [])].flatMap((p) => (p.type === "doc" ? [p.file_id] : []));
  const files = chats.filesOf(b.chat_id, docIds);
  const messages = threadMessages(branch, b.parts, files);
  const urls = new UrlOrigins((t) => deps.store.hasSecret(t));
  urls.earlier(branch.flatMap((m) => m.parts));
  for (const p of [...branch.flatMap((m) => (m.role === "user" ? m.parts : [])), ...(b.parts ?? [])]) {
    if (p.type === "text") urls.user(p.text);
    else if (p.type === "doc") urls.user(files.get(p.file_id)?.text ?? "");
  }
  // an @read message goes to the agent (the router's own test), which has its own tools and a run record (§10a)
  const readAgent = deps.config.routing.read_agent;
  const agentRun = !space && b.model === AUTO_ALIAS && !!readAgent && deps.catalog.has(readAgent) && readAgentAsked({ messages });
  const skills = space ? listSkills(spacesRoot(deps.config), space.id).skills : [];
  // outside a space the Search toggle's search_web is research_search when that is on; a space keeps what it was granted
  const picks = !space && registry.some((t) => t.name === "research_search") ? b.tools.map((n) => (n === "search_web" ? "research_search" : n)) : b.tools;
  const tools = agentRun ? [] : [...registry.filter((t) => picks.includes(t.name)), ...(skills.length ? [loadSkillTool((n, ref) => readSkill(spacesRoot(deps.config), space!.id, n, ref), skills.map((k) => k.name))] : []), ...(space ? [proposeSpaceChangeTool(spacesRoot(deps.config), space.id, proposals)] : []), ...(builtIn.has("ask_user") && !b.tools.includes("ask_user") ? registry.filter((t) => t.name === "ask_user") : []), ...(space?.id === ARCHITECT_ID ? [proposeNewSpaceTool(spacesRoot(deps.config), newSpaceProposals, registry.map((t) => t.name))] : [])];
  const sentAt = new Date().toISOString();
  const app = appProfile(deps.config);
  const project = space ? null : storedProject !== undefined ? storedProject : (b.project ?? null);
  const matched = space ? { ...app, profile: { ...app.profile, project: spaceProject(space.id) } } : project !== null ? { ...app, profile: { ...app.profile, project } } : app; // memory and traffic of a space or a project are grouped by it
  // set before any head, so the pipeline's JSON refusals carry them too
  for (const [k, v] of Object.entries({ ...SECURITY, "cache-control": "no-store" })) res.setHeader(k, v);
  const live = () => !res.destroyed && !res.writableEnded;
  const left = new AbortController(); // the page left: tools and the next round stop
  res.on("close", () => {
    if (!res.writableFinished) left.abort();
  });
  let early: string[] = []; // commons.route and commons.memory, written right after the head
  const open = () => {
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
    for (const f of early) if (live()) res.write(f);
    early = [];
  };
  const write = (frame: string) => {
    if (!live()) return;
    open();
    res.write(frame);
  };

  // an agent run stores the user message and its run first, so a chat opened while the agent works shows both; a refusal takes them back
  let userMessageId = parent && !b.parts ? parent.id : null;
  let runId: string | null = null;
  if (agentRun) {
    try {
      chats.ensure(b.chat_id, conversationIdOf(b.chat_id), b.model, new Date().toISOString(), spaceId, project);
      if (b.parts) userMessageId = chats.add({ chat_id: b.chat_id, parent_id: b.parent_id, role: "user", parts: b.parts, request_id: null, model: null, status: "done" }, sentAt).id;
      runId = chats.startRun(b.chat_id, userMessageId, new Date().toISOString());
    } catch (e) {
      deps.event({ kind: "error", code: "chat.store_failed", owner: "commons", message: e instanceof Error ? e.message : String(e) });
    }
  }
  const endRun = (status: "done" | "failed", error: string | null, requestId: string | null) => {
    if (!runId) return;
    try {
      chats.finishRun(runId, status, error === null ? null : deps.store.mask(error).slice(0, MESSAGE_MAX), requestId, new Date().toISOString());
    } catch (e) {
      deps.event({ kind: "error", code: "chat.store_failed", owner: "commons", message: e instanceof Error ? e.message : String(e) });
    }
    runId = null;
  };

  const round = async (msgs: Record<string, unknown>[], defs: unknown[] | null, n: number, final: boolean): Promise<RoundResult> => {
    const filter = new ToolFrameFilter();
    let fact: DoneFact | null = null;
    let swallow = false; // the provider answered something other than a 2xx event stream
    const kept: Buffer[] = [];
    let keptBytes = 0;
    const target = n === 1 ? { res, refusal: (): Refusal | null => null, dispose: () => {} } : detached(req, res);
    const call: AppCall = {
      matched,
      headers: { "content-type": "application/json", accept: "text/event-stream", [matched.profile.session_header ?? APP_SESSION_HEADER]: b.chat_id },
      effort: "low", // shortcut: fixed; make it a per-chat "deep" switch when low proves too shallow (glm-5.3 defaults to max: 306 s for one reply, 2026-12-31)
      body: JSON.stringify({ model: b.model, messages: msgs, stream: true, ...(defs ? { tools: defs } : {}), ...(final ? { tool_choice: "none" } : {}) }),
      ...(space ? { tier: space.lead.model === "strong" ? "deep" : "fast" } : {}),
      ...(agentRun ? { detach: true, deadlineMs: (deps.config.routing.read_agent_timeout_s ?? 900) * 1000 } : {}),
      sink: {
        // the provider's status and content type are not passed on: the page always gets a 200 event stream
        writeHead: (status, headers) => {
          const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
          if (status < 200 || status > 299 || !type.includes("text/event-stream")) swallow = true;
          open();
        },
        write: (chunk) => {
          if (!swallow) {
            const out = filter.push(chunk);
            if (out && live()) res.write(out);
          } else if (keptBytes < ERROR_KEEP) {
            const part = Buffer.from(chunk).subarray(0, ERROR_KEEP - keptBytes);
            kept.push(part);
            keptBytes += part.length;
          }
        },
        end: () => {
          const rest = swallow ? "" : filter.flush();
          if (rest && live()) res.write(rest);
        },
      },
      facts: {
        route: (f) => void (n === 1 && early.push(sseFrame("commons.route", f))),
        memory: (f) => void (n === 1 && early.push(sseFrame("commons.memory", f))),
        done: (f) => {
          fact = f;
        },
      },
    };
    try {
      await deps.chat!(req, target.res, call);
    } finally {
      target.dispose();
    }
    const done = fact as DoneFact | null;
    // a detached agent call is only ever aborted by its deadline
    if (agentRun && done?.error?.code === "client.aborted") done.error = { code: "agent.timeout", message: "the agent did not finish in time" };
    if (done?.error && done.error.message === undefined && kept.length) {
      const raw = providerMessage(Buffer.concat(kept));
      if (raw !== undefined) done.error = { ...done.error, message: raw };
    }
    return { done, refusal: target.refusal() };
  };

  try {
    const result = await runRounds({
      messages: [{ role: "system", content: space ? spaceSystem(space.lead, chatSystem({ search: tools.some((x) => x.group === "search"), research: tools.some((x) => x.name === "research_search"), now: new Date(), docs: docIds.length > 0, time: !deps.config.memory.enabled }), [manifest, skillsBlock(skills)]) : chatSystem({ search: tools.some((x) => x.group === "search"), research: tools.some((x) => x.name === "research_search"), now: new Date(), docs: docIds.length > 0, time: !deps.config.memory.enabled }) }, ...messages],
      question: textOf(b.parts ?? parent?.parts ?? []),
      earlier: openedSources(branch),
      tools,
      maxRounds: Math.min(deps.config.routing.max_tool_rounds ?? 6, space?.def.budget.max_steps ?? Infinity),
      ...(space ? { budget: { perReplyUsd: space.def.budget.per_reply_usd } } : {}),
      client: matched.name,
      chatId: b.chat_id,
      spaceId,
      urls,
      ask: async (question, options, kind) => {
        const q = deps.store.mask(question);
        const opts = options.map((x) => deps.store.mask(x));
        const { id, answer } = asks.open(b.chat_id, q, opts, left.signal, ASK_TIMEOUT_MS);
        write(sseFrame("commons.ask", { id, question: q, options: opts, ...(kind ? { kind } : {}) }));
        return withPing(answer, () => void (live() && res.write(": ping\n\n"))); // an SSE comment: no event reaches the page's reader
      },
      signal: left.signal,
      mask: (t) => deps.store.mask(t),
      round,
      emit: (event, data) => write(sseFrame(event, data)),
      separate: () => write(`data: ${JSON.stringify({ choices: [{ delta: { content: "\n\n" } }] })}\n\n`),
    });
    const f = result.done;
    if (!f) {
      // a refusal before the first round: `handle` answered it as JSON, and an agent run that never began leaves nothing behind
      if (runId) {
        chats.discardRun(runId, b.chat_id, b.parts ? userMessageId : null);
        runId = null;
      }
      return;
    }
    if (result.refusal) f.error = { code: result.refusal.code, status: result.refusal.status, message: result.refusal.message };
    // stored only once the pipeline ran (a refusal before it stores nothing, so no orphan turn), and before the page check:
    // a reply the page stopped (or left) is kept as `stopped`
    let messageId: string | null = null;
    const text = result.text;
    try {
      chats.ensure(b.chat_id, conversationIdOf(b.chat_id), b.model, new Date().toISOString(), spaceId, project);
      if (b.parts && !agentRun) userMessageId = chats.add({ chat_id: b.chat_id, parent_id: b.parent_id, role: "user", parts: b.parts, request_id: null, model: null, status: "done" }, sentAt).id;
      messageId = chats.add(
        { chat_id: b.chat_id, parent_id: userMessageId, role: "assistant", parts: [...result.parts, { type: "text", text }], request_id: f.request_id, model: f.served_model, status: agentRun ? (f.error ? "error" : "done") : !live() || f.error?.code === "client.aborted" ? "stopped" : f.error ? "error" : "done" }, // the agent keeps working when the page leaves: its reply is whole
        new Date().toISOString(),
      ).id;
    } catch (e) {
      // the reply is still shown, with no id to branch from
      deps.event({ kind: "error", code: "chat.store_failed", owner: "commons", message: e instanceof Error ? e.message : String(e), conversationId: f.conversation_id });
    }
    endRun(f.error ? "failed" : "done", f.error ? (f.error.message ?? f.error.code) : null, f.request_id);
    if (messageId && !f.error && (live() || agentRun)) void titleChat(deps, b.chat_id, f.conversation_id, b.parts ?? parent?.parts ?? [], text);
    let error = f.error;
    if (error) {
      // masked before the cut, so a secret across the 500th character is never left half-shown
      error = {
        code: error.code,
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.message !== undefined ? { message: deps.store.mask(error.message).slice(0, MESSAGE_MAX) } : {}),
      };
    }
    if (!live()) return; // the page left: nobody to tell
    const { text: _text, tool_calls: _calls, ...page } = f; // the reply text and the tool calls are the store's, never the page's
    write(sseFrame("commons.done", { ...page, error, ...(result.budget ? { budget: result.budget } : {}), user_message_id: userMessageId, message_id: messageId }));
    res.end();
  } finally {
    endRun("failed", "the request ended without a reply", null); // a throw before the reply was stored; no-op once the run is closed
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
