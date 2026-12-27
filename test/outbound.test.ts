import { test, expect, afterEach, vi } from "vitest";
import { startCommons } from "./helpers/mock-upstream.ts";
import type { FixtureLine } from "./helpers/replay.ts";
import { ownCalls } from "../src/dashboard/own.ts";

// Outbound hardening Stage A through the real server: what the provider receives, and what the request row records.
type Obj = Record<string, any>;
const HDR = { "content-type": "application/json", "user-agent": "claude-cli/2.0.14 (external, cli)" };
const SESSION = "44444444-dddd-4ddd-8ddd-444444444444";
const SK = "sk-ant-abcdefghijklmnopqrstu";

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
  expect(sent.messages[0].content).toMatch(/^use SECRET_[0-9A-F]{12} ת\.ז\. 123456782 mail dana@example\.com$/); // personal data is only counted in Stage A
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

test("serve: a hidden secret writes one alert event a day, with kinds and a count and never the value; a clean request writes none", async () => {
  const c = await startCommons([line, line, line], { outbound: {} });
  servers.push(c);
  const say = async (text: string) => { await (await fetch(c.base + "/v1/messages", { method: "POST", headers: HDR, body: body(text) })).text(); };
  const events = () => (c.db.prepare("select kind, owner, message, conversation_id, json from events where code = 'outbound.secret_hidden' order by rowid").all() as Obj[]);
  await say("hello");
  await say(`use ${SK} and DB_PASSWORD=abc123`);
  await say(`again ${SK}, and API_KEY=Zx9Kq2Lm7Pw4Rt8Yv3Nb6Hc1`); // only the new one is news
  await vi.waitFor(() => expect(c.db.prepare("select count(*) as n from requests").get()).toEqual({ n: 3 }));
  await vi.waitFor(() => expect(events()).toHaveLength(2));
  expect(events().map((e) => JSON.parse(e.json))).toEqual([{ kinds: { password: 1, api_key: 1 } }, { kinds: { api_key: 1 } }]);
  expect(events()[0]).toMatchObject({ kind: "sensor", owner: "commons", conversation_id: expect.any(String) });
  expect(JSON.stringify(events())).not.toMatch(/abc123|sk-ant|Zx9|SECRET_/);
});

test("the dashboard's own calls (judge, embedding, wizard, compare) carry the outbound block, so their prompts are masked too", () => {
  const config = { providers: { p: { key: "k-provider" } }, clients: {}, outbound: { mask_secrets: true, pii_detect: true, pii_max_scan_chars: 5 } };
  expect(ownCalls({ config } as never).outbound).toEqual({ maskSecrets: true, piiDetect: true, piiMaxChars: 5, ownSecrets: ["k-provider"] });
});
