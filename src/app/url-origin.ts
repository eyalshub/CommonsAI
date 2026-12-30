import type { Part } from "./chats.ts";

/**
 * Where a page address came from: the page tools run freely only for one the user wrote or an outside result gave,
 * because an address the model built can carry conversation text out. One object per reply.
 */
const PAGE_TOOLS = new Set(["fetch_url", "geo_scrape", "geo_compare", "reach_read", "reach_subtitle"]);
const SOURCE = /^(search_web|research_search|fetch_url|geo_scrape|geo_compare|reach_read|reach_subtitle|wikipedia_.+|linkedin_.+)$/;

const normal = (url: string): string | null => {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
};

/** Every http(s) address in a text, each also without the sentence punctuation after it. */
function addresses(text: string): string[] {
  const out: string[] = [];
  for (let [raw] of text.matchAll(/https?:\/\/[^\s<>"'`|\\^{}]+/gi)) {
    for (;;) {
      const url = normal(raw);
      if (url) out.push(url);
      if (!/[.,;:!?)\]*]$/.test(raw)) break;
      raw = raw.slice(0, -1);
    }
  }
  return out;
}

/** The arguments unescaped, so `https:\/\/` reads as the address it is. */
const unescaped = (raw: string): string => {
  try {
    return JSON.stringify(JSON.parse(raw));
  } catch {
    return raw;
  }
};

const decoded = (s: string): string => s.replace(/(%[0-9a-f]{2})+/gi, (run) => {
  try {
    return decodeURIComponent(run);
  } catch {
    return run;
  }
});

export class UrlOrigins {
  private readonly free = new Set<string>();
  private readonly sent = new Set<string>(); // addresses the model put in a tool argument: a result echoing one does not free it
  private readonly hasSecret: (text: string) => boolean;
  constructor(hasSecret: (text: string) => boolean) {
    this.hasSecret = hasSecret;
  }

  /** A user message, or a file the user attached. */
  user(text: string): void {
    for (const u of addresses(text)) this.free.add(u);
  }

  /** The stored tool parts of earlier replies, oldest first: only a web search's own result links count. */
  earlier(parts: Part[]): void {
    for (const p of parts) {
      if (p.type !== "tool") continue;
      for (const u of addresses(unescaped(p.args))) this.sent.add(u);
      if (p.name === "search_web" || p.name === "research_search") for (const s of [...(p.leads ?? []), ...(p.sources ?? [])]) this.found(s.url); // sources: research pages, and chats stored before leads
    }
  }

  /** "ok" to run; "ask" the user first; "secret": refuse. A call with no readable address is the tool's to refuse. */
  check(name: string, args: Record<string, unknown>): "ok" | "ask" | "secret" {
    if (!PAGE_TOOLS.has(name) || typeof args.url !== "string") return "ok";
    const url = normal(args.url);
    if (!url || this.free.has(url)) return "ok";
    return this.hasSecret(args.url) || this.hasSecret(decoded(url)) ? "secret" : "ask";
  }

  /** After a call: its arguments, and the text of its result when it succeeded. */
  ran(name: string, rawArgs: string, result: string | null): void {
    for (const u of addresses(unescaped(rawArgs))) this.sent.add(u);
    if (result !== null && SOURCE.test(name)) for (const u of addresses(result)) this.found(u);
  }

  private found(url: string): void {
    const u = normal(url);
    if (u && !this.sent.has(u)) this.free.add(u);
  }
}
