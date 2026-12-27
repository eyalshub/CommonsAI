import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import type { Config } from "../../core/config.ts";
import { op } from "../openapi.ts";
import { TIMEOUT, within } from "../reach/reach.ts";

/**
 * The scrape tools (Stage 2 of web research): geo_scrape and geo_compare. Thin callers of the `scrape` sidecar (deploy/chat-uis/scrape,
 * 127.0.0.1:8891), which owns the fetching, the browser and the compression. This file validates the URL (including the resolved IPs), bounds
 * the concurrency and the time, and records nothing itself: server.ts records the event.
 */
export const SCRAPE_TOOLS = ["geo_scrape", "geo_compare"] as const;
export type ScrapeTool = (typeof SCRAPE_TOOLS)[number];
export type Lookup = (host: string) => Promise<string[]>;
export type ScrapeDeps = { fetch?: typeof fetch; lookup?: Lookup };
export type ScrapeOutcome = { status: number; body: unknown; reached: boolean; ok: boolean; tier: string | null };

/** Everything a public web page is not: this host, private and shared ranges, link-local (cloud metadata), multicast, reserved. IPv4-mapped IPv6 is checked as IPv4 by BlockList. */
const BLOCKED = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const)
  BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) BLOCKED.addSubnet(net, bits, "ipv6");

/** True when `ip` (a literal address) must never be fetched. */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  return v === 0 || BLOCKED.check(ip, v === 4 ? "ipv4" : "ipv6"); // not an address at all: refuse
}

const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);

/** Resolves the host of `href` and throws when it, or any address it resolves to, is not public. The sidecar re-checks every hop; this is the gateway's own gate. */
export async function assertPublicUrl(href: string, lookup: Lookup = systemLookup): Promise<void> {
  const host = new URL(href).hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) throw new Error(`host ${host} is not a public address`);
  const ips = isIP(host) ? [host] : await lookup(host).catch(() => { throw new Error(`host ${host} does not resolve`); });
  if (!ips.length) throw new Error(`host ${host} does not resolve`);
  for (const ip of ips) if (isBlockedIp(ip)) throw new Error(`host ${host} resolves to a non-public address`);
}

const URL_FIELD = z.string().max(2048).superRefine((s, ctx) => {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return ctx.addIssue({ code: "custom", message: "not a URL" });
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") ctx.addIssue({ code: "custom", message: "must be http or https" });
  else if (u.username || u.password) ctx.addIssue({ code: "custom", message: "must not carry credentials" });
}).transform((s) => new URL(s).href); // the normalized href goes to Python, which must read the host Node checked
const COUNTRY = z.string().regex(/^[A-Za-z]{2}$/, "a 2-letter ISO country code").transform((s) => s.toUpperCase());
const QUERY = z.string().min(1).max(300);

export const SCRAPE_SCHEMAS = {
  geo_scrape: z.object({
    url: URL_FIELD,
    country_code: COUNTRY.optional(),
    query: QUERY.optional(),
    page_id: z.string().regex(/^[a-f0-9]{6,32}$/, "a page_id from an earlier geo_scrape").optional(),
    section_id: z.string().regex(/^sec_\d{1,3}$/, "a section id like sec_2").optional(),
  }).refine((v) => (v.page_id === undefined) === (v.section_id === undefined), { message: "page_id and section_id go together", path: ["section_id"] }),
  geo_compare: z.object({
    url: URL_FIELD,
    countries: z.array(COUNTRY).min(2).max(5).refine((a) => new Set(a).size === a.length, "countries must be distinct"),
    query: QUERY.optional(),
  }),
};

export const SCRAPE_DESCRIPTION = "Stage 2 page tools with geo-targeting: deep extraction of one URL, or the same URL compared across countries. Use search first to find URLs.";
const RESPONSE = "{ok, url, final_url, country, egress_used, fetch_tier, detected_currency, title, markdown (at most about 3,500 chars), sections (outline 'sec_N: title (chars)'), page_id, truncated, error {code, message, hint}}. blocked: true when the page could not be fetched.";

