import { expect, test } from "vitest";
import { ARMS, diagnose, divergedAt, pieces, replay, sent, type Request } from "../scripts/cache-replay.ts";

const O = { ttlMs: 3_600_000, maxRounds: 16 };
const arm = (name: string) => ARMS.find((a) => a.name === name)!;
const system = { role: "system", content: "s".repeat(400) };
const request = (messages: object[], over: Partial<Request> = {}): Request => ({ conversation: "c", at: 0, model: "m", provider: "p", input: 1000, cached: 0, app: false, body: { messages }, ...over });
const first = [system, { role: "user", content: "q" }, { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "f", arguments: "{}" } }] }, { role: "tool", tool_call_id: "a", content: "x".repeat(9000) }];
const second = [...first, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];

test("divergedAt names the first part that changed; a moved cache_control marker is no change", () => {
  const of = (messages: object[]) => pieces({ messages });
  const [a, b] = [{ role: "user", content: "a" }, { role: "user", content: "b" }];
  expect([divergedAt(of([system]), of([system, a])), divergedAt(of([system, a]), of([system, b])), divergedAt(of([system, a]), of([system]))]).toEqual([null, "user", "history shorter"]);
  const marked = { role: "user", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }] };
  expect(divergedAt(of([marked]), of([{ role: "user", content: [{ type: "text", text: "a" }] }]))).toBeNull();
});

test("the old rules send a tool result back whole on the next turn, the present ones keep its bytes", () => {
  const result = (messages: object[], name: string) => (sent(request(messages), arm(name), 16).messages as { content: string }[])[3]!.content;
  expect(result(second, "old rules")).not.toBe(result(first, "old rules"));
  expect(result(second, "present rules")).toBe(result(first, "present rules"));
});

test("a changed provider or a gap past the TTL reads nothing; the cause is named", () => {
  const moved = [request(first), request(second, { at: 1000, provider: "other" })];
  expect(replay(moved, arm("present rules"), O).cached).toBe(0);
  expect(replay(moved, arm("+ one provider per chat"), O).cached).toBeGreaterThan(0);
  expect(replay([request(first), request(second, { at: O.ttlMs + 1 })], arm("present rules"), O).cached).toBe(0);
  expect([...diagnose(moved, O).keys()]).toEqual(["first request", "provider changed"]);
});
