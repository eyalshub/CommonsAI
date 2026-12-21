import { z } from "zod";
import type { ChatStore } from "./chats.ts";
import type { Config } from "./config.ts";
import { ApiError, parse } from "./dashboard/api.ts";
import { isMounted, openapiDocument, SCHEMAS, type Tool, type Tools } from "./tools/server.ts";
import type { Lookup } from "./tools/scrape/scrape.ts";
import { fetchUrl, searchWeb, type WebDeps } from "./tools/web/web.ts";

/** The tools a user may turn on in the app chat (G4): the two web tools and the mounted `/tools` families, one list the loop and the picker share. */
export type Source = { n: number; url: string; title: string };
export type ToolOutcome = { ok: boolean; text: string; summary: string; sources?: Source[] };
export type ToolCtx = { signal: AbortSignal; client: string; chatId: string; spaceId: string | null; nextSource(): number; ask(question: string, options: string[]): Promise<string> };
export type ChatTool = {
  name: string;
  description: string;
  parameters: object;
  group: "search" | "tools";
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolOutcome>;
};
export type ChatToolDeps = { config: Config; tools?: Tools; web?: WebDeps & { lookup?: Lookup }; chats?: ChatStore };

const SUMMARY_MAX = 300;
const WEB_SCHEMAS = {
  search_web: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(10).default(8) }).strict(),
  fetch_url: z.object({ url: z.string().min(1).max(2048) }).strict(),
};
const WEB_PARAMETERS = {
  search_web: { type: "object", properties: { query: { type: "string", maxLength: 300, description: "What to search for." }, limit: { type: "integer", minimum: 1, maximum: 10, description: "How many results (default 8)." } }, required: ["query"], additionalProperties: false },
  fetch_url: { type: "object", properties: { url: { type: "string", maxLength: 2048, description: "An http(s) page URL on the public internet." } }, required: ["url"], additionalProperties: false },
};
const CHAT_SCHEMAS = {
  search_chats: z.object({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(20).default(8) }).strict(),
  view_chat: z.object({ chat_id: z.string().min(1).max(64) }).strict(),
  create_tasks: z.object({ titles: z.array(z.string().min(1).max(200)).min(1).max(20) }).strict(),
  update_task: z.object({ id: z.string().min(1).max(64), status: z.enum(["open", "done"]).optional(), title: z.string().min(1).max(200).optional() }).strict().refine((a) => a.status !== undefined || a.title !== undefined, "give a status or a title"),
  ask_user: z.object({ question: z.string().min(1).max(500), options: z.array(z.string().min(1).max(100)).max(6).default([]) }).strict(),
};
const CHAT_PARAMETERS = {
  search_chats: { type: "object", properties: { query: { type: "string", maxLength: 200, description: "Text to look for in the messages." }, limit: { type: "integer", minimum: 1, maximum: 20, description: "How many messages (default 8)." } }, required: ["query"], additionalProperties: false },
  view_chat: { type: "object", properties: { chat_id: { type: "string", maxLength: 64, description: "A chat_id from search_chats." } }, required: ["chat_id"], additionalProperties: false },
  create_tasks: { type: "object", properties: { titles: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Short titles of the tasks to add to this chat's list." } }, required: ["titles"], additionalProperties: false },
  update_task: { type: "object", properties: { id: { type: "string", maxLength: 64, description: "A task id from create_tasks or update_task." }, status: { type: "string", enum: ["open", "done"] }, title: { type: "string", minLength: 1, maxLength: 200 } }, required: ["id"], additionalProperties: false },
  ask_user: { type: "object", properties: { question: { type: "string", maxLength: 500, description: "One short question for the user." }, options: { type: "array", maxItems: 6, items: { type: "string", maxLength: 100 }, description: "Optional answers to offer as buttons; the user may type another." } }, required: ["question"], additionalProperties: false },
};
/** The most characters of one chat view_chat returns. */
const VIEW_CHARS = 8000;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const failure = (message: string): ToolOutcome => ({ ok: false, text: `Error: ${message}`, summary: cut(message, SUMMARY_MAX) });

/** The most characters of one skill text load_skill returns. */
const SKILL_CHARS = 20_000;
const LOAD_SKILL_ARGS = z.object({ name: z.string().min(1).max(40), file: z.string().min(1).max(40).optional() }).strict();

/** Agent Spaces skills: built in for a space with skills, never in the picker (it is not in `chatTools`). A read error is a tool result, never a throw. */
export function loadSkillTool(read: (name: string, ref?: string) => string, names: string[]): ChatTool {
  return {
    name: "load_skill",
    description: "Load the full instructions of one skill by name, or one of its reference files. Use it only when the skill fits the request.",
    parameters: { type: "object", properties: { name: { type: "string", enum: names, description: "The skill to load." }, file: { type: "string", maxLength: 40, description: "A reference file of the skill, without .md." } }, required: ["name"], additionalProperties: false },
    group: "tools",
    async run(args) {
      let a;
      try {
        a = parse(LOAD_SKILL_ARGS, args);
      } catch (e) {
        return failure((e as Error).message);
      }
      try {
        const text = read(a.name, a.file);
        return { ok: true, text: text.length > SKILL_CHARS ? `${text.slice(0, SKILL_CHARS)}\n[cut: the skill text is longer than ${SKILL_CHARS} characters]` : text, summary: a.file ? `skill ${a.name} / ${a.file}` : `skill ${a.name}` };
      } catch (e) {
        return failure((e as Error).message);
      }
    },
  };
}

/** Everything the user could turn on right now, in a stable order: search first, then the mounted families. */
export function chatTools(deps: ChatToolDeps): ChatTool[] {
  const out: ChatTool[] = [];
  const web = deps.config.tools.web;
  if (web?.enabled) {
    out.push({
      name: "search_web",
      description: "Search the web. Returns numbered results ([n] title, url, snippet); cite them as [n].",
      parameters: WEB_PARAMETERS.search_web,
      group: "search",
      async run(args, ctx) {
        let a;
        try {
          a = parse(WEB_SCHEMAS.search_web, args);
        } catch (e) {
          return failure((e as Error).message);
        }
        try {
          const hits = await searchWeb(web, a.query, a.limit, ctx.signal, deps.web);
          if (!hits.length) return { ok: true, text: "No results.", summary: "no results" };
          const sources = hits.map((h) => ({ n: ctx.nextSource(), url: h.url, title: h.title }));
          const text = sources.map((s, i) => `[${s.n}] ${s.title}\n${s.url}\n${hits[i]!.snippet}`).join("\n\n");
          return { ok: true, text: cut(text, web.max_chars), summary: `${hits.length} results`, sources };
        } catch (e) {
          return failure((e as Error).message);
        }
      },
    });
    out.push({
      name: "fetch_url",
      description: "Read the main text of one web page. Returns it as a numbered source; cite it as [n].",
      parameters: WEB_PARAMETERS.fetch_url,
      group: "search",
      async run(args, ctx) {
        let a;
        try {
          a = parse(WEB_SCHEMAS.fetch_url, args);
        } catch (e) {
          return failure((e as Error).message);
        }
        try {
          const page = await fetchUrl(web, a.url, ctx.signal, deps.web);
          const source = { n: ctx.nextSource(), url: page.url, title: page.title };
          return { ok: true, text: cut(`[${source.n}] ${page.title}\n${page.url}\n\n${page.text}`, web.max_chars), summary: cut(page.title, SUMMARY_MAX), sources: [source] };
        } catch (e) {
          return failure((e as Error).message);
        }
      },
    });
  }
  const chats = deps.chats;
  if (chats) {
    out.push({
      name: "search_chats",
      description: "Search the messages of past chats in this app, in this chat's space only (Open WebUI chats are not here). Returns chat_id, title, who wrote it and a snippet.",
      parameters: CHAT_PARAMETERS.search_chats,
      group: "tools",
      async run(args, ctx) {
        let a;
        try {
          a = parse(CHAT_SCHEMAS.search_chats, args);
        } catch (e) {
          return failure((e as Error).message);
        }
        const hits = chats.searchText(a.query, a.limit, ctx.spaceId);
        return { ok: true, text: hits.length ? JSON.stringify(hits) : "No messages found.", summary: `${hits.length} messages found` };
      },
    });
    out.push({
      name: "view_chat",
      description: "Read one past chat of this app as text, by chat_id (from search_chats).",
      parameters: CHAT_PARAMETERS.view_chat,
      group: "tools",
      async run(args, ctx) {
        let a;
        try {
          a = parse(CHAT_SCHEMAS.view_chat, args);
        } catch (e) {
          return failure((e as Error).message);
        }
        const v = chats.view(a.chat_id, VIEW_CHARS, ctx.spaceId);
        return v ? { ok: true, text: JSON.stringify(v), summary: cut(`read "${v.title ?? a.chat_id}"`, SUMMARY_MAX) } : failure("chat not found");
      },
    });
  }
  if (chats) {
    // the whole list comes back each time, so the model never has to remember it
    const listed = (chatId: string): ToolOutcome => {
      const list = chats.tasks(chatId);
      const done = list.filter((x) => x.status === "done").length;
      return { ok: true, text: JSON.stringify(list), summary: `${list.length} tasks: ${done} done, ${list.length - done} open` };
    };
    out.push({
      name: "create_tasks",
      description: "Add tasks to this chat's task list (up to 20 at a time, 100 in all). Returns the whole list with ids.",
      parameters: CHAT_PARAMETERS.create_tasks,
      group: "tools",
      async run(args, ctx) {
        let a;
        try {
          a = parse(CHAT_SCHEMAS.create_tasks, args);
          chats.addTasks(ctx.chatId, a.titles, new Date().toISOString());
        } catch (e) {
          return failure((e as Error).message);
        }
        return listed(ctx.chatId);
      },
    });
    out.push({
      name: "update_task",
      description: "Mark a task of this chat done or open again, or rename it. Returns the whole list.",
      parameters: CHAT_PARAMETERS.update_task,
      group: "tools",
      async run(args, ctx) {
        let a;
        try {
          a = parse(CHAT_SCHEMAS.update_task, args);
        } catch (e) {
          return failure((e as Error).message);
        }
        const { id, ...patch } = a;
        return chats.setTask(ctx.chatId, id, patch, new Date().toISOString()) ? listed(ctx.chatId) : failure("task not found");
      },
    });
  }
  out.push({
    name: "ask_user",
    description: "Ask the user one question and wait for the answer, when you cannot go on without it. Offer options when the answer is a choice.",
    parameters: CHAT_PARAMETERS.ask_user,
    group: "tools",
    async run(args, ctx) {
      let a;
      try {
        a = parse(CHAT_SCHEMAS.ask_user, args);
      } catch (e) {
        return failure((e as Error).message);
      }
      const answer = await ctx.ask(a.question, a.options); // rejects when the page left or nobody answered: the loop turns that into a tool error
      return { ok: true, text: `The user answered: ${answer}`, summary: cut(`asked: ${a.question} → ${answer}`, SUMMARY_MAX) };
    },
  });
  const tools = deps.tools;
  if (tools) {
    const doc = openapiDocument("", tools.mounted) as { paths: Record<string, { post: { description?: string; summary?: string; requestBody?: { content: { "application/json": { schema: object } } } } }> };
    for (const [path, { post }] of Object.entries(doc.paths)) {
      const name = path.replace(/^\//, "");
      if (!isMounted(name, tools.mounted)) continue;
      out.push({
        name,
        description: post.description ?? post.summary ?? name,
        parameters: post.requestBody?.content["application/json"].schema ?? { type: "object", properties: {} },
        group: "tools",
        async run(args, ctx) {
          let input: Record<string, unknown>;
          try {
            input = parse(SCHEMAS[name as Tool], args) as Record<string, unknown>;
          } catch (e) {
            return failure(e instanceof ApiError ? e.message : String(e));
          }
          const res = await tools.callTool(name as Tool, input, ctx.client, "chat");
          const body = res.body as { ok?: unknown; error?: unknown };
          const ok = res.status === 200 && body?.ok !== false;
          const text = res.status === 200 ? JSON.stringify(res.body) : `Error: ${String(body?.error ?? `HTTP ${res.status}`)}`;
          const limit = deps.config.tools.web?.max_chars ?? 12000;
          // a page the tool read is a source the reply can cite
          const url = typeof input.url === "string" ? input.url : null;
          const sources = ok && url ? [{ n: ctx.nextSource(), url, title: url }] : undefined;
          return { ok, text: cut(sources ? `[${sources[0]!.n}] ${url}\n${text}` : text, limit), summary: cut(ok ? text : String(body?.error ?? text), SUMMARY_MAX), ...(sources ? { sources } : {}) };
        },
      });
    }
  }
  return out;
}

/** The `tools` array of an OpenAI-format request. */
export const toolDefinitions = (tools: ChatTool[]) => tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));

let probed: { key: string; at: number; web: { searxng: boolean; extract: boolean } } | undefined;
const PROBE_MS = 10_000;
const reachable = async (url: string): Promise<boolean> => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1500) });
    return true; // any answer: the service is up
  } catch {
    return false;
  }
};

/** GET /chat/tools: the picker's list (`only` = a space's effective tools: nothing else is offered) and whether SearXNG and the extract service answer (probed at most every 10 s; both false while tools.web is off). */
export async function toolsState(deps: ChatToolDeps, only?: string[]): Promise<{ tools: { name: string; description: string; group: "search" | "tools" }[]; web: { searxng: boolean; extract: boolean } }> {
  const web = deps.config.tools.web;
  let state = { searxng: false, extract: false };
  if (web?.enabled) {
    const key = `${web.searxng_url}|${web.extract_url}`;
    if (!probed || probed.key !== key || Date.now() - probed.at > PROBE_MS) probed = { key, at: Date.now(), web: { searxng: await reachable(web.searxng_url), extract: await reachable(web.extract_url) } };
    state = probed.web;
  }
  return { tools: chatTools(deps).filter((t) => !only || only.includes(t.name)).map(({ name, description, group }) => ({ name, description, group })), web: state };
}
