# Stage 2 page tools for Commons (geo_scrape / geo_compare): POST /scrape, POST /compare, GET /health. Loopback only by compose, so no key check.
# Tier 1: curl_cffi (browser TLS fingerprint). Tier 2: headless Chromium, only on /scrape, one page at a time, stopped after SCRAPE_BROWSER_IDLE_SEC.
# The answer is always one JSON envelope of at most ~3,500 chars of page text: structured data first, then the best-scoring blocks, then a section outline.
import asyncio
import hashlib
import ipaddress
import json
import math
import os
import re
import socket
import threading
import time
from collections import Counter, OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlsplit

BUDGET = 3500  # chars of page text per answer
MAX_BODY = 2_000_000  # bytes of HTML parsed
MAX_HOPS = 5
EGRESS_MAP = json.loads(os.environ.get("GEO_EGRESS_MAP") or "{}")
DEFAULT_EGRESS = os.environ.get("SCRAPE_DEFAULT_EGRESS") or "direct"
ENABLE_BROWSER = (os.environ.get("SCRAPE_ENABLE_BROWSER") or "true").lower() == "true"
IDLE_SEC = int(os.environ.get("SCRAPE_BROWSER_IDLE_SEC") or "30")
LANG = {  # country -> (Accept-Language, locale, timezone); unknown countries get English/UTC
    "US": ("en-US,en;q=0.9", "en-US", "America/New_York"), "GB": ("en-GB,en;q=0.9", "en-GB", "Europe/London"),
    "DE": ("de-DE,de;q=0.9,en;q=0.5", "de-DE", "Europe/Berlin"), "FR": ("fr-FR,fr;q=0.9,en;q=0.5", "fr-FR", "Europe/Paris"),
    "ES": ("es-ES,es;q=0.9,en;q=0.5", "es-ES", "Europe/Madrid"), "IT": ("it-IT,it;q=0.9,en;q=0.5", "it-IT", "Europe/Rome"),
    "NL": ("nl-NL,nl;q=0.9,en;q=0.5", "nl-NL", "Europe/Amsterdam"), "JP": ("ja-JP,ja;q=0.9,en;q=0.5", "ja-JP", "Asia/Tokyo"),
    "IL": ("he-IL,he;q=0.9,en;q=0.5", "he-IL", "Asia/Jerusalem"), "CA": ("en-CA,en;q=0.9", "en-CA", "America/Toronto"),
    "AU": ("en-AU,en;q=0.9", "en-AU", "Australia/Sydney"), "IN": ("en-IN,en;q=0.9", "en-IN", "Asia/Kolkata"),
    "BR": ("pt-BR,pt;q=0.9,en;q=0.5", "pt-BR", "America/Sao_Paulo"), "MX": ("es-MX,es;q=0.9,en;q=0.5", "es-MX", "America/Mexico_City"),
    "SE": ("sv-SE,sv;q=0.9,en;q=0.5", "sv-SE", "Europe/Stockholm"), "PL": ("pl-PL,pl;q=0.9,en;q=0.5", "pl-PL", "Europe/Warsaw"),
    "TR": ("tr-TR,tr;q=0.9,en;q=0.5", "tr-TR", "Europe/Istanbul"), "AE": ("ar-AE,ar;q=0.9,en;q=0.5", "ar-AE", "Asia/Dubai"),
    "SG": ("en-SG,en;q=0.9", "en-SG", "Asia/Singapore"), "KR": ("ko-KR,ko;q=0.9,en;q=0.5", "ko-KR", "Asia/Seoul"),
}


class Refused(Exception):
    pass


# ---------- SSRF guard ----------

def public_ip(ip):
    a = ipaddress.ip_address(ip)
    if a.version == 6 and a.ipv4_mapped:
        a = a.ipv4_mapped
    return a.is_global and not a.is_multicast  # not private, loopback, link-local, shared, reserved, unspecified, documentation


def check_url(url):
    """Raises Refused unless `url` is http(s), has no credentials, and every address its host resolves to is public."""
    p = urlsplit(url)
    if p.scheme not in ("http", "https"):
        raise Refused("only http and https URLs")
    if p.username or p.password:
        raise Refused("credentials in the URL")
    host = p.hostname
    if not host:
        raise Refused("no host")
    try:
        ips = {i[4][0].split("%")[0] for i in socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80), proto=socket.IPPROTO_TCP)}
    except socket.gaierror:
        raise Refused(f"{host} does not resolve")
    if not ips or not all(public_ip(i) for i in ips):
        raise Refused(f"{host} resolves to a non-public address")