/** The OpenAPI paths of the two scrape tools. */
export function scrapePaths(): Record<string, unknown> {
  const url = { type: "string", format: "uri", maxLength: 2048, description: "An http(s) page URL on the public internet. Private, loopback and link-local addresses are refused." };
  const query = { type: "string", minLength: 1, maxLength: 300, description: "What you are looking for on the page (e.g. 'price shipping VAT'); ranks which text is kept." };
  return {
    "/geo_scrape": op(
      "geo_scrape",
      "Stage 2 deep page extractor with optional geo-targeting (2-letter ISO country_code like US, DE, GB, JP, IL). Use AFTER search_web finds a URL, when basic page fetch is blocked/empty (403 or JS-heavy page), or when you need country-specific pricing/availability or a specific section (via page_id + section_id). Not a web search: use search_web first to discover URLs.",
      {
        url,
        country_code: { type: "string", pattern: "^[A-Za-z]{2}$", description: "Two-letter ISO country to browse from, e.g. DE. Optional." },
        query,
        page_id: { type: "string", description: "page_id from an earlier geo_scrape answer; with section_id returns that section in full." },
        section_id: { type: "string", description: "A section id from the 'sections' outline, e.g. sec_2. Needs page_id." },
      },
      ["url"],
      RESPONSE,
    ),
    "/geo_compare": op(
      "geo_compare",
      "Compare prices, currency, availability, or regional terms for a single URL across 2–5 country codes in parallel (e.g. ['US', 'DE', 'IL']). Use when comparing regional pricing or geo-restricted content across countries.",
      { url, countries: { type: "array", minItems: 2, maxItems: 5, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z]{2}$" }, description: "2–5 distinct ISO country codes." }, query },
      ["url", "countries"],
      "{ok, url, countries: {<CC>: {ok, egress_used, fetch_tier, detected_currency, title, markdown, page_id, error}}, truncated}. Each country gets an equal share of about 3,500 chars.",
    ),
  };
}

/** The scrape caller: a FIFO semaphore `max_concurrency` wide around one HTTP call to the sidecar, all bounded by `timeout_ms` from the start of the wait. */
export function createScrape(cfg: NonNullable<Config["tools"]["scrape"]>, deps: ScrapeDeps = {}) {
  const doFetch = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? systemLookup;
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () => new Promise<void>((r) => (active < cfg.max_concurrency ? (active++, r()) : queue.push(r)));
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };

  async function call(tool: ScrapeTool, input: Record<string, unknown>): Promise<ScrapeOutcome> {
    const deadline = Date.now() + cfg.timeout_ms;
    const fail = (status: number, error: string, reached = false): ScrapeOutcome => ({ status, body: { error }, reached, ok: false, tier: null });
    const late = `the scrape service did not answer within ${Math.round(cfg.timeout_ms / 1000)} s`;
    try {
      await assertPublicUrl(String(input.url), lookup);
    } catch (e) {
      return fail(400, `url: ${(e as Error).message}`);
    }
    const slot = acquire();
    if ((await within(slot, cfg.timeout_ms)) === TIMEOUT) {
      void slot.then(release); // the grant that lands after the deadline goes straight to the next waiter
      return fail(504, late);
    }
    try {
      const left = deadline - Date.now();
      if (left <= 0) return fail(504, late);
      const res = await doFetch(`${cfg.url.replace(/\/$/, "")}/${tool === "geo_scrape" ? "scrape" : "compare"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sidecarBody(tool, input)),
        signal: AbortSignal.timeout(left),
      });
      const text = await res.text();
      let doc: Record<string, unknown> | null = null;
      try {
        const v: unknown = JSON.parse(text);
        if (v && typeof v === "object" && !Array.isArray(v)) doc = v as Record<string, unknown>;
      } catch {}
      if (!doc) return fail(502, text.slice(0, 500) || `the scrape service answered ${res.status} without JSON`, true);
      if (res.status >= 500) return { status: 502, body: { error: String(doc.error ?? `the scrape service answered ${res.status}`).slice(0, 500) }, reached: true, ok: false, tier: null };
      return { status: 200, body: doc, reached: true, ok: doc.ok === true, tier: typeof doc.fetch_tier === "string" ? doc.fetch_tier : null };
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return fail(504, late, true);
      return fail(502, `the scrape service is not reachable: ${(e as Error).message}`.slice(0, 500));
    } finally {
      release();
    }
  }

  async function probe(): Promise<string> {
    try {
      const res = await doFetch(`${cfg.url.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(3000) });
      const h = (await res.json()) as { ok?: unknown; browser?: unknown };
      return h.ok === true ? `tools: scrape ok (browser ${h.browser === true ? "on" : "off"})` : `tools: scrape NOT healthy (HTTP ${res.status})`;
    } catch (e) {
      return `tools: scrape NOT found (${e instanceof Error ? e.message : String(e)})`;
    }
  }

  return { call, probe };
}

/** The sidecar's field names; only what the tool schema allows goes across. */
function sidecarBody(tool: ScrapeTool, input: Record<string, unknown>): Record<string, unknown> {
  const { url, country_code, countries, query, page_id, section_id } = input;
  return tool === "geo_compare" ? { url, countries, query } : { url, country_code, query, page_id, section_id };
}
