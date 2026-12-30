import { complete, type OwnCallDeps } from "../models/llm.ts";
import { readRescope, rescopePrompt, type RescopeAnswer } from "./prompts.ts";
import { projectNameError } from "./scope.ts";
import type { MemoryKind, MemoryRow, MemoryStore } from "./store.ts";

/** One row of the rescope list. `to` is what `applyRescope` acts on (null = the user level), so the person edits it in the file before applying. */
export type Rescoped = { id: string; title: string; content: string; kind: MemoryKind; from: string; to: string | null; why: "model" | "silent" };

/** A hand-typed word for the user level: refused, so it never becomes a project's name; the file says JSON null. */
export const isUserWord = (to: unknown) => typeof to === "string" && /^\s*(user|global|null)\s*$/i.test(to);

/** A row rescope may move: an active one (its history and scheduled values follow), or a scheduled one with no live row (the worker saves it under its own project). */
export const movable = (r: MemoryRow) => r.state === "active" || (r.state === "scheduled" && r.superseded_by === null);

/** Memory scopes Task 6: a level for every movable row still under a profile default, oldest first. Changes nothing. */
export async function rescope(store: MemoryStore, ask: (row: MemoryRow, projects: string[]) => Promise<RescopeAnswer | null>, defaults: string[]): Promise<Rescoped[]> {
  const projects = [...new Set(store.list({}).flatMap((r) => (r.project !== null && !projectNameError(r.project, defaults) ? [r.project] : [])))].sort();
  const out: Rescoped[] = [];
  for (const row of store.list({}).filter((r) => movable(r) && r.project !== null && defaults.includes(r.project)).sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const v = await ask(row, projects);
    // a project the model did not name, or one nobody may file under, is no answer: the person decides
    const to = v?.level === "user" ? null : v?.project && !projectNameError(v.project, defaults) ? v.project : undefined;
    out.push({ id: row.id, title: row.title, content: row.content, kind: row.kind, from: row.project!, to: to ?? null, why: to === undefined ? "silent" : "model" });
  }
  return out;
}

/** The judge model as `rescope`'s ask; a failed call is a silent one. */
export const makeRescoper = (own: OwnCallDeps, model: string) => async (row: MemoryRow, projects: string[]): Promise<RescopeAnswer | null> => {
  try {
    const req = { model, ...rescopePrompt(row, projects), maxTokens: 1024, purpose: "judge" as const, timeoutMs: 30_000 };
    // reasoning off as the judge; a model where reasoning is mandatory answers 400 to that, so ask once more without
    const out = await complete(own, { ...req, reasoning: "off" }).catch((e) => (e?.code === "upstream.http_400" ? complete(own, req) : Promise.reject(e)));
    return readRescope(out.text);
  } catch {
    return null;
  }
};

/**
 * Moves what the reviewed list says, with no model call. Skipped: a row changed since the list was written, an unreviewed silent row
 * (never the user level by itself; name a project, or set `why` to "model" to accept the user level) and a name nobody may file under.
 */
export function applyRescope(store: MemoryStore, list: Rescoped[], defaults: string[]): { moved: string[]; skipped: string[] } {
  const moved: string[] = [];
  const skipped: string[] = [];
  store.tx(() => {
    for (const r of list) {
      const row = store.get(r.id);
      const to = typeof r.to === "string" ? r.to.trim() : r.to;
      const named = typeof to === "string" ? !isUserWord(to) && !projectNameError(to, defaults) : to === null && r.why !== "silent";
      if (!named || !row || !movable(row) || row.content !== r.content || row.project !== r.from) skipped.push(r.id);
      else moved.push(store.move(r.id, to, "cli").id);
    }
  });
  return { moved, skipped };
}