# ---------- geo egress ----------

def egress_for(country):
    """(proxy url or None, label for the answer). The label never carries the proxy's address or credentials."""
    if country and EGRESS_MAP.get(country):
        return EGRESS_MAP[country], f"proxy:{country}"
    if DEFAULT_EGRESS != "direct":
        return DEFAULT_EGRESS, "proxy:default"
    return None, f"direct:no-proxy-for-{country}" if country else "direct"


# ---------- tier 1: curl_cffi ----------

CHALLENGE = ("cf-chl", "just a moment...", "attention required! | cloudflare", "_incapsula_resource", "px-captcha", "captcha-delivery.com", "errors.edgesuite.net", "access denied")


def looks_blocked(status, html, text):
    low = html[:60000].lower()
    if status in (403, 429, 503) or any(m in low for m in CHALLENGE) and len(text) < 1500:
        return "blocked"
    if len(text) < 200 and ("<script" in low) and re.search(r'id="(root|__next|app)"|<noscript', low):
        return "js_shell"  # an app shell that needs a browser
    return None


async def fetch_tier1(url, country, proxy):
    from curl_cffi.requests import AsyncSession

    headers = {"Accept-Language": LANG.get(country, ("en-US,en;q=0.9",))[0]}
    async with AsyncSession(impersonate="chrome", verify=True, timeout=15) as s:
        for _ in range(MAX_HOPS + 1):
            await asyncio.get_running_loop().run_in_executor(None, check_url, url)
            r = await s.get(url, headers=headers, proxies={"http": proxy, "https": proxy} if proxy else None, allow_redirects=False)
            if r.status_code in (301, 302, 303, 307, 308) and r.headers.get("location"):
                url = urljoin(url, r.headers["location"])
                continue
            return r.status_code, url, r.content[:MAX_BODY].decode(r.charset or "utf-8", errors="replace")
    raise Refused("too many redirects")


# ---------- tier 2: Chromium on demand ----------

class Browser:
    def __init__(self):
        self.sem = asyncio.Semaphore(1)  # one page at a time: RAM
        self.pw = self.br = self.proxy_key = self.idle = None

    async def _stop(self):
        self.idle = None
        br, pw, self.br, self.pw = self.br, self.pw, None, None
        for closer in (br and br.close, pw and pw.stop):
            if closer:
                try:
                    await closer()
                except Exception:
                    pass

    async def fetch(self, url, country, proxy):
        from playwright.async_api import async_playwright

        async with self.sem:
            if self.idle:
                self.idle.cancel()
            if self.br and self.proxy_key != proxy:
                await self._stop()
            if not self.br:
                self.pw = await async_playwright().start()
                opts = {"args": ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"]}
                if proxy:  # Chromium resolves SOCKS hosts remotely by itself and does not know the socks5h scheme
                    opts["proxy"] = {"server": proxy.replace("socks5h://", "socks5://")}
                self.br, self.proxy_key = await self.pw.chromium.launch(**opts), proxy
            lang, locale, tz = LANG.get(country, ("en-US,en;q=0.9", "en-US", "UTC"))
            ctx = await self.br.new_context(locale=locale, timezone_id=tz, extra_http_headers={"Accept-Language": lang}, service_workers="block")
            checked = {}

            async def gate(route):  # every request, redirects included, passes the SSRF guard; heavy resources never load
                req = route.request
                if req.resource_type in ("image", "font", "stylesheet", "media"):
                    return await route.abort()
                host = urlsplit(req.url).hostname or ""
                if host not in checked:
                    try:
                        await asyncio.get_running_loop().run_in_executor(None, check_url, req.url)
                        checked[host] = True
                    except Refused:
                        checked[host] = False
                await (route.continue_() if checked[host] else route.abort())

            try:
                await ctx.route("**/*", gate)
                page = await ctx.new_page()
                resp = await page.goto(url, wait_until="domcontentloaded", timeout=20000)
                try:
                    await page.wait_for_load_state("networkidle", timeout=4000)
                except Exception:
                    pass
                return (resp.status if resp else 0), page.url, (await page.content())[:MAX_BODY]
            finally:
                await ctx.close()  # the page's memory goes back at once
                self.idle = asyncio.get_running_loop().call_later(IDLE_SEC, lambda: asyncio.ensure_future(self._stop()))


# ---------- reading the page ----------

COMMERCE = "price prices pricing cost total tax vat shipping delivery stock available availability currency month monthly per year usd eur gbp ils jpy cad aud".split()
MONEY = re.compile(r"(?:[$€£¥₪₹]\s?\d[\d.,]*|\d[\d.,]*\s?(?:[$€£¥₪₹]|USD|EUR|GBP|ILS|JPY|CAD|AUD|CHF)\b|\b(?:USD|EUR|GBP|ILS|JPY|CAD|AUD|CHF)\s?\d[\d.,]*)", re.I)
SYMBOL = {"$": "USD", "€": "EUR", "£": "GBP", "¥": "JPY", "₪": "ILS", "₹": "INR"}
BOILER = re.compile(r"cookie|consent|newsletter|popup|modal|banner|sidebar|breadcrumb|advert|footer|navbar|menu|social|share", re.I)
BLOCKS = ("h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr", "dt", "dd", "blockquote", "pre", "figcaption")


def tokens(s):
    return re.findall(r"\w+", s.lower())


def bm25(blocks, query_terms):
    """BM25 over the blocks; query_terms is {term: weight}."""
    docs = [Counter(tokens(b)) for b in blocks]
    n, avg = len(docs), (sum(sum(d.values()) for d in docs) / max(len(docs), 1)) or 1
    out = []
    for d in docs:
        ln, score = sum(d.values()), 0.0
        for t, w in query_terms.items():
            f = d.get(t, 0)
            if f:
                df = sum(1 for x in docs if t in x)
                score += w * math.log(1 + (n - df + 0.5) / (df + 0.5)) * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * ln / avg))
        out.append(score)
    return out


