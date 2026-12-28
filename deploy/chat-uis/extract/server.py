# Open WebUI external web loader: POST {"urls": [...]} -> [{"page_content", "metadata"}], main article only (trafilatura).
# Bound to 127.0.0.1 by compose, so no key check; Open WebUI's Bearer header is ignored.
import ipaddress
import json
import socket
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urljoin, urlsplit

import trafilatura
import urllib3
import urllib3.util.connection as urllib3_connection

# Commons' app chat lets a model choose the URL: every hop (the first request and each redirect) must be a public host, so a page
# cannot bounce this container to the Docker network, the host or a cloud metadata address. The name is checked before each hop for a
# plain reason, and again where the socket is opened: urllib3 dials an address this module resolved and checked, so a name that changes
# its answer between the two (DNS rebinding) cannot reach a private address.
MAX_HOPS = 5
MAX_BYTES = 5_000_000
REDIRECTS = (301, 302, 303, 307, 308)
http = urllib3.PoolManager(retries=False, timeout=urllib3.Timeout(connect=8, read=20), headers={"User-Agent": "Mozilla/5.0 (compatible; commons-extract)"})


def public_ip(address):
    """True when `address` (a literal) is a global one; IPv4-mapped IPv6 is judged as IPv4."""
    ip = ipaddress.ip_address(address.split("%")[0])
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return ip.is_global


def public_host(host):
    """True when every address `host` resolves to is a global (public) one."""
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    return bool(infos) and all(public_ip(info[4][0]) for info in infos)


_dial = urllib3_connection.create_connection


def guarded_connection(address, *args, **kwargs):
    """urllib3's socket opener, resolving once: every address must be public, and the socket goes to one of those addresses.
    TLS still verifies the certificate against the URL's host name (urllib3 keeps it as server_hostname)."""
    host, port = address
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos or not all(public_ip(info[4][0]) for info in infos):
        raise ConnectionRefusedError(f"refused: {host} is not a public address")
    return _dial((infos[0][4][0], port), *args, **kwargs)


urllib3_connection.create_connection = guarded_connection


def fetch(url):
    """(status, body bytes, content type) following redirects by hand; (reason, None, "") when a hop is refused or the request fails."""
    for _ in range(MAX_HOPS + 1):
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
            return "refused URL", None, ""
        if not public_host(parts.hostname):
            return "refused: not a public address", None, ""
        try:
            resp = http.request("GET", url, redirect=False, preload_content=False)
        except Exception as e:  # urllib3 and socket errors alike: the model only needs the reason
            return type(e).__name__, None, ""
        try:
            location = resp.headers.get("Location")
            if resp.status in REDIRECTS and location:
                url = urljoin(url, location)
                continue
            kind = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if resp.status == 200 and kind == "application/pdf":
                return "a PDF is not readable here", None, kind
            return resp.status, resp.read(MAX_BYTES) if resp.status == 200 else None, kind
        finally:
            resp.release_conn()
    return "too many redirects", None, ""


def load(url):
    status, html, kind = fetch(url)
    if not html:
        # A short note instead of "": the model moves on to another source rather than refetching.
        why = f"HTTP {status}" if isinstance(status, int) else status
        return {"page_content": f"[Page not available: {why}. Use another source.]", "metadata": {"source": url}}
    if kind in ("application/json", "text/plain", "text/markdown", "text/csv") or kind.endswith("+json"):
        return {"page_content": html.decode("utf-8", "replace"), "metadata": {"source": url, "title": url}}
    text = trafilatura.extract(html, output_format="markdown", include_comments=False) or trafilatura.extract(
        html, output_format="markdown", favor_recall=True
    )
    meta = trafilatura.extract_metadata(html)
    return {"page_content": text or "", "metadata": {"source": url, "title": (meta.title if meta else None) or url, "date": meta.date if meta else None}}


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            urls = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))["urls"]
            if not isinstance(urls, list) or not all(isinstance(u, str) for u in urls):
                raise ValueError("urls must be a list of strings")
        except Exception as e:
            return self.reply(400, {"error": str(e)})
        with ThreadPoolExecutor(8) as pool:
            self.reply(200, list(pool.map(load, urls)))

    def do_GET(self):
        self.reply(200, {"ok": True})

    def reply(self, code, body):
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
