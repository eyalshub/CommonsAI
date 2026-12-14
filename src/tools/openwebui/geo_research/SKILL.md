---
name: Geo Research
description: >
  Two-stage web research. Stage 1 finds URLs with web search and reads ordinary pages. Stage 2 (geo_scrape, geo_compare) is for pages
  that block the basic reader, need a country's view (prices, stock, shipping, VAT), or are too long to read in one answer.
---

# Geo Research

## Stage 1: discover (cheap, always first)
1. Search the web first (`search_web` / `web_search_local`). Never guess URLs.
2. Read ordinary pages with the basic page fetch (`fetch_url`). GitHub, Reddit, YouTube and similar: `reach_read` / `reach_search` / `reach_subtitle`.
3. Stop here when the answer is in what you read.

## Stage 2: escalate (only with a reason)
Use `geo_scrape(url, country_code?, query?)` when:
- the basic fetch failed: HTTP 403 or 429, an anti-bot page, or an empty page that needs JavaScript;
- the user wants a country's view of a page (price, currency, availability, shipping, VAT, language): pass `country_code` (US, DE, GB, JP, IL …);
- you need prices or stock from a product page: pass a short `query` such as `price shipping VAT` so the right text is kept.

Use `geo_compare(url, countries=[…2 to 5 codes…], query?)` to compare one URL across countries. It is a quick check (no browser). If a country comes back blocked, run `geo_scrape` for that country alone.

## Drill down, do not re-search
`geo_scrape` answers in about 3,500 characters. When `truncated` is true it also gives `sections` (`sec_2: Shipping (812 chars)`) and a `page_id`. Read one section in full with `geo_scrape(url, page_id=…, section_id="sec_2")`. If it says `page_expired`, call `geo_scrape(url)` again without the ids.

## Rules
- Report `detected_currency`, `final_url` and `egress_used` with prices. `egress_used: direct:no-proxy-for-XX` means no proxy is set for that country: only the page language changed, not the location. Say so; never present it as that country's price.
- `blocked: true` is an answer: say the page blocks readers and try another source. Do not repeat the same call.
- Never pass private addresses, localhost or URLs with credentials: they are refused.
- Batch independent calls in one round (up to 3). The tools are slow (up to 25 s).
