import type { Format } from "../models/catalog.ts";

/** `routing.tool_trim`: above `over_chars` of messages, tool results older than the last `keep_rounds` assistant turns shrink to `keep_chars` (head and tail), `keep_rounds` turns at a time. */
export type ToolTrim = { over_chars: number; keep_rounds: number; keep_chars: number };

/**
 * Shortens old tool results in `msgs` in place (an array the caller already copied; the message objects are replaced, never edited). OpenAI format only:
 * Anthropic chats have an explicit prompt cache with a real discount that a changed prefix would lose. The rule reads only the list, so the same history
 * gives the same bytes on every request. The line between old and kept moves once every `keep_rounds` turns: moving it on every turn would change the
 * prefix, and lose the cache behind it, on every request. True when something changed.
 */
export function trimOldToolResults(msgs: Record<string, unknown>[], format: Format, t: ToolTrim): boolean {
  if (format !== "openai" || JSON.stringify(msgs).length <= t.over_chars) return false;
  const turns = msgs.flatMap((m, i) => (m?.role === "assistant" ? [i] : []));
  const old = Math.floor(Math.max(0, turns.length - t.keep_rounds) / t.keep_rounds) * t.keep_rounds; // whole batches only
  const cut = turns[old] ?? 0; // the oldest assistant turn kept whole: messages before it are old
  let changed = false;
  for (let i = 0; i < cut; i++) {
    const m = msgs[i]!;
    if (m.role !== "tool" || typeof m.content !== "string" || m.content.length <= t.keep_chars * 2) continue;
    const head = Math.ceil(t.keep_chars / 2);
    msgs[i] = { ...m, content: `${m.content.slice(0, head)}\n\n...[old tool result, ${m.content.length - t.keep_chars} chars removed to save context]...\n\n${m.content.slice(-(t.keep_chars - head))}` };
    changed = true;
  }
  return changed;
}
