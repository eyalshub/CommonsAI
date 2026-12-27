import { createHash } from "node:crypto";
import { parseCsv } from "../tools/cookbook/import.ts";

/**
 * Prompt versions spec §4.2: the local routing test set. Items and labels live in `.commons/route-set/` (gitignored, they hold real
 * messages); `scripts/route-set.ts` builds and labels them, `scripts/route-eval.ts --set` scores a prompt version on them.
 * Docs: docs/routing-prompts/AGENTS.md ("Building the set").
 */

/** One test message: the first person message of a `commons-auto` chat (`db:<conversation_id>`) or a hand-written trap (`trap:<n>`). */
export type SetItem = { id: string; text: string; hasDocument: boolean; source: "db" | "trap" };
/** The correct answer for an item. `unclear`: a person could not tell what is asked. */
export type Label = { id: string; family: "chat" | "code" | "deep" | "unclear"; complexity: 1 | 2 | 3 | 4 | 5; note: string };

const LABEL_FAMILIES = new Set(["chat", "code", "deep", "unclear"]);
const HEADER = ["id", "preview", "proposed_family", "proposed_complexity", "family", "complexity", "note"];

/** `tune` (about 60%: read while writing a version, examples come from here) or `hold` (never read while tuning; the reported score). Fixed by id. */
export function splitOf(id: string): "tune" | "hold" {
  return createHash("sha256").update(id).digest()[0]! < 154 ? "tune" : "hold"; // 154/256 ≈ 0.60
}

const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** The table the user corrects: `family` and `complexity` start as the proposal; `preview` is the first 80 characters, whitespace collapsed. */
export function writeLabels(rows: { item: SetItem; proposed: Label }[]): string {
  const lines = rows.map(({ item, proposed: p }) =>
    [item.id, item.text.replace(/\s+/g, " ").trim().slice(0, 80), p.family, String(p.complexity), p.family, String(p.complexity), p.note].map(cell).join(","));
  return [HEADER.join(","), ...lines].join("\n") + "\n";
}

/** The corrected labels. Accepts an Excel save (BOM, CRLF, quoted fields); a row with an unknown family or a complexity outside 1–5 throws with its id. */
export function readLabels(csv: string): Label[] {
  const [head, ...rows] = parseCsv(csv.replace(/^﻿/, "")).filter((r) => r.some((c) => c.trim() !== ""));
  if (!head) return [];
  const col = (name: string) => {
    const i = head.map((h) => h.trim()).indexOf(name);
    if (i < 0) throw new Error(`labels.csv: no "${name}" column`);
    return i;
  };
  const [id, family, complexity, note] = [col("id"), col("family"), col("complexity"), col("note")];
  return rows.map((r) => {
    const f = (r[family] ?? "").trim();
    const c = Number((r[complexity] ?? "").trim());
    if (!LABEL_FAMILIES.has(f)) throw new Error(`labels.csv ${r[id]}: family "${f}" is not chat, code, deep or unclear`);
    if (!Number.isInteger(c) || c < 1 || c > 5) throw new Error(`labels.csv ${r[id]}: complexity "${r[complexity]}" is not 1-5`);
    return { id: (r[id] ?? "").trim(), family: f as Label["family"], complexity: c as Label["complexity"], note: (r[note] ?? "").trim() };
  });
}

/** The labeling model's instructions (plan Task 4): the same levels as the classifiers, plus `unclear`. Not a routing prompt: never versioned. */
export const LABEL_SYSTEM = `You label messages for a test set that measures a model router. For the user's message, decide what a careful person would say is the right routing, then reply with exactly one JSON object and nothing else:
{"family": "chat" | "code" | "deep" | "unclear", "complexity": 1-5, "reason": "<one short sentence>"}

family:
- code: about code: writing, fixing, reviewing or explaining code, scripts, queries, stack traces, configuration files, or reading a project's files.
- deep: needs sustained reasoning a quick answer would get wrong: multi-step analysis, a plan, a design or architecture, weighing options for a decision, a long or attached document.
- chat: everything else: questions, explanations (also of how known methods compare), looking something up, advice, writing or translating text, small talk, questions about AI tools.
- unclear: a person could not tell what is being asked.

complexity: the WEAKEST model that would answer it well.
1: any tiny model (greeting, thanks, one-line fact). 2: a small model (short explanation, short translation, one-line code change).
3: a solid cheap model (a few paragraphs, a short summary, a small function or fix). 4: the best cheap model (several connected steps, longer writing, code across functions, trade-offs).
5: only a strong, expensive model (hard multi-step reasoning, design, research across sources, long documents, a costly mistake).

Judge what the user means even with typos. The message may be in any language.`;
