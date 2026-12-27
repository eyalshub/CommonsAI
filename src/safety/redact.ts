/** Spec §13: first 6 and last 4 characters when the value is 18 or longer, else "***". */
export function maskToken(value: string): string {
  return value.length >= 18 ? `${value.slice(0, 6)}…${value.slice(-4)}` : "***";
}

const SECRET_NAME = "KEY|TOKEN|SECRET|PASSWORD|PASSWD";

/** Replaces capture `group` of every match with mask(group), at the group's own offset (`d` flag indices). */
function maskGroup(
  text: string,
  re: RegExp,
  group: number,
  skip: (m: RegExpExecArray) => boolean = () => false,
  mask: (value: string, m: RegExpExecArray) => string = maskToken,
): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (skip(m)) continue;
    const [start, end] = m.indices![group];
    out += text.slice(last, start) + mask(m[group], m);
    last = end;
  }
  return out + text.slice(last);
}

/** An env-style value that is a reference or a placeholder, or a name declared public, is not a secret. */
const notSecret = (m: RegExpExecArray) => m[1].startsWith("PUBLIC") || /^[$<]/.test(m[m.length - 1]);

/**
 * True when a value found by its name or place (not by its own shape) is unlikely to be a secret: too short, no digit or no letter, a reference or
 * placeholder, already masked, or code (`user.token2`, `getToken2(`).
 */