def walk_next(o, out, depth=0):
    if depth > 8 or len(out) >= 12:
        return
    if isinstance(o, dict):
        for k, v in o.items():
            if k in ("price", "currency", "currencyCode", "availability", "sku", "lowPrice", "highPrice", "priceCurrency") and isinstance(v, (str, int, float)) and not any(x.startswith(f"{k}=") for x in out):
                out.append(f"{k}={v}")
            else:
                walk_next(v, out, depth + 1)
    elif isinstance(o, list):
        for v in o[:20]:
            walk_next(v, out, depth + 1)


def structured(doc):
    """compact key=value lines from JSON-LD (Product, Offer, AggregateOffer), OpenGraph and __NEXT_DATA__ (about 800 chars at most)."""
    lines, cur = [], None
    for s in doc.xpath('//script[@type="application/ld+json"]'):
        try:
            data = json.loads(s.text or "")
        except ValueError:
            continue
        stack = [data]
        while stack:
            o = stack.pop()
            if isinstance(o, list):
                stack.extend(o[:20])
            elif isinstance(o, dict):
                t = o.get("@type")
                t = t if isinstance(t, list) else [t]
                if any(x in ("Product", "Offer", "AggregateOffer") for x in t):
                    for k in ("name", "brand", "sku", "price", "lowPrice", "highPrice", "priceCurrency", "availability", "offerCount", "priceValidUntil"):
                        v = o.get(k)
                        v = v.get("name") if isinstance(v, dict) and k == "brand" else v
                        if isinstance(v, (str, int, float)):
                            lines.append(f"{k}={str(v).rsplit('/', 1)[-1] if k == 'availability' else v}")
                stack.extend(v for v in o.values() if isinstance(v, (dict, list)))
    for m in doc.xpath("//meta[@property or @name]"):
        k, v = (m.get("property") or m.get("name") or ""), m.get("content") or ""
        if v and k in ("og:title", "og:description", "og:locale", "product:price:amount", "product:price:currency", "og:price:amount", "og:price:currency"):
            lines.append(f"{k}={v[:160]}")
    nd = doc.xpath('//script[@id="__NEXT_DATA__"]')
    if nd:
        try:
            walk_next(json.loads(nd[0].text or ""), lines)
        except ValueError:
            pass
    seen, out, size = set(), [], 0
    for ln in lines:
        if ln not in seen and size + len(ln) < 800:
            seen.add(ln)
            out.append(ln)
            size += len(ln) + 1
    return out


