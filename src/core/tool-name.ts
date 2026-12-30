/** True when `recorded` is in `names`, or is an MCP client's `mcp__<server>__<tool>` name whose `<tool>` is in `names`. */
export function namedIn(names: readonly string[], recorded: string): boolean {
  return names.includes(recorded) || names.includes(/^mcp__.+__(.+)$/.exec(recorded)?.[1] ?? "");
}

/** The most characters of a `research_search` result: its own cap, above `routing.tool_result_max_chars`. */
export const RESEARCH_CAP = 10_000;
