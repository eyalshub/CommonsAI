import { test, expect } from "vitest";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { FixtureLine } from "./helpers/replay.ts";
import type { DiscoveredSource } from "../src/models/catalog.ts";

type Obj = Record<string, any>;
const ANSWER: FixtureLine = {
  seq: 1,
  at: "2026-12-20T10:00:00Z",
  endpoint: "/v1/chat/completions",
  client: { name: "openwebui" as any },
  model: { requested: "commons-auto", served: "or-text", provider: "openai" },
  stream: false,
  request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "x" } },
  response: { status: 200, stopReason: "stop", content: [{ role: "assistant", content: "ok" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1 },
} as FixtureLine;

// Wave 0, the image-routing switch site in server.ts (test/server.test.ts covers the swap itself)
test("an image swapped to the tier's vision model is recorded switch_reason 'vision'; the text row before it stays NULL", async () => {
  const list = [{ id: "or-text", price: {}, context: null, tools: true }, { id: "or-sees", price: {}, context: null, tools: true, vision: true }];
  const c = await startCommons([ANSWER], {
    providers: (url) => ({ openrouter: { kind: "openai", key: "or-key-test-0001", url: `${url}/v1`, discover: true } }),
    models: [{ name: "or-text", provider: "openrouter", tier: "balanced" }, { name: "or-sees", provider: "openrouter", tier: "balanced" }],
    aliases: { "commons-auto": { pick: "balanced" } },
    discovered: { models: () => list, find: (_p: string, id: string) => list.find((m) => m.id === id) } as unknown as DiscoveredSource,
  });
  try {
    const send = (...messages: Obj[]) =>
      fetch(`${c.base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" },
        body: JSON.stringify({ model: "commons-auto", stream: false, messages }),
      }).then((r) => r.text());
    const hi = { role: "user", content: "hi" };
    const image = { role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] };
    const hello = { role: "assistant", content: "hello" };
    await send(hi);
    await send(hi, hello, image);
    const rows = c.db
      .prepare("select r.served_model, r.switched_from, m.switch_reason from requests r join request_meta m on m.request_id = r.id order by r.seq")
      .all() as Obj[];
    expect(rows.map((r) => [r.served_model, r.switched_from, r.switch_reason])).toEqual([
      ["or-text", null, null],
      ["or-sees", "or-text", "vision"],
    ]);
  } finally {
    await c.close();
  }
});
