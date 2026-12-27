import { test, expect } from "vitest";
import { hideSecrets, Revealer, MarkerChanged } from "../src/safety/secret-markers.ts";

// Layer 2: a provider sees SECRET_<12 hex>, the client gets the value back. Values are fake.
const K = "Zx9Kq2Lm7Pw4Rt8Yv3Nb6Hc1Jd5Gf0Se";
const ENV = `# settings\r\nDB_PASSWORD=abc123\nAPI_TOKEN="${K}"\nURL=postgres://app:p4ss@w0rd9@db/x\nPORT=5432\n`;
const MARK = /SECRET_[0-9A-F]{12}/;
const tool = (content: unknown) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] });
const hideText = (text: string, own: string[] = []) => {
  const h = hideSecrets({ messages: [tool(text)] }, own);
  return { ...h, text: (h.body.messages as any)[0].content[0].content as string };
};
/** feeds `text` as tool arguments (JSON text) in pieces of `n` characters */
const stream = (h: ReturnType<typeof hideSecrets>, text: string, n: number, strict = true) => {
  const r = new Revealer(h.markers);
  let out = "";
  for (let i = 0; i < text.length; i += n) out += r.push("k", text.slice(i, i + n), strict);
  return out + r.flush("k", strict);
};

test("a file read, copied by the model and written back is identical, whatever the stream chunking", () => {
  const h = hideText(ENV);
  expect(h.text).not.toMatch(/abc123|Zx9Kq2|p4ss/);
  expect(h.text).toContain("PORT=5432");
  const args = JSON.stringify({ path: ".env", content: h.text });
  for (let n = 1; n <= 40; n++) expect(JSON.parse(stream(h, args, n)).content).toBe(ENV);
});

test("the same secret gets the same marker in every request, place and spelling", () => {
  const a = hideText(`token: ${K}`).text.match(MARK)![0];
  expect(hideText(`API_KEY=${K} and TOKEN="${K}"`).text).toBe(`API_KEY=${a} and TOKEN="${a}"`);
});

test("a secret found once is hidden everywhere: system, assistant text, tool calls of both formats, documents", () => {
  const h = hideSecrets({
    system: [{ type: "text", text: `use ${K}` }],
    messages: [
      tool(`API_TOKEN=${K}`),
      { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "s" }, { type: "text", text: `it is ${K}` }, { type: "tool_use", id: "a", name: "w", input: { deep: [{ c: `connect("${K}")` }] } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "w", arguments: JSON.stringify({ c: `connect("${K}")` }) } }] },
      { role: "tool", tool_call_id: "b", content: [{ type: "text", text: `ran ${K}` }] },
      { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: `doc ${K}` } }] },
    ],
  });
  expect(JSON.stringify(h.body)).not.toContain("Lm7Pw4");
  expect(JSON.stringify(h.body).match(new RegExp(MARK, "g"))).toHaveLength(7);
  expect(h.kinds).toEqual({ api_key: 1 }); // one secret, however often it appears
});

test("thinking blocks and ids are never touched, the input is not mutated, a clean body is the same object", () => {
  const thinking = { type: "thinking", thinking: `API_TOKEN=${K}`, signature: `API_TOKEN=${K}` };
  const body = { messages: [{ role: "assistant", content: [thinking] }, tool(`API_TOKEN=${K}`)] };
  const before = JSON.stringify(body);
  const h = hideSecrets(body);
  expect((h.body.messages as any)[0]).toBe(body.messages[0]);
  expect(JSON.stringify(body)).toBe(before);
  const clean = { system: "s", messages: [{ role: "user", content: "hello" }] };
  expect(hideSecrets(clean).body).toBe(clean);
});

test("a private key read with line numbers comes back without them", () => {
  const lines = ["-----BEGIN PRIVATE KEY-----", `${K}${K}`, `${K}aa==`, "-----END PRIVATE KEY-----"];
  const h = hideText(lines.map((l, i) => `     ${i + 1}→${l}`).join("\n"));
  expect(h.text).not.toContain("Zx9Kq2");
  const written = h.text.replace(/^ +\d+→/gm, ""); // the model drops the numbers, as it does for any file
  expect(stream(h, written, 7)).toBe(JSON.stringify(lines.join("\n")).slice(1, -1).replaceAll("\\n", "\n"));
});

test("a value with quotes and backslashes is escaped inside JSON arguments and raw in text", () => {
  const secret = 'a"b\\c1234567890xyz';
  const h = hideText(`x ${secret} y`, [secret]);
  expect(h.text).toMatch(/^x SECRET_[0-9A-F]{12} y$/);
  expect(JSON.parse(stream(h, JSON.stringify({ v: h.text }), 5)).v).toBe(`x ${secret} y`);
  expect(stream(h, h.text, 5, false)).toBe(`x ${secret} y`);
});

test("a changed marker in tool arguments stops, in text it stays as written", () => {
  const h = hideText(`API_TOKEN=${K}`);
  const m = h.text.match(MARK)![0];
  const code = m.slice(7);
  for (const bad of [m.toLowerCase(), m.slice(0, 13), `SECRET-${code}`, `SECRET_${code.slice(0, 11)}${code[11] === "0" ? "1" : "0"}`, "SECRET_0123456789AB"])
    for (const n of [1, 6, 200]) {
      expect(() => stream(h, JSON.stringify({ c: bad }), n), `${bad} by ${n}`).toThrow(MarkerChanged);
      expect(stream(h, bad, n, false)).toBe(bad);
    }
  // ordinary words that look a little like one
  const ok = JSON.stringify({ c: "AWS_SECRET_ACCESS_KEY SECRET_NAME secret: 0123456789abcdef SECRET" });
  for (const n of [1, 6, 200]) expect(stream(h, ok, n)).toBe(ok);
});

test("a marker already in the client's text is returned as it is", () => {
  const h = hideSecrets({ messages: [tool(`TOKEN=${K} // like SECRET_0123456789AB`)] });
  expect(stream(h, '{"c":"SECRET_0123456789AB"}', 4)).toBe('{"c":"SECRET_0123456789AB"}');
});

test.each([
  '{"key": "home", "keywords": "react 18 component library", "tokenizer": "cl100k", "publicKey": ""}',
  "API_KEY=$MY_KEY PASSWORD=<your-password>",
  "curl -H 'Authorization: Bearer $TOKEN' --token $TOKEN --password \\",
])("ordinary tool output stays readable: %s", (text) => {
  expect(hideText(text).text).toBe(text);
});

test("kinds count distinct secrets and never carry a value", () => {
  const h = hideText(`DB_PASSWORD=abc123\nDB_PASSWORD=abc123\nAPI_KEY=${K}\nAuthorization: Bearer ${K}x1\n-----BEGIN PRIVATE KEY-----\n${K}\n${K}y\n-----END PRIVATE KEY-----`);
  expect(h.kinds).toEqual({ password: 1, api_key: 2, private_key: 1 });
  expect(JSON.stringify(h.kinds)).not.toMatch(/abc123|Zx9/);
});
