import { test, expect } from "vitest";
import { redactCount, redactSecrets, maskToken } from "../src/safety/redact.ts";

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


// Layer 1 of secret detection (2026-12-27): shapes that used to pass. Values are fake, joined from parts so no scanner reads one in this file.
const A = "Zx9Kq2Lm7Pw4Rt8Yv3Nb6Hc1Jd5Gf0Se"; // 32, mixed case and digits
const B = `${A}aB3dE5fG7h`; // 42
const HEX = "0123456789abcdef".repeat(2);
const LEAKS: Record<string, [string, string?]> = {
  // names in any case, YAML, code
  "lowercase env": [`db_password=${A}`],
  "short lowercase password": ["db_password=abc123", "abc123"],
  "spaces around =": [`DB_PASSWORD = "${A}"`],
  "yaml password": [`password: ${A}`],
  "yaml quoted api_key": [`  api_key: "${A}"`],
  "dotted property": [`spring.datasource.password=${A}`],
  "name with a suffix": [`API_KEY_PROD=${A}`],
  "DB_PASS": [`DB_PASS=${A}`],
  "MYSQL_PWD": [`MYSQL_PWD=${A}`],
  "camelCase constant": [`const apiKey = "${A}";`],
  "single-quoted dict": [`config = {'password': '${A}'}`],
  "aws secret access key": [`aws_secret_access_key = ${B}`],
  "azure AccountKey": [`AccountName=x;AccountKey=${B}${B}==;EndpointSuffix=x`],
  "connection string": [`Server=db;User Id=sa;Password=${A};`],
  "npmrc": [`//registry.npmjs.org/:_authToken=${A}`],
  "x-api-key header": [`x-api-key: ${A}`],
  "query parameter": [`https://x.com/a?api_key=${A}&b=1`],
  "yaml inside a JSON string": [`{"content":"a: 1\\npassword: ${A}\\nb: 2"}`],
  // other places
  "bare Bearer": [`Bearer ${A}`],
  "curl -u": [`curl -u admin:${A} https://x`],
  "netrc": [`machine h login u password ${A}`],
  "url password, no user": [`redis://:${A}@h:6379`],
  "url token": [`https://${A}@github.com/x/y`],
  "azure sas": [`https://x.blob.core.windows.net/c?sv=2024&sig=${A}%3D`],
  "slack webhook": [`https://hooks.slack.com/services/T00000000/B00000000/${A.slice(0, 24)}`, A.slice(0, 24)],
  "discord webhook": [`https://discord.com/api/webhooks/123456789012345678/${B}`],
  "pem cut before its END": [`-----BEGIN RSA PRIVATE KEY-----\n${B}\n${B}`],
  "prose, English": [`my password is ${A}`],
  "prose, Hebrew": [`הסיסמה שלי היא ${A}`],
  "label, Hebrew": [`סיסמה: ${A}`],
  // vendor shapes
  ...Object.fromEntries(
    ["gho_", "ghu_", "ghs_", "ghr_", "sk_" + "test_", "rk_" + "live_", "whsec_", "xapp-1-A012-1234567890-", "GOCSPX-", "ya29.", "pypi-AgEIcHlwaS5vcmc", "gsk_", "xai-", "r8_", "tvly-", "pplx-", "lin_api_", "ntn_", "hvs.", "dp.pt.", "ATATT3"].map(
      (p): [string, [string]] => [`vendor ${p}`, [`${p}${B}`]],
    ),
  ),
  "vendor aws sts": ["ASIA" + "IOSFODNN7EXAMPL2", "SFODNN7EXA"],
  "vendor sendgrid": [`SG.${A.slice(0, 22)}.${B}`],
  "vendor telegram": [`123456789:AA${A}x`],
  "vendor twilio": [`SK${HEX}`, HEX],
  "vendor shopify": [`shpat_${HEX}`, HEX],
  "vendor databricks": [`dapi${HEX}`, HEX],
  "vendor digitalocean": [`dop_v1_${HEX}${HEX}`, HEX],
  "vendor age": [`AGE-SECRET-KEY-1${"QPZRY9X8GF2TVDW0S3JN54KHCE6MUA".repeat(2)}`.slice(0, 74), "GF2TVDW0S3JN54"],
};

test.each(Object.entries(LEAKS))("masks: %s", (_name, [input, secret = A.slice(8, 24)]) => {
  const out = redactCount(input);
  expect(out.text).not.toContain(secret);
  expect(out.count).toBe(1);
  expect(redactSecrets(out.text)).toBe(out.text); // a masked value is not masked again
});

test.each([
  "max_tokens: 4096",
  "const token = getToken2(request);",
  "token = response2.token",
  "const password = process.env.DB_PASSWORD_2;",
  "password: string",
  "password: ${DB_PASSWORD_1}",
  "api_key: your-api-key-1234567890",
  "public_key: abcdefgh12345678abcd",
  "if (password == expected1) return",
  "PWD=/home/user1/project",
  "bypass: route66",
  "primary_key=user_id_1",
  "token_type: bearer",
  "tokenizer: cl100k_base_with_extra",
  "the password is at least 12 characters",
  "my password is wrong",
  "הסיסמה שלי היא ארוכה מדי",
  "docker run -u 1000:1000 image",
  "curl -u $USER:$PASS https://x",
  "Bearer authentication-is-required-here",
  "https://github.com/eyalshub/commons/blob/main/src/redact.ts",
  "ASIA-PACIFIC-REGION-1",
  "xai-grok-4-fast-reasoning",
  "commit 40c2308f0a1b2c3d4e5f60718293a4b5c6d7e8f9",
  "550e8400-e29b-41d4-a716-446655440000",
  "DB_PASSWORD=<SECRET_1>",
])("ordinary text is not masked: %s", (input) => {
  expect(redactCount(input)).toEqual({ text: input, count: 0 });
});

test("the new rules stay linear on long hostile text", () => {
  for (const unit of ["password", "password: ", "a-", "curl -u ", "machine a login ", "-----BEGIN A PRIVATE KEY-----", "Bearer ", "x_token=", "://", "abc1"]) {
    const input = unit.repeat(Math.ceil(100_000 / unit.length));
    const t0 = performance.now();
    redactSecrets(input);
    expect(performance.now() - t0, unit).toBeLessThan(1000);
  }
});
// maskOutbound: Commons's own calls. A client's body: test/secret-markers.test.ts.
import { maskOutbound } from "../src/safety/redact.ts";

const SK = "sk-ant-abcdefghijklmnopqrstu"; // 28 characters: masked as sk-ant…rstu
const MASKED = "sk-ant…rstu";
const freeze = <T>(v: T): T => {
  if (v && typeof v === "object") for (const x of Object.values(v)) freeze(x);
  return Object.freeze(v);
};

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

test("maskOutbound masks system, every role, and embedding input", () => {
  const out = maskOutbound(
    freeze({ system: `s ${SK}`, messages: [{ role: "system", content: `a ${SK}` }, { role: "user", content: `b ${SK}` }], input: [`c ${SK}`, 7] }),
  );
  expect(out.count).toBe(4);
  expect(out.body.system).toBe(`s ${MASKED}`);
  expect((out.body.messages as any[]).map((m) => m.content)).toEqual([`a ${MASKED}`, `b ${MASKED}`]);
  expect(out.body.input).toEqual([`c ${MASKED}`, 7]);
  expect(maskOutbound({ input: `d ${SK}` }).body.input).toBe(`d ${MASKED}`);
});
