import type { Format } from "../models/catalog.ts";

/** `routing.tool_trim`: above `over_chars` of messages, tool results older than the last `keep_rounds` assistant turns shrink to `keep_chars` (head and tail). */
export type ToolTrim = { over_chars: number; keep_rounds: number; keep_chars: number };

/**
 * Shortens old tool results in `msgs` in place (an array the caller already copied; the message objects are replaced, never edited). OpenAI format only:
 * Anthropic chats have an explicit prompt cache with a real discount that a changed prefix would lose. The rule reads only the list, so the same history
 * gives the same bytes on every request. True when something changed.
 */
export function trimOldToolResults(msgs: Record<string, unknown>[], format: Format, t: ToolTrim): boolean {
  if (format !== "openai" || JSON.stringify(msgs).length <= t.over_chars) return false;
  let seen = 0;
  let cut = 0; // the oldest of the last keep_rounds assistant turns: messages before it are old (0 when there are fewer turns than that)
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role === "assistant" && ++seen === t.keep_rounds) { cut = i; break; }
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
