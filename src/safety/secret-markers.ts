import { createHmac, randomBytes } from "node:crypto";
import type { Format } from "../models/catalog.ts";
import { maskWith, type SecretKind } from "./redact.ts";

type Obj = Record<string, any>;

// The marker of a secret is SECRET_ + 12 hex of HMAC(value): the same in every request, so provider caches hold, and useless for guessing the value.
// The key lives as long as the process. No value is stored: the client resends its whole history, so each request rebuilds its own map.
// No brackets: some providers write `<` as \u003c inside JSON arguments.
const KEY = randomBytes(32);
const markerOf = (value: string) => `SECRET_${createHmac("sha256", KEY).update(value).digest("hex").slice(0, 12).toUpperCase()}`;
const EXACT = /SECRET_[0-9A-F]{12}/g;

/** A reference or a placeholder, not a value. */
const REFERENCE = /^(?:\$\{?\w+\}?|\$\{\{.*\}\}|\{\{.*\}\}|<[^>]*>|%\w+%|\\|\*+)$/;
/** An own key shorter than this would replace ordinary text all over a tool result. */
const OWN_MIN = 8;

export type Hidden = {
  body: Record<string, unknown>; // the same object when nothing was hidden
  markers: ReadonlyMap<string, string>; // marker → value; stays in memory for this request only
  count: number; // occurrences hidden
  found: ReadonlyMap<string, SecretKind>; // one entry per distinct secret, keyed by its marker; never a value
  kinds: Partial<Record<SecretKind, number>>;
};

/** Edits every string of a JSON value; unchanged parts are shared. */
function deep(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (!v || typeof v !== "object") return v;
  let out: any = null;
  for (const [k, x] of Object.entries(v)) {
    const y = deep(x, f);
    if (y !== x) (out ??= Array.isArray(v) ? v.slice() : { ...v })[k] = y;
  }
  return out ?? v;
}

/** The arguments string of an OpenAI tool call: its strings are edited decoded, so a value matches its spelling elsewhere. */
function editArgs(raw: unknown, f: (s: string) => string): unknown {
  if (typeof raw !== "string") return raw;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return f(raw); }
  const next = deep(v, f);
  return next === v ? raw : JSON.stringify(next);
}

/** Text, tool calls, tool results and text documents. Anything else (signed thinking, images, ids, server tools) is returned as it is. */
function editContent(c: unknown, f: (s: string) => string): unknown {
  if (typeof c === "string") return f(c);
  if (!Array.isArray(c)) return c;
  let out: unknown[] | null = null;
  c.forEach((p: Obj, i) => {
    let q = p;
    const set = (key: string, v: unknown) => { if (v !== p[key]) q = { ...p, [key]: v }; };
    if (p?.type === "text" && typeof p.text === "string") set("text", f(p.text));
    else if (p?.type === "tool_use") set("input", deep(p.input, f));
    else if (p?.type === "tool_result") set("content", editContent(p.content, f));
    else if (p?.type === "document" && p.source?.type === "text") set("source", deep(p.source, f));
    if (q !== p) (out ??= c.slice())[i] = q;
  });
  return out ?? c;
}

function editBody(body: Obj, f: (s: string) => string): Obj {
  const edits: Obj = {};
  const system = editContent(body.system, f);
  if (system !== body.system) edits.system = system;
  if (Array.isArray(body.messages)) {
    let next: unknown[] | null = null;
    body.messages.forEach((m: Obj, i: number) => {
      if (!m || typeof m !== "object") return;
      const e: Obj = {};
      const content = editContent(m.content, f);
      if (content !== m.content) e.content = content;
      if (Array.isArray(m.tool_calls)) {
        const calls = m.tool_calls.map((t: Obj) => {
          const a = editArgs(t?.function?.arguments, f);
          return a === t?.function?.arguments ? t : { ...t, function: { ...t.function, arguments: a } };
        });
        if (calls.some((t: Obj, k: number) => t !== m.tool_calls[k])) e.tool_calls = calls;
      }
      if (Object.keys(e).length) (next ??= body.messages.slice())[i] = { ...m, ...e };
    });
    if (next) edits.messages = next;
  }
  return Object.keys(edits).length ? { ...body, ...edits } : body;
}

/**
 * A client's body as the provider gets it: every secret in it, tool results included, replaced by its marker. Two passes: the rules find the secrets,
 * then a value found once is hidden wherever else it is written. The input is never mutated.
 */
