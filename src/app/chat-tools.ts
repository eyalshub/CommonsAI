import { z } from "zod";
import type { ChatStore } from "./chats.ts";
import type { Config } from "../core/config.ts";
import { ApiError, parse } from "../core/http.ts";
import type { NewSpaceStore, ProposalStore } from "./proposals.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { previewSpaceChange, SPACE_ID, SpaceError, validateProposedSpace } from "./spaces.ts";
import { isMounted, openapiDocument, SCHEMAS, type Tool, type Tools } from "../tools/server.ts";
import type { Lookup } from "../tools/scrape/scrape.ts";
import { getProfile, searchJobs, searchProfiles } from "../tools/web/linkedin.ts";
import { packageText, research, RESEARCH_CAP, sourceBlocks } from "../tools/research/research.ts";
import { jevPost } from "../routing/jev.ts";
import type { EventInput } from "../store/events.ts";
import { sourceKind, type Source, type SourceBook } from "../research/evidence.ts";
import { packPassages } from "../research/passages.ts";
import { checkUrl, fetchUrl, PageUnreadable, searchWeb, unreadable, type Page, type WebDeps } from "../tools/web/web.ts";
import { wikiLookup, wikiSearch } from "../tools/web/wikipedia.ts";

/** The tools a user may turn on in the app chat (G4): the two web tools and the mounted `/tools` families, one list the loop and the picker share. */
export type { Source };
/** `sources`: pages whose text is in `text`, citable by number; a source's own `text` when the result holds several pages. `leads`: pages a search only pointed at. */
export type ToolOutcome = { ok: boolean; text: string; summary: string; sources?: (Source & { text?: string })[]; leads?: { url: string; title: string }[] };
export type ToolCtx = { signal: AbortSignal; client: string; chatId: string; spaceId: string | null; book: SourceBook; topic: string; ask(question: string, options: string[], kind?: "url"): Promise<string> };
export type ChatTool = {
  name: string;
  description: string;
  parameters: object;
  group: "search" | "tools";
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolOutcome>;
};
export type ChatToolDeps = { config: Config; tools?: Tools; web?: WebDeps & { lookup?: Lookup }; chats?: ChatStore; jevFetch?: typeof fetch; hasSecret?: (text: string) => boolean; mask?: (text: string) => string; event?: (e: EventInput) => void };

