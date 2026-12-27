import { test, expect } from "vitest";
import { newContent, scanOwn, scanPii, scanRequest, validIlId } from "../src/safety/pii.ts";

// Sample and well-known test numbers only, never a real one.
const ID = "123456782"; // passes the Israeli check digit
const BAD_ID = "123456783";
const CARD = "4111111111111111"; // the standard Visa test number
const IL_IBAN = "IL620108000000099999999"; // the sample Israeli IBAN, 23 characters
const DE_IBAN = "DE89370400440532013000";

test("Israeli ID check digit", () => {
  expect(validIlId(ID)).toBe(true);
  expect(validIlId(BAD_ID)).toBe(false);
});

test("il_id needs a keyword; a bare id, a JSON key and a look-alike word count nothing", () => {
  expect(scanPii(`ת.ז. ${ID}`)).toEqual({ il_id: 1 });
  expect(scanPii(`ת"ז: ${ID}`)).toEqual({ il_id: 1 });
  expect(scanPii(`תעודת זהות ${ID} של הלקוח`)).toEqual({ il_id: 1 });
  expect(scanPii(`Teudat Zehut = ${ID}`)).toEqual({ il_id: 1 });
  expect(scanPii(`national id: ${ID}`)).toEqual({ il_id: 1 });
  expect(scanPii(ID)).toEqual({});
  expect(scanPii(`{"id": ${ID}}`)).toEqual({});
  expect(scanPii(`"user_id": ${ID}`)).toEqual({});
  expect(scanPii(`valid ${ID}`)).toEqual({});
  expect(scanPii(`ת.ז. ${BAD_ID}`)).toEqual({}); // keyword but the check digit fails
  expect(scanPii(`ת.ז. ${ID}0`)).toEqual({}); // ten digits is not a nine-digit ID
});

test("phone_il: formats count, neighbours that make it something else do not", () => {
  for (const p of ["050-1234567", "0501234567", "+972 50 123 4567", "972501234567", "03-1234567", "054 123 4567"]) expect(scanPii(`call ${p} now`), p).toEqual({ phone_il: 1 });
  for (const p of ["v0.52-123-4567", "SKU-0521234567", "x0501234567", "05012345678", "0501234567.5"]) expect(scanPii(p), p).toEqual({});
  expect(scanPii("התקשר ל-0501234567.")).toEqual({ phone_il: 1 }); // Hebrew letters and a final dot around it
});

test("email", () => {
  expect(scanPii("write to dana.levi+x@example.co.il please")).toEqual({ email: 1 });
  expect(scanPii("a@b and @handle and user@host")).toEqual({});
});

test("card: Luhn, one separator style, not inside a longer run", () => {
  expect(scanPii(`card ${CARD}`)).toEqual({ card: 1 });
  expect(scanPii("card 4111 1111 1111 1111")).toEqual({ card: 1 });
  expect(scanPii("card 4111-1111-1111-1111")).toEqual({ card: 1 });
  expect(scanPii("card 4111 1111-1111 1111")).toEqual({});
  expect(scanPii("card 4111111111111112")).toEqual({}); // Luhn fails
  expect(scanPii(`x${CARD}`)).toEqual({});
  expect(scanPii("ts 1700000000000")).toEqual({}); // epoch milliseconds start with 1
});

test("iban: mod 97, country length, upper case only", () => {
  expect(scanPii(`pay ${IL_IBAN}`)).toEqual({ iban: 1 });
  expect(scanPii("pay IL62 0108 0000 0009 9999 999")).toEqual({ iban: 1 });
  expect(scanPii(`pay ${DE_IBAN}`)).toEqual({ iban: 1 });
  expect(scanPii(`pay ${IL_IBAN.toLowerCase()}`)).toEqual({});
  expect(scanPii("pay IL620108000000099999990")).toEqual({}); // wrong length for IL
  expect(scanPii("pay IL630108000000099999999")).toEqual({}); // check digits fail
});

test("hashes, UUIDs and long digit runs count as nothing", () => {
  expect(scanPii("sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08")).toEqual({});
  expect(scanPii("id 3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toEqual({});
  expect(scanPii("n 12345678901234567890123")).toEqual({});
});

test("newContent is what comes after the last assistant message, in both formats", () => {
  const anthropic = {
    messages: [
      { role: "user", content: "old" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "file body" }] }, { type: "text", text: "new words" }] },
    ],
  };
  expect(newContent(anthropic)).toEqual({ userText: ["new words"], toolText: ["file body"] });
  const openai = {
    messages: [
      { role: "user", content: "old" },
      { role: "assistant", content: null, tool_calls: [] },
      { role: "tool", tool_call_id: "c", content: "result" },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ],
  };
  expect(newContent(openai)).toEqual({ userText: ["next"], toolText: ["result"] });
  expect(newContent({ messages: [{ role: "user", content: "only" }] }).userText).toEqual(["only"]);
});

test("scanRequest scans only new content, counts tool-result secrets, keeps kinds and counts only", () => {
  const body = {
    messages: [
      { role: "user", content: `ת.ז. ${ID}` }, // an earlier turn: scanned then, not now
      { role: "assistant", content: "ok" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "API_KEY=abcdefghijklmnopqrstuvwx" }, { type: "text", text: `mail dana@example.com` }] },
    ],
  };
  const countSecrets = (t: string) => (t.includes("API_KEY=") ? 1 : 0);
  const out = scanRequest(body, { maxChars: 10_000, countSecrets });
  expect(out).toEqual({ pii: { email: 1 }, toolResultSecrets: 1, skipped: false });
  const text = JSON.stringify(out);
  for (const leak of ["dana", "example.com", ID, "abcdefgh"]) expect(text).not.toContain(leak);
  expect(scanRequest({ messages: [{ role: "user", content: "hello" }] }, { maxChars: 10_000, countSecrets })).toEqual({ pii: null, toolResultSecrets: 0, skipped: false });
});

test("scanRequest and scanOwn skip a body over the size cap", () => {
  const big = { messages: [{ role: "user", content: `ת.ז. ${ID} ${"x".repeat(200)}` }] };
  expect(scanRequest(big, { maxChars: 100, countSecrets: () => 0 })).toEqual({ pii: null, toolResultSecrets: 0, skipped: true });
  expect(scanOwn(big, 100)).toEqual({ pii: null, toolResultSecrets: 0, skipped: true });
});

test("scanOwn reads every string of messages, system and input", () => {
  const out = scanOwn({ system: "mail a@example.com", messages: [{ role: "system", content: `ת.ז. ${ID}` }, { role: "user", content: `card ${CARD}` }], input: ["b@example.com", 5] }, 10_000);
  expect(out).toEqual({ pii: { email: 2, il_id: 1, card: 1 }, toolResultSecrets: 0, skipped: false });
});
