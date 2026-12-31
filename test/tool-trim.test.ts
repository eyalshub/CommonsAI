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
  expect((tools[1]!.content as string)).toContain("old tool result");
  expect(tools[2]!.content).toHaveLength(3001); // older than the last 2, but its batch (rounds 2 and 3) is not complete
  expect(tools[3]!.content).toHaveLength(3001);
  expect(tools[4]!.content).toHaveLength(3001);
});

test("the line between old and kept moves once every keep_rounds turns, so the prefix changes once a batch", () => {
  const shrunk = (n: number) => {
    const m = rounds(n);
    trimOldToolResults(m, "openai", T);
    return m.filter((x) => String(x.content).includes("old tool result")).length;
  };
  expect([2, 3, 4, 5, 6, 7, 8].map(shrunk)).toEqual([0, 0, 2, 2, 4, 4, 6]);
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
