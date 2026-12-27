import { expect, test } from "vitest";
import { trimOldToolResults } from "../src/core/tool-trim.ts";

const T = { over_chars: 5000, keep_rounds: 2, keep_chars: 100 };
const big = "x".repeat(3000);
/** n rounds: an assistant call, then its (big) tool result. */
const rounds = (n: number): Record<string, unknown>[] => [
  { role: "user", content: "go" },
  ...Array.from({ length: n }, (_, i) => [
    { role: "assistant", content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: "f", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${i}`, content: `${i}${big}` },
  ]).flat(),
];

test("old tool results shrink, the last keep_rounds stay whole, ids and order untouched", () => {
  const m = rounds(5);
  expect(trimOldToolResults(m, "openai", T)).toBe(true);
  const tools = m.filter((x) => x.role === "tool");
  expect((tools[0]!.content as string).length).toBeLessThan(400);
  expect(tools[0]!.tool_call_id).toBe("c0");
  expect((tools[2]!.content as string)).toContain("old tool result"); // rounds 0, 1, 2 are older than the last 2
  expect(tools[3]!.content).toHaveLength(3001);
  expect(tools[4]!.content).toHaveLength(3001);
});

test("same history in, same bytes out; under over_chars, Anthropic format and a short result change nothing", () => {
  const a = rounds(5), b = rounds(5);
  trimOldToolResults(a, "openai", T);
  trimOldToolResults(b, "openai", T);
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  const small = rounds(1);
  expect(trimOldToolResults(small, "openai", T)).toBe(false);
  const ant = rounds(5);
  expect(trimOldToolResults(ant, "anthropic", T)).toBe(false);
  const shortOnes = rounds(5).map((x) => (x.role === "tool" ? { ...x, content: "short" } : x));
  expect(trimOldToolResults(shortOnes, "openai", { ...T, over_chars: 100 })).toBe(false);
});