def currency_of(struct, text):
    for ln in struct:
        if ln.split("=", 1)[0] in ("priceCurrency", "product:price:currency", "og:price:currency", "currency", "currencyCode") and re.fullmatch(r"[A-Za-z]{3}", ln.split("=", 1)[1].strip()):
            return ln.split("=", 1)[1].strip().upper()
    c = Counter()
    for m in MONEY.findall(text):
        code = re.search(r"USD|EUR|GBP|ILS|JPY|CAD|AUD|CHF", m, re.I)
        sym = next((SYMBOL[x] for x in m if x in SYMBOL), None)
        if code or sym:
            c[(code.group(0).upper() if code else sym)] += 1
    return c.most_common(1)[0][0] if c else None


def parse(html):
    """-> (title, structured lines, sections [{id, title, blocks}], page text)"""
    from lxml import html as lh

    doc = lh.fromstring(html)
    title = " ".join((doc.xpath("string(//title)") or "").split())[:160]
    struct = structured(doc)
    for el in doc.xpath("//script|//style|//noscript|//svg|//iframe|//nav|//footer|//header|//aside|//form|//template"):
        el.drop_tree()
    for el in doc.xpath("//*[@class or @id]"):
        if BOILER.search((el.get("class") or "") + " " + (el.get("id") or "")) and el.getparent() is not None and el.tag not in ("html", "body"):
            el.drop_tree()
    sections, seen = [{"id": "sec_1", "title": "Start", "blocks": []}], set()
    for el in doc.iter(*BLOCKS):
        if el.xpath(".//p|.//li|.//tr|.//h1|.//h2|.//h3|.//blockquote|.//pre"):
            continue  # its children are the blocks
        t = " ".join(el.text_content().split())
        if not t or t in seen:
            continue
        if el.tag in ("h1", "h2", "h3", "h4"):
            sections.append({"id": f"sec_{len(sections) + 1}", "title": t[:80], "blocks": []})
            seen.add(t)
            continue
        if len(t) >= 25 or MONEY.search(t):
            seen.add(t)
            sections[-1]["blocks"].append(t)
    sections = [s for s in sections if s["blocks"]]
    for i, s in enumerate(sections):
        s["id"] = f"sec_{i + 1}"
    return title, struct, sections, " ".join(b for s in sections for b in s["blocks"])


def pack(struct, sections, query, budget=BUDGET):
    """-> (markdown text, outline lines, truncated). structured data first, then the best blocks in page order, with markers for what was skipped."""
    outline = [f"{s['id']}: {s['title']} ({sum(len(b) for b in s['blocks'])} chars)" for s in sections]
    outline_txt = "\n".join(outline[:14]) + (f"\n…+{len(outline) - 14} more" if len(outline) > 14 else "")
    head = "\n".join(struct)
    room = max(budget - len(head) - len(outline_txt) - 40, 200)
    flat = [(s["id"], b) for s in sections for b in s["blocks"]]
    terms = {t: 1.0 for t in tokens(query or "")}
    for t in COMMERCE:
        terms.setdefault(t, 0.4)
    scores = bm25([b for _, b in flat], terms)
    scores = [sc + (2.0 if MONEY.search(b) else 0) for sc, (_, b) in zip(scores, flat)]
    keep, used = set(), 0
    for i in sorted(range(len(flat)), key=lambda i: -scores[i]):
        cost = min(len(flat[i][1]), 400) + 1
        if used + cost <= room:
            keep.add(i)
            used += cost
    out, gap = [], 0
    for i, (_, b) in enumerate(flat):
        if i in keep:
            if gap:
                out.append(f"…[+{gap} chars omitted]")
                gap = 0
            out.append(b if len(b) <= 400 else b[:400] + f"…[+{len(b) - 400} chars omitted]")
        else:
            gap += len(b)
    if gap:
        out.append(f"…[+{gap} chars omitted]")
    text = (head + "\n\n" if head else "") + "\n".join(out)
    return text[:budget], outline_txt.split("\n"), len(keep) < len(flat) or any(len(b) > 400 for _, b in flat)


# ---------- section cache ----------

class Cache:
    def __init__(self, ttl=600, cap=50):
        self.ttl, self.cap, self.d = ttl, cap, OrderedDict()

    def put(self, key, val):
        self.d[key] = (time.monotonic() + self.ttl, val)
        self.d.move_to_end(key)
        while len(self.d) > self.cap:
            self.d.popitem(last=False)

    def get(self, key):
        hit = self.d.get(key)
        if hit and hit[0] > time.monotonic():
            return hit[1]
        self.d.pop(key, None)
        return None


CACHE = Cache()


# ---------- the two operations ----------