const plain = (min: number) => (m: RegExpExecArray) => {
  const v = m[m.length - 1];
  return (
    v.length < min ||
    !/\d/.test(v) ||
    !/[a-z]/i.test(v) ||
    /^(?:[$<%{=]|your)|…/i.test(v) ||
    /^[a-z_]\w{0,30}(?:\.[a-z_]\w{0,30})+[;,)]*$/i.test(v) ||
    /[([{]/.test(m.input[m.indices![m.length - 1][1]] ?? "")
  );
};

// A secret's name in any case and style, then `=`, `:`, `:=` or `=>`. The prefix is bounded and starts only at a word start, so a long run stays linear.
const NAMED =
  "(?<![\\w-])([\\w-]{0,40}?(?:passw(?:or)?d|passphrase|(?<=[_-])pass|(?<=[_;-])pwd|secret|token|(?:api|access|private|secret|account|auth|signing|encryption)[_-]?key)" +
  "(?:[_-](?:prod|production|dev|test|staging|live|old|new|\\d+))?)" +
  "(?:\\\\?[\"'])?[ \\t]{0,3}(?::=|=>|[:=])[ \\t]{0,3}";
/** A password may be short; other names (`token`, `secret`) are common in code, so their value must be long. A name declared public is skipped. */
const plainNamed = (m: RegExpExecArray) => /public/i.test(m[1]) || plain(/pass|pwd/i.test(m[1]) ? 6 : 16)(m);

/** What a masked value is, as the alerts name it. `own_key`: one of Commons's configured keys. */
export type SecretKind = "own_key" | "password" | "api_key" | "private_key" | "cookie";
const byName = (m: RegExpExecArray, group = 1): SecretKind => (/pass|pwd/i.test(m[group]!) ? "password" : "api_key");
/** Outbound only: a JSON value whose key only looks like a secret's (`"key": "home"`, `"keywords"`); stored text is masked whatever the value. */
const plainJson = (m: RegExpExecArray) => {
  if (/authorization/i.test(m[2])) return m[3] === "";
  if (/\s/.test(m[3])) return true;
  return /(?:^|[_-])(?:password|passwd|secret)$/i.test(m[2]) ? m[3] === "" : /public/i.test(m[2]) || plain(/pass/i.test(m[2]) ? 6 : 16)(m);
};

type Skip = (m: RegExpExecArray) => boolean;
// kind, pattern, value group, skip, skip for outbound text only
const RULES: [SecretKind | ((m: RegExpExecArray) => SecretKind), RegExp, number, Skip?, Skip?][] = [
  ["password", /:\/\/[^\s/:@]*:([^\s@/]+)@/gd, 1, (m) => m[1].includes("…")],
  ["api_key", /:\/\/([^\s/:@]{16,})@/gd, 1, plain(16)], // https://<token>@host
  // KEY="v", KEY='v', KEY=\"v\" (escaped inside a JSON string); group 2 is the delimiter, escapes and newlines are part of the value.
  // A backslash has exactly one parse (`\\[\s\S]`), so an unclosed quote cannot backtrack exponentially.
  [byName, new RegExp(`\\b([A-Z0-9_]*(?:${SECRET_NAME}))=(\\\\?["'])((?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*?)\\2`, "gd"), 3, notSecret],
  [byName, new RegExp(`\\b([A-Z0-9_]*(?:${SECRET_NAME}))=([^\\s"'\\\\;,]+)`, "gd"), 2, notSecret],
  // "k":"v" bare, or \"k\":\"v\" when the JSON is itself inside a JSON string; group 1 is the delimiter.
  // The key name is bounded: unbounded runs retried at every "key" of a long value, which made it quadratic (80k characters took ~0.9 s).
  [(m) => byName(m, 2), /(\\?")([^"\\]{0,100}(?:key|token|secret|password|authorization|cookie)[^"\\]{0,100})\1\s*:\s*\1((?:(?!\1)(?:[^"\\]|\\.))*)\1/gdi, 3, undefined, plainJson],
  [(m) => byName(m, 0), /--[\w-]*(?:token|password|secret|key)[= ]["']?([^\s"']+)/gd, 1],
  ["api_key", /\bAuthorization:\s*(?:Bearer|Basic)\s+([^\s"',]+)/gdi, 1],
  ["cookie", /\bCookie:\s*([^\r\n"]*)/gdi, 1],
  ["private_key", /-----BEGIN ([A-Z ]+)-----\s*([\s\S]*?)\s*-----END \1-----/gd, 2],
  // a private key cut before its END line (a truncated file or tool result)
  ["private_key", /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:\\[rn]|\s)*((?:[A-Za-z0-9+/=]{16,}(?:\\[rn]|\s)*)+)/gd, 1],
  ["api_key", /\beyJ[\w-]+\.[\w-]+\.[\w-]+/gd, 0],
  // vendor shapes; formats checked against gitleaks' rules, with looser lengths
  [
    "api_key",
    /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|xox[a-z]-|xapp-|AIza|AKIA|npm_|glpat-|hf_|whsec_|GOCSPX-|shp(?:at|ca|pa|ss)_|lin_api_|ntn_|r8_|dop_v1_|tvly-|pypi-AgE|ATATT3|AGE-SECRET-KEY-1)[\w-]{10,}/gd,
    0,
  ],
  ["api_key", /\b(?:ya29|hv[sb]|dp\.(?:pt|st|sa|ct))\.[\w-]{20,}/gd, 0],
  ["api_key", /\b(?:xai-|pplx-|gsk_)[A-Za-z0-9]{20,}/gd, 0], // no dash in the tail: `xai-grok-4-fast-reasoning` is a model name
  ["api_key", /\b(?:ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/gd, 0],
  ["api_key", /\b(?:SK|dapi)[0-9a-f]{32}\b/gd, 0],
  ["api_key", /\bSG\.[\w-]{16,}\.[\w-]{16,}/gd, 0],
  ["api_key", /\b\d{8,10}:AA[\w-]{30,}/gd, 0], // Telegram bot
  ["api_key", /\bhooks\.slack\.com\/(?:services|workflows|triggers)\/([\w+/]{20,})/gd, 1],
  ["api_key", /\bdiscord(?:app)?\.com\/api\/webhooks\/\d+\/([\w-]{20,})/gd, 1],
  ["api_key", /[?&]sig=([^\s&"'\\]{16,})/gd, 1], // Azure SAS
  // by name or place; after the shapes above, whose masked values these skip
  [byName, new RegExp(`${NAMED}\\\\?["'\`]([^"'\`\\\\\\s]{6,})`, "gdi"), 2, plainNamed],
  [byName, new RegExp(`${NAMED}([^\\s"'\`\\\\;,&(){}\\[\\]<>]{6,})`, "gdi"), 2, plainNamed],
  ["api_key", /\bBearer\s+([\w.~+/=-]{16,})/gdi, 1, plain(16)],
  ["password", /\bcurl\b[^\r\n]{0,200}?\s(?:-u|--user)[= ]["']?[^\s:"']{1,100}:([^\s"'\\]+)/gd, 1, plain(6)],
  ["password", /\bmachine\s+\S{1,200}\s+login\s+\S{1,200}\s+password\s+(\S+)/gd, 1, plain(6)],
  // "my password is X", in English and Hebrew
  ["password", /(?:password|passphrase|סיסמ[הא])(?: של(?:י|ו|ה|נו))?(?:\s{0,3}[:=]\s{0,3}|\s{1,3}(?:is|היא|הוא|זה)\s{1,3})([^\s"'`\\]{6,})/gdi, 1, plain(6)],
];

/** Masks secrets in `text` (spec §13). `ownSecrets` (Commons's configured keys) are replaced literally and fully with "***". */
export function redactSecrets(text: string, ownSecrets: readonly string[] = []): string {
  return redactCount(text, ownSecrets).text;
}

/** `redactSecrets`, and how many values it masked (each own-secret occurrence and each rule match; a Cookie header counts once). */
export function redactCount(text: string, ownSecrets: readonly string[] = []): { text: string; count: number } {
  return maskWith(text, ownSecrets, maskToken);
}

/**
 * Every secret in `text` replaced by `mask(value, kind)`, and how many values changed. A Cookie header counts once and is masked pair by pair.
 * `outbound`: text a model has to understand, so JSON values that only sit under a key-like name are left alone.
 */
export function maskWith(text: string, ownSecrets: readonly string[], mask: (value: string, kind: SecretKind) => string, outbound = false): { text: string; count: number } {
  let count = 0;
  const counted = (value: string, masked: string) => {
    if (masked !== value) count++;
    return masked;
  };
  // longest first: a short secret inside a long one must not leave the long one's tail
  for (const s of [...ownSecrets].sort((x, y) => y.length - x.length)) if (s) text = text.replaceAll(s, () => counted(s, mask === maskToken ? "***" : mask(s, "own_key")));
  for (const [kind, re, group, skip, skipOutbound] of RULES) {
    const one = (value: string, m: RegExpExecArray) => mask(value, typeof kind === "string" ? kind : kind(m));
    text = maskGroup(
      text, re, group,
      (m) => skip?.(m) || (outbound && skipOutbound?.(m)) || false,
      (value, m) => counted(value, kind === "cookie" ? maskGroup(value, /([^=;\s]+)=([^;\s]+)/gd, 2, undefined, (v) => one(v, m)) : one(value, m)),
    );
  }
  return { text, count };
}

type Obj = Record<string, any>;

/**
 * Commons's own prompts and embedding inputs: `redactCount` on every string of `messages[].content`, the Anthropic `system` field and `input`. One way:
 * nothing in the answer needs the value back. A client's body goes through `hideSecrets` (secret-markers.ts) instead. A copy on write: the input is
 * never mutated, and with no edit the same body object comes back (count 0).
 */
export function maskOutbound(
  body: Record<string, unknown>,
  ownSecrets: readonly string[] = [],
): { body: Record<string, unknown>; count: number } {
  let count = 0;
  const mask = (s: string) => {
    const r = redactCount(s, ownSecrets);
    count += r.count;
    return r.text;
  };
  // a string, or the `text` parts of a parts array; the same value back when nothing changed
  const content = (c: unknown): unknown => {
    if (typeof c === "string") return mask(c);
    if (!Array.isArray(c)) return c;
    let out: unknown[] | null = null;
    c.forEach((p: Obj, i) => {
      if (p?.type === "text" && typeof p.text === "string") {
        const t = mask(p.text);
        if (t !== p.text) (out ??= c.slice())[i] = { ...p, text: t };
      }
    });
    return out ?? c;
  };
  const edits: Obj = {};
  const messages = body.messages;
  if (Array.isArray(messages)) {
    let next: unknown[] | null = null;
    messages.forEach((m: Obj, i) => {
      if (!m || typeof m !== "object") return;
      const c = content(m.content);
      if (c !== m.content) (next ??= messages.slice())[i] = { ...m, content: c };
    });
    if (next) edits.messages = next;
  }
  const system = content(body.system);
  if (system !== body.system) edits.system = system;
  const input = body.input;
  if (typeof input === "string") {
    const t = mask(input);
    if (t !== input) edits.input = t;
  } else if (Array.isArray(input)) {
    const t = input.map((s) => (typeof s === "string" ? mask(s) : s));
    if (t.some((s, i) => s !== input[i])) edits.input = t;
  }
  return Object.keys(edits).length ? { body: { ...body, ...edits }, count } : { body, count };
}
