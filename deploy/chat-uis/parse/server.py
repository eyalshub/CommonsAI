"""PDF text for Commons' document attach (src/app/documents/pdf.ts). Never writes to disk.

POST /pdf  (raw bytes, <= BODY_MAX) -> 200 {pages:[{n,text}], encrypted, scanned, truncated}
                                       413 too big, 422 {error} unreadable, 504 over the time budget
GET /health -> {ok: true}
"""
import io
import json
import os
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

from pypdf import PdfReader

BODY_MAX = 10_000_000
PAGES_MAX = int(os.environ.get("PARSE_PAGES_MAX", "300"))
BUDGET_S = 30
SCANNED_BELOW = 20  # mean characters per page


def parse(data: bytes) -> tuple[int, dict]:
    start = time.monotonic()
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            return 200, {"pages": [], "encrypted": True, "scanned": False, "truncated": False}
        total = len(reader.pages)
        pages = []
        for i in range(min(total, PAGES_MAX)):
            if time.monotonic() - start > BUDGET_S:
                return 504, {"error": "time budget"}
            pages.append({"n": i + 1, "text": (reader.pages[i].extract_text() or "").strip()})
    except Exception as e:  # any unreadable file is the client's `corrupt`
        return 422, {"error": type(e).__name__}
    mean = sum(len(p["text"]) for p in pages) / len(pages) if pages else 0
    return 200, {"pages": pages, "encrypted": False, "scanned": mean < SCANNED_BELOW, "truncated": total > PAGES_MAX}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        self._send(200, {"ok": True}) if self.path == "/health" else self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        if self.path != "/pdf":
            return self._send(404, {"error": "not found"})
        try:
            n = int(self.headers.get("content-length", ""))
        except ValueError:
            return self._send(411, {"error": "content-length required"})
        if n < 0 or n > BODY_MAX:
            return self._send(413, {"error": "too big"})
        self._send(*parse(self.rfile.read(n)))

    def log_message(self, *args) -> None:  # no file names or text in logs
        pass


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", 8892), Handler).serve_forever()
