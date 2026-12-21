import { test, expect, afterEach, vi } from "vitest";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { FixtureLine } from "./helpers/replay.ts";

// Outbound hardening Stage A through the real server: what the provider receives, and what the request row records.
type Obj = Record<string, any>;
const HDR = { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" };
const SESSION = "44444444-dddd-4ddd-8ddd-444444444444";
const SK = "sk-ant-abcdefghijklmnopqrstu";
const MASKED = "sk-ant…rstu";

const line: FixtureLine = {
  seq: 1, at: "2026-12-21T10:00:00Z", endpoint: "/v1/messages", client: { name: "claude_code" },
  model: { requested: "sonnet", served: "claude-sonnet-4-5", provider: "anthropic" }, stream: false,
  request: { toolCount: 0, messageCount: 1, new: { kind: "user_text", text: "hi" } },
  response: { status: 200, stopReason: "end_turn", content: [{ type: "text", text: "fine" }], usage: { input: 10, output: 5, cache_read: 0, cache_write: 0 }, firstByteMs: 1, durationMs: 2 },
};
const body = (user: string) => JSON.stringify({ model: "sonnet", max_tokens: 256, stream: false, messages: [{ role: "user", content: user }], metadata: { user_id: `user_x__session_${SESSION}` } });

let servers: Awaited<ReturnType<typeof startCommons>>[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});
async function ask(user: string, outbound?: Parameters<typeof startCommons>[1] extends infer O ? (O extends { outbound?: infer X } ? X : never) : never) {
  const c = await startCommons([line], outbound ? { outbound } : {});
  servers.push(c);
  const res = await fetch(c.base + "/v1/messages", { method: "POST", headers: HDR, body: body(user) });
  await res.text();
  await vi.waitFor(() => expect(c.db.prepare("select count(*) as n from requests").get()).toEqual({ n: 1 }));
  const meta = { ...(c.db.prepare("select outbound_masked, pii_json, tool_result_secrets, pii_skipped from request_meta").get() as Obj) };
  const sent = (c.mock.calls.at(-1) as Obj).body as Obj; // what the provider received
  return { meta, sent };
}

test("serve: the provider gets the masked key and the row counts it; the PII kinds are counted, never the values", async () => {
  const { meta, sent } = await ask(`use ${SK} ת.ז. 123456782 mail dana@example.com`, {});
  expect(sent.messages[0].content).toBe(`use ${MASKED} ת.ז. 123456782 mail dana@example.com`); // personal data is only counted in Stage A
  expect(meta).toEqual({ outbound_masked: 1, pii_json: '{"il_id":1,"email":1}', tool_result_secrets: 0, pii_skipped: 0 });
  expect(JSON.stringify(meta)).not.toMatch(/123456782|dana|sk-ant/);
});

test("serve: with the block off the key goes as typed and the columns stay NULL", async () => {
  const { meta, sent } = await ask(`use ${SK}`);
  expect(sent.messages[0].content).toBe(`use ${SK}`);
  expect(meta).toEqual({ outbound_masked: null, pii_json: null, tool_result_secrets: null, pii_skipped: null });
});

test("serve: mask_secrets false still counts PII; a body over the scan cap is skipped", async () => {
  const a = await ask(`use ${SK} ת.ז. 123456782`, { mask_secrets: false });
  expect(a.sent.messages[0].content).toContain(SK);
  expect(a.meta).toMatchObject({ outbound_masked: null, pii_json: '{"il_id":1}', pii_skipped: 0 });
  const b = await ask(`ת.ז. 123456782 ${"x".repeat(100)}`, { pii_max_scan_chars: 50 });
  expect(b.meta).toMatchObject({ pii_json: null, pii_skipped: 1 });
});
