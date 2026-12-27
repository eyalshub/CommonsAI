// Outbound hardening Stage A (spec §3.B): a detect-only sensor for personal data in what is about to leave for a provider. Pure; it never changes a body and
// its output is kinds and counts only, never a value or a position.
type Obj = Record<string, any>;

export type PiiKind = "il_id" | "phone_il" | "email" | "card" | "iban";
export type Pii = Partial<Record<PiiKind, number>>;
export type Scan = { pii: Pii | null; toolResultSecrets: number; skipped: boolean };

// Unicode-aware edges: \b only knows ASCII word characters and misbehaves next to Hebrew letters.
const B = "(?<![\\p{L}\\p{N}_])";
const A = "(?![\\p{L}\\p{N}_])";
// before a number: no digit, `_` or `.`; no Latin letter (hex, SKU-, v1); no `x-` / `1-` hyphen prefix. A Hebrew prefix letter with a hyphen (ל-0501234567) is fine.
const NUM_B = "(?<![\\p{N}_.])(?<![A-Za-z])(?<![A-Za-z0-9]-)";
const NUM_A = "(?![\\p{L}\\p{N}_]|[.\\-]\\d)";

// A bare `id` is not a keyword: "id": 123456782, user_id and order_id are everywhere in JSON and logs.
const ID_KEYWORD = `(?:ת\\.?\\s?ז\\.?|ת"ז|תעודת\\s+זהות|זהות|teudat(?:\\s+zehut)?|israeli\\s+id|national\\s+id|id\\s+(?:number|no\\.?|num))`;
const IL_ID = new RegExp(`${B}${ID_KEYWORD}[\\s:=#"'\\-.]{0,20}(\\d{9})${A}`, "giu");
const PHONE = new RegExp(`${NUM_B}(?:\\+972|972|0)[\\s-]?(?:5\\d|[2-489])[\\s-]?\\d{3}[\\s-]?\\d{4}${NUM_A}`, "gu");
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// one separator style per number: none, all spaces, or all hyphens
const CARD = new RegExp(`${NUM_B}(?:\\d{13,19}|\\d{4}(?: \\d{4}){2,3}(?: \\d{1,4})?|\\d{4}(?:-\\d{4}){2,3}(?:-\\d{1,4})?)${NUM_A}`, "gu");
const IBAN = new RegExp(`${B}[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?${A}`, "gu");
const IBAN_LENGTH: Record<string, number> = { IL: 23, DE: 22, GB: 22 }; // other countries pass on mod 97 alone

/** Israeli ID check digit: weights 1,2,1,2…, a product over 9 adds its digits. */
export function validIlId(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const p = Number(d[i]) * (i % 2 ? 2 : 1);
    sum += p > 9 ? p - 9 : p;
  }
  return sum % 10 === 0;
}

function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

function validIban(s: string): boolean {
  const iban = s.replaceAll(" ", "");
  if (iban.length < 15 || iban.length > 34) return false;
  const want = IBAN_LENGTH[iban.slice(0, 2)];
  if (want && iban.length !== want) return false;
  let rem = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) for (const d of ch >= "A" ? String(ch.charCodeAt(0) - 55) : ch) rem = (rem * 10 + Number(d)) % 97; // A=10 … Z=35
  return rem === 1;
}

/** Counts per kind in `text`; kinds with no hit are absent. */
export function scanPii(text: string): Pii {
  const out: Pii = {};
  const add = (k: PiiKind, n: number) => { if (n) out[k] = (out[k] ?? 0) + n; };
  add("il_id", [...text.matchAll(IL_ID)].filter((m) => validIlId(m[1]!)).length);
  add("phone_il", (text.match(PHONE) ?? []).length);
  add("email", (text.match(EMAIL) ?? []).length);
  // first digit 2-6 keeps 13-digit epoch milliseconds (1…) out
  add("card", (text.match(CARD) ?? []).filter((m) => { const d = m.replace(/[ -]/g, ""); return d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhn(d); }).length);
  add("iban", (text.match(IBAN) ?? []).filter(validIban).length);
  return out;
}

const partTexts = (c: unknown): string[] =>
  typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((p: Obj) => p?.type === "text" && typeof p.text === "string").map((p: Obj) => p.text as string) : [];

/**
 * A turn's new content: the messages after the last assistant message (the whole history comes back from the client every turn, so older ones were seen
 * in their own turn). In an agent loop that is the tool results plus any new user text. Either format: `role: user` text and `tool_result` blocks, `role: tool`.
 */
export function newContent(body: Obj): { userText: string[]; toolText: string[] } {
  const messages: Obj[] = Array.isArray(body.messages) ? body.messages : [];
  const last = messages.map((m) => m?.role).lastIndexOf("assistant");
  const userText: string[] = [];
  const toolText: string[] = [];
  for (const m of messages.slice(last + 1)) {
    if (m?.role === "tool") toolText.push(...partTexts(m.content));
    else if (m?.role === "user") {
      userText.push(...partTexts(m.content));
      if (Array.isArray(m.content)) for (const p of m.content) if (p?.type === "tool_result") toolText.push(...partTexts(p.content));
    }
  }
  return { userText, toolText };
}

/** A client body: PII in the new user text, and how many secrets sit in the new tool results (counted by `countSecrets`, never changed). Over `maxChars` nothing is scanned. */
export function scanRequest(body: Obj, opts: { maxChars: number; countSecrets: (text: string) => number }): Scan {
  const { userText, toolText } = newContent(body);
  if ([...userText, ...toolText].reduce((n, t) => n + t.length, 0) > opts.maxChars) return { pii: null, toolResultSecrets: 0, skipped: true };
  return sum(userText, toolText.reduce((n, t) => n + opts.countSecrets(t), 0));
}

/** One of Commons's own calls: every string of messages, system and input (embeddings), PII only. */
export function scanOwn(body: Obj, maxChars: number): Scan {
  const strings = [...(Array.isArray(body.messages) ? body.messages.flatMap((m: Obj) => partTexts(m?.content)) : []), ...partTexts(body.system),
    ...(typeof body.input === "string" ? [body.input] : Array.isArray(body.input) ? body.input.filter((s: unknown) => typeof s === "string") : [])];
  if (strings.reduce((n, t) => n + t.length, 0) > maxChars) return { pii: null, toolResultSecrets: 0, skipped: true };
  return sum(strings, 0);
}

function sum(texts: string[], toolResultSecrets: number): Scan {
  const total: Pii = {};
  for (const t of texts) for (const [k, n] of Object.entries(scanPii(t))) total[k as PiiKind] = (total[k as PiiKind] ?? 0) + n;
  return { pii: Object.keys(total).length ? total : null, toolResultSecrets, skipped: false };
}
