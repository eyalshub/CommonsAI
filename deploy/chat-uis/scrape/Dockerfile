FROM python:3.12-slim
# Memory budget (compose: mem_limit 900m): idle is the Python process plus curl_cffi only. Chromium is installed but started on demand and stopped after SCRAPE_BROWSER_IDLE_SEC.
COPY requirements.txt /requirements.txt
# libatomic1: the Playwright driver (node) needs it before `playwright install` can even run.
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 \
 && pip install --no-cache-dir -r /requirements.txt \
 && playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/*
COPY server.py /server.py
CMD ["python", "-u", "/server.py"]
