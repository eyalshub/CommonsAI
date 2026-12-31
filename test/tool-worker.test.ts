import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import type { Price } from "../src/core/config.ts";
import type { Catalog } from "../src/models/catalog.ts";
import { addedTokens, workerPays } from "../src/routing/tool-worker.ts";

const PRICES: Record<string, Partial<Price>> = {
  cheap: { in: 0.1, out: 0.5, cache_read: 0.01 },
  mid: { in: 0.5, out: 2, cache_read: 0.1 },
  dear: { in: 4, out: 20, cache_read: 0.2 },
};
const catalog = { price: (m: string) => PRICES[m] } as unknown as Catalog;
const NOW = "2026-12-31T12:00:00.000Z";
type Seen = { model: string; input: number; minutesAgo: number };

/** Whether `worker` takes the round of a chat bound to `bound`, after these answers (oldest first). */
function pays(bound: string, worker: string, seen: Seen[], added = 1000): boolean {
  const db = new DatabaseSync(":memory:");
  db.exec("create table requests(id text, conversation_id text, seq integer, at text, duration_ms integer, origin text, purpose text, served_model text, usage_input integer, cache_read integer, cache_write integer, usage_output integer); create table request_meta(request_id text, provider_kind text)");
  seen.forEach((s, i) => {
    db.prepare("insert into requests values (?, 'c', ?, ?, 0, 'client', null, ?, ?, 0, null, 300)").run(String(i), i, new Date(Date.parse(NOW) - s.minutesAgo * 60_000).toISOString(), s.model, s.input);
    db.prepare("insert into request_meta values (?, 'openai')").run(String(i));
  });
  return workerPays(db, catalog, { conversationId: "c", bound, worker, now: NOW, coldMs: 30 * 60_000, added });
}

test("a dear chat hands its tool rounds to a cheaper worker; a cheap one keeps them", () => {
  expect(pays("dear", "mid", [{ model: "dear", input: 5000, minutesAgo: 1 }])).toBe(true);
  expect(pays("cheap", "mid", [{ model: "cheap", input: 5000, minutesAgo: 1 }])).toBe(false);
});

test("a long warm chat stays: reading it cold on the worker costs more than the lower price saves, until the worker is warm too", () => {
  const long = { model: "dear", input: 200_000, minutesAgo: 1 };
  expect(pays("dear", "mid", [long])).toBe(false);
  expect(pays("dear", "mid", [{ model: "mid", input: 199_000, minutesAgo: 2 }, long])).toBe(true);
  expect(pays("dear", "mid", [{ model: "mid", input: 199_000, minutesAgo: 90 }, long])).toBe(false); // that cache is gone
});

test("a missing price or an empty record leaves the setting as it is; a model never hands over to itself", () => {
  expect(pays("unpriced", "mid", [{ model: "unpriced", input: 5000, minutesAgo: 1 }])).toBe(true);
  expect(pays("cheap", "mid", [])).toBe(true);
  expect(pays("mid", "mid", [])).toBe(false);
});

test("addedTokens counts only what follows the last assistant message", () => {
  const tool = { role: "tool", tool_call_id: "a", content: "x".repeat(400) };
  const n = addedTokens({ messages: [{ role: "user", content: "y".repeat(9000) }, { role: "assistant", content: null }, tool] });
  expect(n).toBe(Math.ceil(JSON.stringify([tool]).length / 4));
});