export function hideSecrets(body: Record<string, unknown>, ownSecrets: readonly string[] = []): Hidden {
  const markers = new Map<string, string>();
  const found = new Map<string, SecretKind>();
  const foreign = new Set<string>(); // marker-shaped text the client itself sent
  const own = ownSecrets.filter((s) => s.length >= OWN_MIN);
  let count = 0;
  const mark = (value: string) => {
    const m = markerOf(value);
    markers.set(m, value);
    return m;
  };
  const mask = (text: string, kind: SecretKind): string => {
    if (markers.has(text)) return text; // an earlier rule hid exactly this value
    const value = text.replace(EXACT, (m) => markers.get(m) ?? m); // a wider match around a hidden value hides the whole
    if (value.length < 3 || REFERENCE.test(value)) return text;
    // a private key goes line by line, without the line numbers a read tool prints, so the lines written back are the file's own
    if (/[\r\n]/.test(value) && kind !== "private_key") return text;
    if (!found.has(markerOf(value))) found.set(markerOf(value), kind);
    if (kind !== "private_key") return mark(value);
    const hideLine = (line: string) => {
      const at = /^\s*(?:\d+[→\t|:])?\s*/.exec(line)![0].length;
      const v = line.slice(at).trimEnd();
      return v ? line.slice(0, at) + mark(v) + line.slice(at + v.length) : line;
    };
    return value.split(/((?:\\[rn]|[\r\n])+)/).map((line, i) => (i % 2 ? line : hideLine(line))).join("");
  };
  const byRules = editBody(body, (s) => {
    for (const [m] of s.matchAll(EXACT)) foreign.add(m);
    const r = maskWith(s, own, mask, true);
    count += r.count;
    return r.text;
  });
  // only values that cannot be an ordinary word: hiding every "postgres" would leave the model nothing to read
  const known = [...markers].filter(([, v]) => v.length >= 8 && /\d/.test(v) && /[a-z]/i.test(v) && !/\s/.test(v)).sort((a, b) => b[1].length - a[1].length);
  const out = known.length
    ? editBody(byRules, (s) => {
        for (const [m, v] of known) if (s.includes(v)) s = s.replaceAll(v, () => (count++, m));
        return s;
      })
    : byRules;
  const kinds: Hidden["kinds"] = {};
  for (const k of found.values()) kinds[k] = (kinds[k] ?? 0) + 1;
  if (markers.size) for (const m of foreign) if (!markers.has(m)) markers.set(m, m);
  return { body: out, markers, count, found, kinds };
}

/** A tool call holds something that was a marker and no longer is one: the call must not run. */
export class MarkerChanged extends Error {
  constructor() {
    super("Commons stopped this reply: the model changed the marker of a hidden secret inside a tool call, so the call was not passed on. Ask again.");
  }
}

const CANDIDATE = /SECRET[^A-Za-z0-9]{0,3}([0-9A-F]{4,12})/gi;
/** The end of a piece that may still grow into a marker. */
const TAIL = /(?:SECRET[^A-Za-z0-9]{0,3}[0-9A-F]{0,11}|SECRE|SECR|SEC|SE|S)$/i;

/** Puts values back into an answer, text or tool arguments (JSON text), whole or in pieces cut anywhere. `args`: escape for JSON, and throw MarkerChanged. */
export class Revealer {
  private readonly held = new Map<string, string>(); // channel → a tail that may be the start of a marker
  private readonly markers: ReadonlyMap<string, string>;
  private readonly codes: string[];
  constructor(markers: ReadonlyMap<string, string>) {
    this.markers = markers;
    this.codes = [...markers.keys()].map((m) => m.slice(7));
  }
  push(channel: string, piece: string, args: boolean): string {
    const buf = (this.held.get(channel) ?? "") + piece;
    const tail = TAIL.exec(buf)?.[0] ?? "";
    this.held.set(channel, tail);
    return this.whole(buf.slice(0, buf.length - tail.length), args);
  }
  /** What is still held on a channel that ended. */
  flush(channel: string, args: boolean): string {
    const rest = this.held.get(channel) ?? "";
    this.held.delete(channel);
    return this.whole(rest, args);
  }
  whole(text: string, args: boolean): string {
    return text.replace(CANDIDATE, (m, hex: string) => {
      const value = this.markers.get(m);
      if (value !== undefined) return args ? JSON.stringify(value).slice(1, -1) : value;
      const c = hex.toUpperCase();
      if (args && (/^SECRET_[0-9A-F]{12}$/.test(m) || this.codes.some((k) => k.startsWith(c.slice(0, 4)) || k.endsWith(c.slice(-4))))) throw new MarkerChanged();
      return m;
    });
  }
  json(v: unknown): unknown {
    return v === undefined ? v : JSON.parse(this.whole(JSON.stringify(v), true));
  }
}

