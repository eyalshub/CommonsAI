import { recordedByOf } from "./reflect.ts";
import { saveMemory, type SaveDeps } from "./save.ts";
import { memoryProject } from "./scope.ts";
import { COMMONS_CONVERSATION } from "../models/llm.ts";
import type { WorkerDeps } from "./worker.ts";

/** What opens a "remember that" message (Stage 2 §8), case-folded; it counts only at the start of the message. */
export const DIRECT_PREFIXES = [
  "remember that", "remember:", "please remember", "note that i",
  "תזכור ש", "תזכרי ש", "זכור ש", "תרשום לך ש", "תזכור:", "אל תשכח ש", "תזכרו ש",
];
const CONTENT_MAX = 1000;
const QUOTE_MAX = 300;
const TITLE_MAX = 80;
/** How far back a poll looks: long enough for a restart, and memory_saves keeps a turn from being saved twice. */
const LOOKBACK_MS = 24 * 3_600_000;

/** The text after a phrase that starts the message, or null. An English phrase must end at a word's end ("remember thatch" is not one). */
export function directText(prompt: string): string | null {
  const text = prompt.trim();
  const phrase = DIRECT_PREFIXES.find((p) => text.slice(0, p.length).toLowerCase() === p && !(/[a-z]$/.test(p) && /^[\p{L}\p{N}_]/u.test(text.slice(p.length))));
  if (!phrase) return null;
  const rest = phrase === "note that i" ? text.slice(phrase.length - 1) : text.slice(phrase.length); // "I" belongs to what is noted
  return rest.replace(/^[\s,:]+/, "").replace(phrase === "please remember" ? /^that\s+/i : /^$/, "").trim() || null;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * One scan for turns that start with a direct phrase: each is saved at once, without waiting for a quiet conversation, and never refused (the judge
 * only names the kind and a duplicate or update), at the user level, except in a space, which never writes out of itself (spec §5.2, §5.5). An agent's conversation is passed over, whatever its project. A failed save is logged and tried again on the next poll. Returns how many turns were saved.
 */
export async function directOnce(deps: WorkerDeps): Promise<number> {
  if (!deps.direct) return 0;
  const { db } = deps.reflect;
  const since = new Date(Date.parse(deps.reflect.now()) - LOOKBACK_MS).toISOString();
  const turns = db
    .prepare(
      `select t.id, t.conversation_id, t.prompt_text, c.project from requests r
       join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq
       join conversations c on c.id = t.conversation_id
       where r.at >= ? and r.origin = 'client' and t.prompt_text is not null and c.id != ?
         and coalesce(c.project, '') not in (select value from json_each(?))
         and not exists (select 1 from memory_saves s where s.source_conversation_id = t.conversation_id and s.idempotency_key = 'direct:' || t.id)
       order by r.at`,
    )
    .all(since, COMMONS_CONVERSATION, JSON.stringify(deps.skipProjects ?? [])) as { id: string; conversation_id: string; prompt_text: string; project: string | null }[];
  let saved = 0;
  for (const t of turns) {
    const text = directText(t.prompt_text);
    if (!text) continue;
    const content = oneLine(text).slice(0, CONTENT_MAX);
    if (recordedByOf(db, t.conversation_id, deps.reflect.clients)) continue; // an agent's words are not the user's order: reflection and its judge decide
    try {
      const save: SaveDeps = { ...deps.direct(t.conversation_id), source: "direct" };
      await saveMemory(save, {
        kind: "fact", title: content.slice(0, TITLE_MAX), content, project: memoryProject(t.project, deps.reflect.profileDefaults ?? []), quote: text.slice(0, QUOTE_MAX),
        source_conversation_id: t.conversation_id, idempotency_key: `direct:${t.id}`,
      });
      saved++;
    } catch (e) {
      deps.log({ code: "direct.save_failed", owner: "commons", retry: "backoff", message: e instanceof Error ? e.message : String(e) });
    }
  }
  return saved;
}
