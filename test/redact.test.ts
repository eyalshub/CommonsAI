import { test, expect } from "vitest";
import { redactCount, redactSecrets, maskToken } from "../src/redact.ts";

// 24 characters: long enough for the first-6 + last-4 mask. Not a real secret.
const K = "abcdefghijklmnopqrstuvwx";
const MID = "ghijklmnop";
// 40,000 characters with a 24-character sk- key spanning offset 32,768 (starts at 32,758).
const BOUNDARY_KEY = "sk-abcdefghijklmnopqrstu";
const BOUNDARY_TEXT = "x ".repeat(16379) + BOUNDARY_KEY + " y".repeat(3609);

type Row = { name: string; input: string; has: string[]; not: string[]; own?: string[] };

const vendors = ["sk-ant-", "sk_live_", "ghp_", "github_pat_", "xoxb-", "AIza", "npm_", "glpat-", "hf_"].map(
  (p): Row => ({ name: `vendor prefix ${p}`, input: `${p}${K}`, has: ["…uvwx"], not: [MID] }),
);

const rows: Row[] = [
  { name: "env assignment", input: `API_KEY=${K}`, has: ["API_KEY=abcdef…uvwx"], not: [MID] },
  { name: "quoted env", input: 'PASSWORD="two words here, look ok"', has: ['PASSWORD="two wo…k ok"'], not: ["words here"] },
  {
    name: "escaped in JSON tool arg",
    input: `{"command":"export TOKEN=\\"${K}\\""}`,
    has: ['TOKEN=\\"abcdef…uvwx\\""}'],
    not: [MID],
  },
  { name: "quoted env with escaped quote", input: `KEY="ab\\"${K}"`, has: ['KEY="ab\\"ab…uvwx"'], not: [MID] },
  { name: "quoted env across a newline", input: 'PASSWORD="two words\nhere, look ok"', has: ['PASSWORD="two wo…k ok"'], not: ["words"] },
  { name: "unquoted env ends at ;", input: `API_KEY=${K}; echo done`, has: ["API_KEY=abcdef…uvwx; echo done"], not: [MID] },
  { name: "unquoted env ends at ,", input: `API_KEY=${K},B=1`, has: ["API_KEY=abcdef…uvwx,B=1"], not: [MID] },
  { name: "short value", input: "SECRET=abc", has: ["SECRET=***"], not: ["abc"] },
  {
    name: "escaped JSON in tool_result content",
    input: `{"content":"{\\"password\\":\\"${K}\\"}"}`,
    has: ['{"content":"{\\"password\\":\\"abcdef…uvwx\\"}"}'],
    not: [MID],
  },
  {
    name: "escaped JSON in function arguments",
    input: `{"arguments":"{\\"api_key\\":\\"${K}\\",\\"n\\":1}"}`,
    has: ['\\"api_key\\":\\"abcdef…uvwx\\",\\"n\\":1'],
    not: [MID],
  },
  { name: "Set-Cookie", input: `Set-Cookie: sid=${K}; Path=/`, has: ["Set-Cookie: sid=abcdef…uvwx;"], not: [MID] },
  { name: "JSON key contains token", input: `{"github_token":"ghp_${K}"}`, has: ['"ghp_ab…uvwx"'], not: [MID] },
  { name: "JSON authorization", input: `{"authorization":"Bearer ${K}"}`, has: ["…uvwx"], not: [MID] },
  { name: "header Bearer", input: `Authorization: Bearer ${K}`, has: ["Bearer abcdef…uvwx"], not: [MID] },
  { name: "header Basic", input: "Authorization: Basic YWxhZGRpbjpvcGVuc2VzYW1l", has: ["Basic YWxhZG…YW1l"], not: ["RpbjpvcGVu"] },
  { name: "cookie", input: `Cookie: session=${K}; x=1`, has: ["session=abcdef…uvwx"], not: [MID] },
  { name: "cli flag space", input: `--token ${K}`, has: ["--token abcdef…uvwx"], not: [MID] },
  { name: "cli flag equals", input: `--password=${K}`, has: ["--password=abcdef…uvwx"], not: [MID] },
  { name: "url password", input: "postgres://u:p4ssw0rdp4ssw0rdp4ssw0rd@h/db", has: ["u:p4ssw0…w0rd@h/db"], not: ["rdp4ssw0rdp4"] },
  {
    name: "pem",
    input: "-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----",
    has: ["-----BEGIN PRIVATE KEY-----\n", "\n-----END PRIVATE KEY-----"],
    not: ["MIIE"],
  },
  { name: "jwt", input: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.${K}`, has: ["eyJhbG…uvwx"], not: [MID, "eyJzdWI"] },
  ...vendors,
  { name: "vendor prefix AKIA", input: "AKIAABCDEFGHIJKLMNOP", has: ["AKIAAB…MNOP"], not: ["CDEFGHIJKL"] },
  {
    name: "own secret, fully",
    input: `the key is ${K} ok`,
    own: [K],
    has: ["the key is *** ok"],
    not: Array.from({ length: K.length - 3 }, (_, i) => K.slice(i, i + 4)),
  },
  { name: "$& in value", input: `TOKEN=abcd$&efghijklmnopqrstuvwx`, has: ["TOKEN=abcd$&…uvwx"], not: ["efghij"] },
  { name: "value inside key name", input: `TOKEN=TOKEN${K}`, has: ["TOKEN=TOKENa…uvwx"], not: [MID] },
  { name: "boundary at 32768", input: BOUNDARY_TEXT, has: ["sk-abc…rstu"], not: [BOUNDARY_KEY] },
];

test.each(rows)("masks: $name", ({ input, has, not, own }) => {
  const out = redactSecrets(input, own);
  for (const s of has) expect(out).toContain(s);
  for (const s of not) expect(out).not.toContain(s);
});

test.each([
  `PUBLIC_KEY=${K}`,
  "API_KEY=$MY_KEY",
  "API_KEY=<your-key>",
  "primary key: id",
  "monkey: banana",
])("leaves unchanged: %s", (input) => {
  expect(redactSecrets(input)).toBe(input);
});

test("an unclosed quote followed by backslashes returns unchanged in linear time", () => {
  const input = 'KEY="' + "\\".repeat(40);
  const t0 = performance.now();
  expect(redactSecrets(input)).toBe(input);
  expect(performance.now() - t0).toBeLessThan(100);
});

test("boundary fixture is 40,000 characters and spans 32,768", () => {
  expect(BOUNDARY_TEXT.length).toBe(40000);
  const at = BOUNDARY_TEXT.indexOf(BOUNDARY_KEY);
  expect(at).toBeLessThan(32768);
  expect(at + BOUNDARY_KEY.length).toBeGreaterThan(32768);
});

test("maskToken: *** under 18 characters, else first 6 + … + last 4", () => {
  expect(maskToken("")).toBe("***");
  expect(maskToken("a".repeat(17))).toBe("***");
  expect(maskToken("abcdefghijklmnopqr")).toBe("abcdef…opqr");
});

test("redactCount counts each masked value; text equals redactSecrets", () => {
  const own = ["OWNVALUE1234567890XYZ"];
  const text = `${own[0]} twice ${own[0]}; API_KEY=${K}; Authorization: Bearer ${K}; sk-${K}; https://u:${K}@host/x; plain words`;
  const r = redactCount(text, own);
  expect(r.text).toBe(redactSecrets(text, own));
  expect(r.count).toBe(6);
  expect(redactCount("nothing secret here")).toEqual({ text: "nothing secret here", count: 0 });
});

