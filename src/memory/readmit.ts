import { KEEP, rank, type Judge } from "./save.ts";
import type { MemoryKind, MemoryStore, RejectReason } from "./store.ts";

/** One row of the readmit list. `verdict` is what `applyReadmit` acts on, so the person edits it in the file before applying. */
export type Readmitted = { id: string; verdict: "keep" | "reject" | "silent"; reason: RejectReason | null; target: string | null; kind: MemoryKind; project: string | null; title: string; content: string };

/**
 * Stage 2 Task 10: the judge over the active rows from before the quote check (no quote), oldest first. Changes nothing. A duplicate is a reject
 * whose `target` stays: rows already refused in this pass are no neighbours, so two copies never remove each other. A silent judge keeps.
 */
export async function readmit(store: MemoryStore, judge: Judge): Promise<Readmitted[]> {
  const out: Readmitted[] = [];
  const refused = new Set<string>();
  for (const row of store.list({ state: "active" }).filter((r) => !r.quote).sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const near = rank(store.candidates(row.project).filter((r) => r.id !== row.id && !refused.has(r.id)), row, row.embedding).slice(0, KEEP).map((c) => c.row);
    const v = await judge({ kind: row.kind, title: row.title, content: row.content, project: row.project, valid_from: row.valid_from }, near, AbortSignal.timeout(30_000));
    const duplicate = v?.label === "duplicate" && near.some((n) => n.id === v.target);
    const reason = duplicate ? "duplicate" : v?.label === "one_off" ? "one_off" : v?.label === "reject" ? (v.reason ?? "other") : null;
    if (reason) refused.add(row.id);
    out.push({ id: row.id, verdict: !v ? "silent" : reason ? "reject" : "keep", reason, target: duplicate ? v!.target! : null, kind: row.kind, project: row.project, title: row.title, content: row.content });
  }
  return out;
}

/** Moves the list's rejects to `rejected`, with no model call: what the person approved is what happens. A row that changed since is skipped. */
export function applyReadmit(store: MemoryStore, list: Readmitted[]): { rejected: string[]; skipped: string[] } {
  const rejected: string[] = [];
  const skipped: string[] = [];
  store.tx(() => {
    for (const r of list.filter((x) => x.verdict === "reject")) {
      const row = store.get(r.id);
      if (row?.state !== "active" || row.content !== r.content) skipped.push(r.id);
      else rejected.push(store.withdraw(r.id, r.reason ?? "other", "cli").id);
    }
  });
  return { rejected, skipped };
}