def envelope(url, country, **kw):
    e = {"ok": False, "url": url, "final_url": None, "country": country, "egress_used": None, "fetch_tier": None, "detected_currency": None,
         "title": None, "markdown": "", "sections": [], "page_id": None, "truncated": False, "error": None}
    e.update(kw)
    return e


def err(code, message, hint, blocked=False):
    return {"code": code, "message": message, "hint": hint, **({"blocked": True} if blocked else {})}


def fit(e, limit=3950):
    """the whole JSON stays under the gateway's tool-result trim (4000 chars by default)"""
    over = len(json.dumps(e, ensure_ascii=False, separators=(",", ":"))) - limit
    if over > 0:
        e["markdown"], e["truncated"] = e["markdown"][: max(len(e["markdown"]) - over, 0)], True
    return e


async def read(url, country, query, browser_ok, browser, budget=BUDGET):
    proxy, label = egress_for(country)
    base = dict(egress_used=label)
    try:
        tier, status, final, html = 1, *await fetch_tier1(url, country, proxy)
    except Refused as r:
        return envelope(url, country, **base, error=err("refused", str(r), "this URL cannot be fetched"))
    except Exception as x:
        status, final, html = 0, url, ""
        tier1_err = f"{type(x).__name__}: {x}"[:200]
    else:
        tier1_err = None
    reason = None
    try:
        title, struct, sections, text = parse(html) if html else ("", [], [], "")
    except Exception:
        title, struct, sections, text = "", [], [], ""
    reason = "unreachable" if not html else looks_blocked(status, html, text)
    if reason and browser_ok and ENABLE_BROWSER:
        try:
            tier, status, final, html = 2, *await browser.fetch(url, country, proxy)
            title, struct, sections, text = parse(html)
            reason = looks_blocked(status, html, text)
        except Refused as r:
            return envelope(url, country, **base, fetch_tier="2", error=err("refused", str(r), "a redirect left the public internet"))
        except Exception as x:
            tier1_err = tier1_err or f"browser: {type(x).__name__}: {x}"[:200]
    if reason == "blocked" or (reason == "unreachable" and tier == 1) or (reason == "js_shell" and not sections):
        hint = "geo_compare cannot use the browser; retry geo_scrape" if not browser_ok else "the page blocks automated readers; try another source or country"
        return envelope(url, country, **base, final_url=final, fetch_tier=str(tier), blocked=True, error=err(reason, tier1_err or f"HTTP {status} ({reason})", hint, True))
    md, outline, truncated = pack(struct, sections, query, budget)
    pid = hashlib.sha1(f"{final}|{country}".encode()).hexdigest()[:10]
    CACHE.put(pid, {s["id"]: (s["title"], "\n".join(s["blocks"])) for s in sections})
    return fit(envelope(url, country, ok=True, **base, final_url=final, fetch_tier=str(tier), detected_currency=currency_of(struct, text), title=title,
                        markdown=md, sections=outline, page_id=pid, truncated=truncated))


async def do_scrape(body, browser):
    url, country = body["url"], (body.get("country_code") or None)
    pid, sid = body.get("page_id"), body.get("section_id")
    if pid and sid:
        page = CACHE.get(pid)
        if page is None or sid not in page:
            return envelope(url, country, error=err("page_expired", "that page_id or section_id is not in the cache (10 min, 50 pages)", "call geo_scrape again without page_id"))
        title, text = page[sid]
        outline = [f"{k}: {v[0]} ({len(v[1])} chars)" for k, v in page.items()]
        return fit(envelope(url, country, ok=True, title=title, markdown=text[:BUDGET], sections=outline[:14], page_id=pid, truncated=len(text) > BUDGET, fetch_tier="cache", egress_used="cache"))
    return await read(url, country, body.get("query"), True, browser)


async def do_compare(body, browser):
    cs = body["countries"]
    each = BUDGET // len(cs) - 170  # the per-country envelope is counted in the share
    results = await asyncio.gather(*(read(body["url"], c, body.get("query"), False, browser, max(each, 300)) for c in cs))
    keep = ("ok", "egress_used", "fetch_tier", "detected_currency", "title", "markdown", "page_id", "error")
    return {"ok": any(r["ok"] for r in results), "url": body["url"], "countries": {c: {k: r[k] for k in keep if r.get(k) not in (None, "")} for c, r in zip(cs, results)},
            "truncated": any(r["truncated"] for r in results)}


# ---------- HTTP ----------