test("a long JSON value full of 'key' redacts in linear time", () => {
  const input = '{"content":"' + "key value ".repeat(20000) + '"}';
  const t0 = performance.now();
  expect(redactSecrets(input)).toBe(input);
  expect(performance.now() - t0).toBeLessThan(200);
});

test("own secrets: a short one inside a long one never leaves the long one's tail", () => {
  const long = "sk-abcdefghijklmnopqrstuv";
  expect(redactSecrets(`a ${long} b`, ["sk-abc", long])).toBe("a *** b");
});

// Outbound masking (Stage A): user text only for a client body; every string for Commons's own calls.
import { maskOutbound } from "../src/redact.ts";

const SK = "sk-ant-abcdefghijklmnopqrstu"; // 28 characters: masked as sk-ant…rstu
const MASKED = "sk-ant…rstu";
const freeze = <T>(v: T): T => {
  if (v && typeof v === "object") for (const x of Object.values(v)) freeze(x);
  return Object.freeze(v);
};

test("maskOutbound masks user text in an Anthropic body and leaves tool results, system and assistant alone", () => {
  const body = freeze({
    model: "m",
    system: `system ${SK}`,
    tools: [{ name: "t", description: `d ${SK}` }],
    messages: [
      { role: "user", content: `key ${SK}` },
      { role: "assistant", content: [{ type: "text", text: `said ${SK}` }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: `file ${SK}` }, { type: "text", text: `and ${SK} twice ${SK}` }] },
    ],
  });
  const out = maskOutbound(body);
  const m = out.body.messages as any[];
  expect(out.count).toBe(3);
  expect(m[0].content).toBe(`key ${MASKED}`);
  expect(m[1]).toBe(body.messages[1]);
  expect(m[2].content[0]).toBe(body.messages[2].content[0]); // the tool result is the very same object
  expect(m[2].content[1].text).toBe(`and ${MASKED} twice ${MASKED}`);
  expect(out.body.system).toBe(`system ${SK}`);
  expect(out.body.tools).toBe(body.tools);
});