const SUMMARY_MAX = 300;
const WEB_SCHEMAS = {
  search_web: z.object({ query: z.string().min(1).max(300), limit: z.number().int().min(1).max(10).default(8), language: z.enum(["he", "en"]).optional(), time_range: z.enum(["day", "month", "year"]).optional() }).strict(),
  fetch_url: z.object({ url: z.string().min(1).max(2048), query: z.string().min(1).max(300).optional() }).strict(),
};
const WEB_PARAMETERS = {
  search_web: { type: "object", properties: { query: { type: "string", maxLength: 300, description: "What to search for." }, limit: { type: "integer", minimum: 1, maximum: 10, description: "How many results (default 8)." }, language: { type: "string", enum: ["he", "en"], description: "Prefer results in this language." }, time_range: { type: "string", enum: ["day", "month", "year"], description: "Only results from the last day, month or year. Leave out unless the question needs fresh results." } }, required: ["query"], additionalProperties: false },
  fetch_url: { type: "object", properties: { url: { type: "string", maxLength: 2048, description: "An http(s) page URL on the public internet." }, query: { type: "string", maxLength: 300, description: "What to look for, in the page's own language: a long page comes back as the parts that match. Ask again with another query for other parts." } }, required: ["url"], additionalProperties: false },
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
/** The query without its phrase quotes; a quote inside a word stays (צה"ל). */
const unquoted = (q: string) => q.replace(/(^|[\s(:-])["“”]+|["“”]+(?=[\s),.]|$)/g, "$1").trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
/** Room for the label the loop puts before a result, so the pipeline's own cut (`tool_result_max_chars`) never lands inside it. */
const LABEL_ROOM = 60;
const roomOf = (config: Config, max: number) => Math.min(max, (config.routing?.tool_result_max_chars ?? Infinity) - LABEL_ROOM);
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

const PROPOSE_ARGS = z.object({ path: z.string().min(1).max(100), text: z.string().min(1).max(200_000) }).strict();

/** Agent Spaces: the lead proposes one file change to its own space. Built in (never in the picker, never for a sub-agent) and never writes: a valid proposal waits in `store` for the user's approval in the page. */
export function proposeSpaceChangeTool(root: string, spaceId: string, store: ProposalStore): ChatTool {
  return {
    name: "propose_space_change",
    description: "Propose a change to one file of this space: space.yaml, agents/<name>.md, skills/<name>/SKILL.md or skills/<name>/references/<file>.md. Give the whole new text of the file. It is checked and shown to the user; nothing is written until the user approves.",
    parameters: { type: "object", properties: { path: { type: "string", maxLength: 100, description: "space.yaml, agents/<name>.md, skills/<name>/SKILL.md or skills/<name>/references/<file>.md" }, text: { type: "string", maxLength: 200000, description: "The complete new text of the file." } }, required: ["path", "text"], additionalProperties: false },
    group: "tools",
    async run(args) {
      let a;
      try {
        a = parse(PROPOSE_ARGS, args);
      } catch (e) {
        return failure((e as Error).message);
      }
      try {
        const { expect, ...check } = previewSpaceChange(root, spaceId, a.path, a.text);
        if (!check.ok) return failure(`not proposed, fix and propose again: ${check.errors.join("; ")}`);
        const id = store.add({ spaceId, path: a.path, text: a.text, expect, check });
        const warned = check.warnings.length ? ` Warnings: ${check.warnings.join("; ")}.` : "";
        return { ok: true, text: `Proposal ${id} for ${a.path} is checked and waits for the user's approval; nothing is written yet.${warned}`, summary: `proposal ${id}: ${a.path}` };
      } catch (e) {
        return failure(e instanceof SpaceError ? e.message : (e as Error).message);
      }
    },
  };
}

const NEW_SPACE_ARGS = z
  .object({
    id: z.string().regex(SPACE_ID),
    space_yaml: z.string().min(1).max(200_000),
    agents: z.array(z.object({ name: z.string().max(100), content: z.string().max(200_000) }).strict()).min(1).max(6),
    skills: z.array(z.object({ name: z.string().max(100), content: z.string().max(200_000) }).strict()).max(20).default([]),
  })
  .strict();
const FILE_ITEM = (what: string) => ({ type: "array", items: { type: "object", properties: { name: { type: "string", maxLength: 100 }, content: { type: "string", maxLength: 200000, description: `The complete text of the ${what} file.` } }, required: ["name", "content"], additionalProperties: false } });

/** Space Architect only: the lead proposes a whole new space. Never writes: a valid proposal waits in `store` for the user's approval in the page. */
export function proposeNewSpaceTool(root: string, store: NewSpaceStore, knownTools: string[]): ChatTool {
  return {
    name: "propose_new_space",
    description: "Propose a new space: the whole text of space.yaml, every agents/<name>.md and optional skills/<name>/SKILL.md. It is checked and shown to the user; nothing is created until the user approves.",
    parameters: { type: "object", properties: { id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,39}$", description: "The new space id (also the folder name and the id in space.yaml)." }, space_yaml: { type: "string", maxLength: 200000, description: "The complete space.yaml." }, agents: { ...FILE_ITEM("agent"), minItems: 1, maxItems: 6 }, skills: { ...FILE_ITEM("SKILL.md"), maxItems: 20 } }, required: ["id", "space_yaml", "agents"], additionalProperties: false },
    group: "tools",
    async run(args) {
      let a;
      try {
        a = parse(NEW_SPACE_ARGS, args);
      } catch (e) {
        return failure((e as Error).message);
      }
      if (existsSync(join(root, a.id))) return failure(`space.exists: a space "${a.id}" already exists; pick another id and propose again`);
      const files = { spaceYaml: a.space_yaml, agents: a.agents, skills: a.skills };
      const check = validateProposedSpace(files, a.id, { knownTools });
      if (!check.ok) return failure(`not proposed, fix and propose again: ${check.errors.join("; ")}`);
      const id = store.add({ id: a.id, files, check });
      const warned = check.warnings.length ? ` Warnings: ${check.warnings.join("; ")}.` : "";
      return { ok: true, text: `Proposal ${id} for the new space ${a.id} is checked and waits for the user's approval; nothing is created yet.${warned}`, summary: `new-space ${id}: ${a.id}` };
    },
  };
}

const LANG_FIELD = { type: "string", pattern: "^[a-z]{2,3}(-x)?$", description: "Wikipedia language code (default en), e.g. he, de, fr." };
const WIKI_SCHEMAS = {
  wikipedia_search: z.object({ query: z.string().min(1).max(300), language: z.string().default("en"), limit: z.number().int().min(1).max(10).default(6) }).strict(),
  wikipedia_lookup: z.object({ query: z.string().min(1).max(300), language: z.string().default("en"), detail: z.enum(["brief", "standard", "full"]).default("standard") }).strict(),
};
const LINKEDIN_SCHEMAS = {
  linkedin_search_profiles: z.object({ query: z.string().min(1).max(300), count: z.number().int().min(1).max(20).default(10) }).strict(),
  linkedin_get_profile: z.object({ url: z.string().min(1).max(500) }).strict(),
  linkedin_search_jobs: z.object({ keywords: z.string().min(1).max(200), location: z.string().max(100).default(""), count: z.number().int().min(1).max(25).default(10) }).strict(),
};

/** One tool that parses its arguments, runs `fn`, and returns the result as JSON text; any failure is a tool error, never a throw. */
function jsonTool<S extends z.ZodTypeAny>(name: string, description: string, parameters: object, schema: S, fn: (a: z.infer<S>, ctx: ToolCtx) => Promise<{ value: unknown; summary: string; source?: { url: string; title: string } }>): ChatTool {
  return {
    name,
    description,
    parameters,
    group: "tools",
    async run(args, ctx) {
      try {
        const r = await fn(parse(schema, args), ctx);
        const sources = r.source ? [{ n: ctx.book.number(r.source.url), ...r.source }] : undefined;
        return { ok: true, text: cut(`${sources ? `[${sources[0]!.n}] ` : ""}${JSON.stringify(r.value)}`, 12000), summary: cut(r.summary, SUMMARY_MAX), ...(sources ? { sources } : {}) };
      } catch (e) {
        return failure((e as Error).message);
      }
    },
  };
}

/** Wikipedia: always offered (a fixed public host, no key). */
function wikiTools(deps: ChatToolDeps): ChatTool[] {
  const wd = { fetch: deps.web?.fetch };
  return [
    jsonTool("wikipedia_lookup", "Read one Wikipedia article. detail: brief (summary), standard (intro, default), full (whole text, cut). A disambiguation page returns its options. Use it for quick facts instead of search_web + fetch_url.",
      { type: "object", properties: { query: { type: "string", maxLength: 300, description: "An article title or topic." }, language: LANG_FIELD, detail: { type: "string", enum: ["brief", "standard", "full"] } }, required: ["query"], additionalProperties: false },
      WIKI_SCHEMAS.wikipedia_lookup, async (a, ctx) => {
        const art = await wikiLookup(a.query, a.language, a.detail, ctx.signal, wd);
        if (!art) return { value: { found: false }, summary: "no article found" };
        return "disambiguation" in art ? { value: art, summary: `${art.title}: ${art.options.length} options` } : { value: art, summary: art.title, source: { url: art.url, title: art.title } };
      }),
    jsonTool("wikipedia_search", "Search Wikipedia article titles. Returns title, snippet and url for each match.",
      { type: "object", properties: { query: { type: "string", maxLength: 300 }, language: LANG_FIELD, limit: { type: "integer", minimum: 1, maximum: 10 } }, required: ["query"], additionalProperties: false },
      WIKI_SCHEMAS.wikipedia_search, async (a, ctx) => {
        const hits = await wikiSearch(a.query, a.language, a.limit, ctx.signal, wd);
        return { value: hits, summary: `${hits.length} articles` };
      }),
  ];
}

/** LinkedIn: public data only, needs `tools.web` (SearXNG). Public profile pages are mostly behind login: expect names and headlines. */
function linkedinTools(web: NonNullable<Config["tools"]["web"]>, deps: ChatToolDeps): ChatTool[] {
  const wd = deps.web ?? {};
  const count = (max: number) => ({ type: "integer", minimum: 1, maximum: max });
  const count0 = (r: Record<string, unknown>) => (Array.isArray(r.results) ? r.results.length : 0);
  return [
    jsonTool("linkedin_search_profiles", "Search public LinkedIn profiles by name, role, company or place (\"Silverfort security engineer\"). Returns url, name, headline, snippet. A result with a note means the search engines are rate-limited: do not repeat the search.",
      { type: "object", properties: { query: { type: "string", maxLength: 300 }, count: count(20) }, required: ["query"], additionalProperties: false },
      LINKEDIN_SCHEMAS.linkedin_search_profiles, async (a, ctx) => {
        const r = await searchProfiles(web, a.query, a.count, ctx.signal, wd);
        return { value: r, summary: `${count0(r)} profiles` };
      }),
    jsonTool("linkedin_get_profile", "Read the public data of one LinkedIn profile (https://www.linkedin.com/in/<name>). LinkedIn often refuses: then name and headline come from search.",
      { type: "object", properties: { url: { type: "string", maxLength: 500 } }, required: ["url"], additionalProperties: false },
      LINKEDIN_SCHEMAS.linkedin_get_profile, async (a, ctx) => {
        const r = await getProfile(web, a.url, ctx.signal, wd);
        return { value: r, summary: String(r.name ?? r.error ?? "profile") };
      }),
    jsonTool("linkedin_search_jobs", "Search LinkedIn job postings by role or company, with an optional place or \"Remote\". Returns url, title, company, location, posted.",
      { type: "object", properties: { keywords: { type: "string", maxLength: 200 }, location: { type: "string", maxLength: 100 }, count: count(25) }, required: ["keywords"], additionalProperties: false },
      LINKEDIN_SCHEMAS.linkedin_search_jobs, async (a, ctx) => {
        const r = await searchJobs(web, a.keywords, a.location, a.count, ctx.signal, wd);
        return { value: r, summary: `${count0(r)} jobs` };
      }),
  ];
}

/** One page: the extract service, then once the scrape service when it is on and the page may only have refused the first reader. */
async function readPage(web: NonNullable<Config["tools"]["web"]>, url: string, query: string, ctx: ToolCtx, deps: ChatToolDeps): Promise<Page> {
  try {
    return await fetchUrl(web, url, ctx.signal, deps.web);
  } catch (e) {
    // in a space geo_scrape needs its own grant, so it is never used behind the user's back there
    if (!(e instanceof PageUnreadable) || !e.retry || !deps.tools?.mounted.scrape || ctx.spaceId !== null || ctx.signal.aborted) throw e;
    const { href } = await checkUrl(url, deps.web?.lookup);
    const asked = query.trim().slice(-300);
    const res = await deps.tools.callTool("geo_scrape", { url: href, ...(asked ? { query: asked } : {}) }, ctx.client, "chat");
    const b = res.body as { ok?: unknown; markdown?: unknown; title?: unknown };
    if (res.status !== 200 || b?.ok !== true || typeof b.markdown !== "string" || unreadable(b.markdown)) throw e;
    // not kept: the scrape service already chose the parts for this query
    return { url: href, title: typeof b.title === "string" && b.title ? b.title.replace(/\s+/g, " ").slice(0, 300) : href, text: b.markdown, date: null };
  }
}

const RESEARCH_SCHEMA = z.object({ question: z.string().min(1).max(1000), queries: z.array(z.string().min(1).max(300)).min(1).max(4), time_range: z.enum(["day", "month", "year"]).optional() }).strict();
const RESEARCH_PARAMETERS = { type: "object", properties: { question: { type: "string", maxLength: 1000, description: "The full question." }, queries: { type: "array", minItems: 1, maxItems: 4, items: { type: "string", maxLength: 300 }, description: "Short search queries." }, time_range: WEB_PARAMETERS.search_web.properties.time_range }, required: ["question", "queries"], additionalProperties: false };
/** Jev's share of a research call may be longer than a routing decision's. */
const RESEARCH_JEV_MS = 4000;
/** Hits asked of each query before they are merged and cut to 20. */
const RESEARCH_HITS = 10;

function researchTool(web: NonNullable<Config["tools"]["web"]>, deps: ChatToolDeps): ChatTool {
  const jev = deps.config.routing?.jev;
  return {
    name: "research_search",
    description: 'Research the web in one call. Give the full question and 1-4 short search queries. Returns numbered sources with the passages that answer; cite them as [n]. Say what "not covered" lists. Write the queries in more than one language: the question\'s language, English, and the language of the subject when it has one. Answer in the user\'s language.',
    parameters: RESEARCH_PARAMETERS,
    group: "search",
    async run(args, ctx) {
      let a;
      try {
        a = parse(RESEARCH_SCHEMA, args);
      } catch (e) {
        return failure((e as Error).message);
      }
      try {
        const o = await research(a, {
          search: (q, filters) => searchWeb(web, q, RESEARCH_HITS, ctx.signal, deps.web, filters),
          read: (url, q) => readPage(web, url, q, ctx, deps),
          ask: jev ? (state, questions) => jevPost(jev, state, questions, { timeoutMs: Math.max(jev.timeout_ms, RESEARCH_JEV_MS), signal: ctx.signal, ...(deps.jevFetch ? { fetchImpl: deps.jevFetch } : {}) }) : null,
          hasSecret: deps.hasSecret ?? (() => false),
          mask: deps.mask ?? ((t) => t),
          book: ctx.book,
        });
        ctx.topic = `${ctx.topic} ${a.queries.join(" ")}`.slice(-1000);
        deps.event?.({ kind: "tool", code: "tools.research", json: o.stats });
        const cap = RESEARCH_CAP - LABEL_ROOM;
        const blocks = sourceBlocks(o, cap);
        return {
          ok: true,
          text: packageText(o, cap),
          summary: `${o.sources.length} sources from ${o.stats.pagesRead} pages${o.stats.jevError ? ", ranked without Jev" : ""}${o.refused.length ? ", partial coverage" : ""}`,
          sources: o.sources.map((s, i) => ({ n: s.n, url: s.url, title: s.title, text: blocks[i]! })),
          ...(o.leads.length ? { leads: o.leads.map((l) => ({ url: l.url, title: l.title })) } : {}),
        };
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
    const room = roomOf(deps.config, web.max_chars);
    out.push({
      name: "search_web",
      description: "Search the web. Returns leads (title, url, site kind, date, snippet), not sources: open a page with fetch_url before you state or cite anything from it.",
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
          const ask = (q: string) => searchWeb(web, q, a.limit, ctx.signal, deps.web, a);
          const plain = unquoted(a.query);
          let { hits, refused } = await ask(a.query);
          ctx.topic = `${ctx.topic} ${a.query}`.slice(-1000);
          const loosened = !hits.length && plain !== a.query && plain !== "";
          if (loosened) ({ hits, refused } = await ask(plain));
          if (!hits.length) return { ok: true, text: "No results.", summary: "no results" };
          let text = [
            "[Leads only: open a page before you state or cite anything from it.]",
            loosened ? "[Nothing matched the quoted query; these are for it without the quotes.]" : "",
            refused.length ? `[Partial coverage: ${refused.join(", ")} did not answer. Something missing here is not evidence that it does not exist.]` : "",
          ].filter(Boolean).join("\n");
          const leads: { url: string; title: string }[] = [];
          for (const h of hits) {
            const about = [sourceKind(h.url), h.date].filter(Boolean).join(", ");
            const item = `\n\n- ${h.title}\n${h.url}${about ? ` (${about})` : ""}\n${h.snippet}`;
            if (text.length + item.length > room) break; // a hit cut in half helps nobody
            text += item;
            leads.push({ url: h.url, title: h.title });
          }
          return { ok: true, text, summary: `${leads.length} results${refused.length ? ` (no answer from ${refused.join(", ")})` : ""}`, leads };
        } catch (e) {
          return failure((e as Error).message);
        }
      },
    });
    out.push({
      name: "fetch_url",
      description: "Read one web page. Returns the parts that match `query` as a numbered source; cite it as [n].",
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
          const page = await readPage(web, a.url, a.query ?? ctx.topic, ctx, deps);
          const source = { n: ctx.book.number(page.url), url: page.url, title: page.title };
          const twin = ctx.book.repeats(source.n, page.text);
          const head = [
            `[${source.n}] ${page.title}`,
            page.url,
            [page.date ? `Published: ${page.date}` : "Published: no date found", sourceKind(page.url)].filter(Boolean).join(" · "),
            twin ? `Note: most of this text is also in [${twin}]. They are one source, not two.` : "",
          ].filter(Boolean).join("\n");
          const part = packPassages(page.text, a.query ?? ctx.topic, Math.max(0, room - head.length - 60));
          return { ok: true, text: cut(`${head}\n\n${part.text}${part.truncated ? "\n\n[Parts of a longer page. Ask with another query for others.]" : ""}`, room), summary: cut(page.title, SUMMARY_MAX), sources: [source] };
        } catch (e) {
          return failure((e as Error).message);
        }
      },
    });
    if (web.research?.enabled && deps.config.routing?.jev) out.push(researchTool(web, deps));
  }
  out.push(...wikiTools(deps), ...(web?.enabled ? linkedinTools(web, deps) : []));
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
          const body = res.body as { ok?: unknown; error?: unknown; markdown?: unknown };
          if (name === "geo_scrape" && body?.ok === true && !input.section_id && typeof body.markdown === "string" && (!body.markdown.trim() || /robot check/.test(unreadable(body.markdown) ?? ""))) return failure("the page is empty or shows a robot check. It is not a source; use another page");
          const ok = res.status === 200 && body?.ok !== false;
          const text = res.status === 200 ? JSON.stringify(res.body) : `Error: ${String(body?.error ?? `HTTP ${res.status}`)}`;
          const limit = roomOf(deps.config, deps.config.tools.web?.max_chars ?? 12000);
          // a page the tool read is a source the reply can cite
          const url = typeof input.url === "string" ? input.url : null;
          const sources = ok && url ? [{ n: ctx.book.number(url), url, title: url }] : undefined;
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
    await fetch(url, { signal: AbortSignal.timeout(4000) }); // 1.5 s read a SearXNG busy with the chat's own searches as down (live demo 2026-12-31)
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
