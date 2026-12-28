import { tokens } from "./tokens.ts";

/** Which pages a reply stands on: one number per page over the whole chat, what kind of site it is, and whether it only repeats another page. */
export type Source = { n: number; url: string; title: string };

/** The address that identifies a page: no fragment, tracking parameters, `www.` or closing slash. */
export function canonicalUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  for (const k of [...u.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid|msclkid|mc_[ce]id|igshid)$/i.test(k)) u.searchParams.delete(k);
  return `${u.host.replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

const hostOf = (raw: string): string => {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return raw;
  }
};

/** The site a page belongs to (`news.bbc.co.uk` → `bbc.co.uk`). shortcut: a short list of two-part endings, the public suffix list when a wrong merge shows up. */
export function siteOf(raw: string): string {
  const parts = hostOf(raw).split(".");
  return parts.slice(/^(ac|co|com|edu|gov|k12|muni|net|org)$/.test(parts.at(-2) ?? "") && parts.at(-1)!.length === 2 ? -3 : -2).join(".");
}

const USER_POSTS = new Set("reddit.com quora.com medium.com substack.com x.com twitter.com facebook.com instagram.com tiktok.com youtube.com linkedin.com pinterest.com stackexchange.com stackoverflow.com blogspot.com wordpress.com tumblr.com".split(" "));
const RELEASES = new Set("prnewswire.com businesswire.com globenewswire.com accesswire.com einpresswire.com".split(" "));

/** What the host alone says about a page, for the model to weigh; null when it says nothing. A hint, not a trust score. */
export function sourceKind(raw: string): string | null {
  const site = siteOf(raw);
  if (/(^|\.)(gov|edu|mil|int)$|(^|\.)(gov|ac|edu|muni)\.[a-z]{2}$/.test(hostOf(raw))) return "government or academic";
  if (site === "wikipedia.org") return "encyclopedia";
  if (USER_POSTS.has(site)) return "user posts";
  if (RELEASES.has(site)) return "press release";
  return null;
}

/** Search hits with each page once, and the third and later hits of one site after the others, so one site cannot fill the list. */
export function spread<T extends { url: string }>(hits: T[]): T[] {
  const pages = new Set<string>();
  const perSite = new Map<string, number>();
  const first: T[] = [];
  const later: T[] = [];
  for (const h of hits) {
    const page = canonicalUrl(h.url);
    if (pages.has(page)) continue;
    pages.add(page);
    const n = (perSite.get(siteOf(h.url)) ?? 0) + 1;
    perSite.set(siteOf(h.url), n);
    (n > 2 ? later : first).push(h);
  }
  return [...first, ...later];
}

const SHINGLE = 8;
const COPY_CHARS = 50_000;
/** The runs of 8 words of a text. */
function shingles(text: string): Set<string> {
  const w = tokens(text.slice(0, COPY_CHARS));
  return new Set(w.slice(0, Math.max(0, w.length - SHINGLE + 1)).map((_, i) => w.slice(i, i + SHINGLE).join(" ")));
}

/** The citation numbers of one reply, going on from the pages earlier replies opened. */
export class SourceBook {
  /** Pages of earlier replies by number; in an old chat whose replies reused numbers, the newest one owns it. */
  readonly earlier: ReadonlyMap<number, Source>;
  private readonly byPage = new Map<string, number>();
  private last = 0;
  private readonly read = new Map<number, Set<string>>();
  constructor(earlier: Source[] = []) {
    this.earlier = new Map(earlier.map((s) => [s.n, s]));
    for (const s of this.earlier.values()) this.byPage.set(canonicalUrl(s.url), s.n);
    this.last = Math.max(0, ...this.earlier.keys());
  }
  number(url: string): number {
    const page = canonicalUrl(url);
    const n = this.byPage.get(page) ?? ++this.last;
    this.byPage.set(page, n);
    return n;
  }
  /** The other page of this reply that has at least half of this page's text (or this one of it), null when none: two copies are one source. */
  repeats(n: number, text: string): number | null {
    const mine = shingles(text);
    this.read.set(n, mine);
    for (const [other, theirs] of this.read) {
      const small = Math.min(mine.size, theirs.size);
      if (other === n || small < 30) continue;
      let same = 0;
      for (const s of mine) if (theirs.has(s)) same++;
      if (same >= small / 2) return other;
    }
    return null;
  }
}