test("maskOutbound on an OpenAI body: user string and parts masked, tool and system messages alone", () => {
  const body = freeze({
    messages: [
      { role: "system", content: `sys ${SK}` },
      { role: "user", content: `a ${SK}` },
      { role: "tool", tool_call_id: "c", content: `out ${SK}` },
      { role: "user", content: [{ type: "image_url", image_url: { url: "x" } }, { type: "text", text: `b ${SK}` }] },
    ],
  });
  const out = maskOutbound(body);
  const m = out.body.messages as any[];
  expect(out.count).toBe(2);
  expect(m[0]).toBe(body.messages[0]);
  expect(m[1].content).toBe(`a ${MASKED}`);
  expect(m[2]).toBe(body.messages[2]);
  expect(m[3].content[0]).toBe(body.messages[3].content[0]);
  expect(m[3].content[1].text).toBe(`b ${MASKED}`);
});

test("maskOutbound: nothing to mask returns the same object; the same input twice gives equal output; an own secret is masked", () => {
  const clean = { messages: [{ role: "user", content: "hello" }] };
  expect(maskOutbound(clean)).toEqual({ body: clean, count: 0 });
  expect(maskOutbound(clean).body).toBe(clean);
  const dirty = { messages: [{ role: "user", content: `x ${SK}` }] };
  expect(maskOutbound(dirty).body).toEqual(maskOutbound(dirty).body);
  const own = maskOutbound({ messages: [{ role: "user", content: "token short-own-secret here" }] }, ["short-own-secret"]);
  expect(own.count).toBe(1);
  expect((own.body.messages as any[])[0].content).toBe("token *** here");
});

test("maskOutbound never rewrites an object key", () => {
  const body = { messages: [{ role: "user", content: [{ type: "text", text: "plain", [`key_${SK}`]: 1 }] }] };
  expect(maskOutbound(body).body).toBe(body);
});

test("maskOutbound with scope own masks system, every role, and embedding input", () => {
  const out = maskOutbound(
    freeze({ system: `s ${SK}`, messages: [{ role: "system", content: `a ${SK}` }, { role: "user", content: `b ${SK}` }], input: [`c ${SK}`, 7] }),
    [],
    "own",
  );
  expect(out.count).toBe(4);
  expect(out.body.system).toBe(`s ${MASKED}`);
  expect((out.body.messages as any[]).map((m) => m.content)).toEqual([`a ${MASKED}`, `b ${MASKED}`]);
  expect(out.body.input).toEqual([`c ${MASKED}`, 7]);
  expect(maskOutbound({ input: `d ${SK}` }, [], "own").body.input).toBe(`d ${MASKED}`);
});