/** One answer, stream events or a whole body, in the provider's format. Only what the client reads or runs is edited: never thinking or server tools. */
export function revealAnswer(markers: ReadonlyMap<string, string>, kind: Format): { event(ev: Obj): Obj[]; body(b: Obj): Obj } {
  const r = new Revealer(markers);
  if (kind === "anthropic") {
    const open = new Map<number, "text" | "tool_use">();
    return {
      event(ev) {
        const at = String(ev.index);
        if (ev.type === "content_block_start") {
          const b: Obj = ev.content_block ?? {};
          if (b.type !== "text" && b.type !== "tool_use") return [ev];
          open.set(ev.index, b.type);
          return [{ ...ev, content_block: b.type === "text" ? { ...b, text: r.push(at, b.text ?? "", false) } : { ...b, input: r.json(b.input) } }];
        }
        const type = open.get(ev.index);
        if (type && ev.type === "content_block_delta") {
          if (type === "text" && typeof ev.delta?.text === "string") return [{ ...ev, delta: { ...ev.delta, text: r.push(at, ev.delta.text, false) } }];
          if (type === "tool_use" && typeof ev.delta?.partial_json === "string") return [{ ...ev, delta: { ...ev.delta, partial_json: r.push(at, ev.delta.partial_json, true) } }];
        }
        if (type && ev.type === "content_block_stop") {
          open.delete(ev.index);
          const rest = r.flush(at, type === "tool_use");
          if (rest) return [{ type: "content_block_delta", index: ev.index, delta: type === "text" ? { type: "text_delta", text: rest } : { type: "input_json_delta", partial_json: rest } }, ev];
        }
        return [ev];
      },
      body: (b) => (Array.isArray(b.content) ? { ...b, content: b.content.map((p: Obj) => (p?.type === "text" ? { ...p, text: r.whole(p.text ?? "", false) } : p?.type === "tool_use" ? { ...p, input: r.json(p.input) } : p)) } : b),
    };
  }
  const args = (t: Obj, f: (a: string) => string): Obj => (typeof t?.function?.arguments === "string" ? { ...t, function: { ...t.function, arguments: f(t.function.arguments) } } : t);
  const calls = new Map<string, Obj>(); // choice → the tool calls seen, by the key their pieces are held under
  return {
    event(ev) {
      if (!Array.isArray(ev.choices) || !ev.choices.length) return [ev];
      const rest: Obj[] = []; // what the choices that end here still held
      const choices = ev.choices.map((c: Obj) => {
        const d: Obj = { ...c.delta };
        const n = String(c.index ?? 0);
        const seen: Obj = calls.get(n) ?? {};
        calls.set(n, seen);
        if (typeof d.content === "string") d.content = r.push(n, d.content, false);
        if (Array.isArray(d.tool_calls))
          d.tool_calls = d.tool_calls.map((t: Obj) => {
            const key = `${n}:${t.index ?? t.id ?? seen.last ?? ""}`; // no index: a new id is a new call, no id continues the last one
            seen.last = key.slice(n.length + 1);
            (seen.keys ??= new Map()).set(key, t.index);
            return args(t, (a) => r.push(key, a, true));
          });
        if (c.finish_reason) {
          const content = r.flush(n, false);
          const tools = [...((seen.keys as Map<string, unknown>) ?? [])].flatMap(([key, index]) => {
            const a = r.flush(key, true);
            return a ? [{ ...(index === undefined ? {} : { index }), function: { arguments: a } }] : [];
          });
          if (content || tools.length) rest.push({ index: c.index ?? 0, delta: { ...(content ? { content } : {}), ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: null });
        }
        return c.delta ? { ...c, delta: d } : c;
      });
      if (!rest.length) return [{ ...ev, choices }];
      const { usage: _usage, ...bare } = ev;
      return [{ ...bare, choices: choices.map((c: Obj) => ({ ...c, finish_reason: null })) }, { ...bare, choices: rest }, { ...ev, choices: choices.map((c: Obj) => ({ ...c, delta: {} })) }];
    },
    body: (b) =>
      Array.isArray(b.choices)
        ? {
            ...b,
            choices: b.choices.map((c: Obj) => {
              if (!c?.message) return c;
              const m: Obj = { ...c.message };
              if (typeof m.content === "string") m.content = r.whole(m.content, false);
              if (Array.isArray(m.tool_calls)) m.tool_calls = m.tool_calls.map((t: Obj) => args(t, (a) => r.whole(a, true)));
              return { ...c, message: m };
            }),
          }
        : b,
  };
}