LOOP = asyncio.new_event_loop()
threading.Thread(target=LOOP.run_forever, daemon=True).start()
BROWSER = Browser()  # its semaphore binds to the loop on first use
COUNTRY = re.compile(r"^[A-Za-z]{2}$")


def validate(path, body):
    if not isinstance(body, dict) or not isinstance(body.get("url"), str) or len(body["url"]) > 2048:
        raise ValueError("url is required")
    body["url"] = body["url"].strip()
    q = body.get("query")
    if q is not None and not (isinstance(q, str) and 0 < len(q) <= 300):
        raise ValueError("query must be 1-300 chars")
    if path == "/compare":
        cs = body.get("countries")
        if not (isinstance(cs, list) and 2 <= len(cs) <= 5 and all(isinstance(c, str) and COUNTRY.match(c) for c in cs)):
            raise ValueError("countries must be 2-5 two-letter codes")
        body["countries"] = list(dict.fromkeys(c.upper() for c in cs))
    else:
        cc = body.get("country_code")
        if cc is not None and not (isinstance(cc, str) and COUNTRY.match(cc)):
            raise ValueError("country_code must be two letters")
        body["country_code"] = cc.upper() if cc else None
        for k in ("page_id", "section_id"):
            if body.get(k) is not None and not (isinstance(body[k], str) and re.fullmatch(r"[a-z0-9_]{1,32}", body[k])):
                raise ValueError(f"bad {k}")
    return body


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            return self.reply(200, {"ok": True, "browser": ENABLE_BROWSER, "browser_running": BROWSER.br is not None, "egress": sorted(EGRESS_MAP)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path not in ("/scrape", "/compare"):
            return self.reply(404, {"error": "not found"})
        try:
            body = validate(path, json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 65536))))
        except Exception as e:
            return self.reply(400, {"error": str(e)})
        try:
            out = asyncio.run_coroutine_threadsafe((do_compare if path == "/compare" else do_scrape)(body, BROWSER), LOOP).result(60)
        except Exception as e:
            return self.reply(500, {"error": f"{type(e).__name__}: {e}"[:300]})
        self.reply(200, out)

    def reply(self, code, body):
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def selftest():
    for ip, ok in (("8.8.8.8", True), ("127.0.0.1", False), ("10.1.2.3", False), ("172.20.0.1", False), ("192.168.1.1", False), ("169.254.169.254", False), ("100.64.0.1", False),
                   ("224.0.0.1", False), ("::1", False), ("fe80::1", False), ("fd00::1", False), ("::ffff:127.0.0.1", False), ("2606:4700::1111", True)):
        assert public_ip(ip) == ok, ip
    for bad in ("ftp://example.com", "http://user:pw@example.com", "http://127.0.0.1:4000/", "http://[::1]/", "http://169.254.169.254/latest/meta-data", "http://localhost/"):
        try:
            check_url(bad)
            raise AssertionError(bad)
        except Refused:
            pass
    html = """<html><head><title>Widget</title><script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"19.99","priceCurrency":"EUR","availability":"https://schema.org/InStock"}}</script></head>
    <body><nav>menu menu</nav><h1>Widget</h1><p>The Widget ships in two days and costs 19,99 € including VAT.</p><h2>Details</h2>""" + "".join(f"<p>Filler paragraph number {i} about nothing in particular at all.</p>" for i in range(200)) + """<h2>Shipping</h2><p>Shipping to Germany is free over 50 € and takes 2-3 days.</p></body></html>"""
    title, struct, sections, text = parse(html)
    md, outline, truncated = pack(struct, sections, "shipping")
    assert "price=19.99" in struct and "priceCurrency=EUR" in struct and currency_of(struct, text) == "EUR"
    assert len(md) <= BUDGET and truncated and "Shipping to Germany" in md and "menu menu" not in md and "chars omitted" in md
    assert any(o.startswith("sec_") and "Shipping" in o for o in outline)
    assert looks_blocked(403, "", "") == "blocked" and looks_blocked(200, '<div id="root"></div><script src=a.js></script>', "") == "js_shell"
    c = Cache(ttl=60, cap=2)
    c.put("a", 1), c.put("b", 2), c.put("c", 3)
    assert c.get("a") is None and c.get("c") == 3
    assert validate("/compare", {"url": "https://x.com", "countries": ["us", "DE", "us"]})["countries"] == ["US", "DE"]
    print("selftest ok")


if __name__ == "__main__":
    import sys

    if "--selftest" in sys.argv:
        selftest()
    else:
        ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
