<h1 align="center">Commons</h1>

<p align="center">
  <b>Cache-aware memory for LLM apps, in a local gateway on your own keys.</b><br>
  It remembers across conversations without breaking your provider's prompt cache, records every call, routes between models and shows what it all costs.
</p>

<p align="center">
  <a href="https://github.com/eyalshub/CommonsAI/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/eyalshub/CommonsAI/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/eyalshub/CommonsAI/releases"><img alt="Release" src="https://img.shields.io/github/v/release/eyalshub/CommonsAI"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-3c873a">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-lightgrey">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#updating">Updating</a> ·
  <a href="BENCHMARKS.md">Benchmarks</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

- **Memory that keeps the cache.** What it remembers goes into the newest message, so it does not break the provider's prompt cache. **82% of input tokens came from that cache**; at list prices that was worth $24.54 of $47.33 on the maintainer's recorded traffic, 2026-10-21 to 12-29 ([all measurements, dated](BENCHMARKS.md#11-what-the-cache-was-worth-2026-12-29)).
- **Every call recorded and priced.** SQLite plus JSONL, secrets masked, unknown cost shown as unknown, a daily cap and per-client budgets.
- **A cheaper model when it is enough.** `commons-auto` picks a model per chat, falls back on 429 and 5xx, and grades its own choices.
- **Local and honest.** Loopback only, your keys, two runtime dependencies, and a plain list of [what is not proven yet](#memory-in-detail).

Commons runs on your machine, between your chat UIs and agents and the model providers you pay. Every request passes through one place, so Commons can record it, price it, add what it remembers, pick the model and fall back when a provider fails. Your keys and data stay on your machine; only the calls to your providers leave it.

## Why Commons

A common way to add memory is to rewrite the system prompt, which changes the start of every request and throws away the provider's prompt cache. Commons adds what it remembers to the **newest user message** instead, so the cached prefix stays byte-identical: a replayed conversation keeps the same cache-read share (`test/replay.test.ts`). When a fact changes, the old memory is **superseded, never overwritten**, and a judge model decides whether two notes are the same, distinct or in conflict. Details are [below](#memory-in-detail).

<p align="center"><img alt="The Commons dashboard (seeded demo data): spend and clients side by side" src="assets/screenshots/overview.png" width="80%"></p>
<p align="center"><img alt="The Commons App: a chat reply written as a document, with a numbered source, a table and the route and cost below it (seeded demo data)" src="assets/screenshots/chat-document.jpg" width="80%"></p>
<p align="center"><sub>The dashboard and the built-in chat. Under each reply: the model, its route, the cost, the memories used and a link to the recorded request.</sub></p>

## Quick start

About five minutes. You need [Node.js](https://nodejs.org) ≥ 22.18 (check with `node --version`; it runs TypeScript directly, so there is no build step), git, and either one provider key (OpenRouter, Anthropic or OpenAI) or [Ollama](https://ollama.com) to use none.

**1. Install and start**

```bash
git clone https://github.com/eyalshub/CommonsAI.git commons
cd commons
npm install
npm start
```

`npm start` is `npx commons serve`. It writes a default `commons.yaml`, starts on `http://localhost:4000` (loopback only; `--port 4100` to change it) and prints a **dashboard link**.

**2. Open the dashboard**

Open the link `npm start` printed. Lost it, or it says the token was already used? The link works once, so ask for a fresh one any time:

```bash
npm run dashboard        # prints a fresh one-time link to the dashboard (same as: npx commons dashboard)
```

**3. Connect a provider**

The dashboard asks for a provider and a key on the first visit, tests it with one call and saves it to a `.env` file in this folder (owner-only, never logged); no restart is needed. **Skip** keeps only a local Ollama.

**4. Use it**

- **In the browser:** the **Ask** page is a chat. Under each reply you see the model that answered, its route, the cost and the memories used.
- **From Claude Code:** `ANTHROPIC_BASE_URL=http://localhost:4000`. **From anything OpenAI-compatible:** `OPENAI_BASE_URL=http://localhost:4000/v1`.
- **See what it did:** the Overview and Cost pages, or `npx commons cost --last` for the last conversation, request by request.

**If something goes wrong**

| You see | Do this |
|---|---|
| `serve` fails right away | `node --version` must be 22.18 or newer |
| `port 4000 is in use` | `npm start -- --port 4100`, then `npm run dashboard -- --port 4100` |
| The dashboard link is refused | Links are one-time: `npm run dashboard` prints a new one |
| The key is rejected in the dialog | Check it and its credit with the provider; the dialog tests it with a real call |
| No browser on this machine | The link is plain `http://127.0.0.1:<port>/_commons/?t=…`; it only opens on the machine running Commons |

**With Docker instead** (no Node needed):

```bash
git clone https://github.com/eyalshub/CommonsAI.git commons
cd commons
docker compose up -d
docker compose exec commons node /app/src/cli.ts dashboard      # prints the dashboard link; the first visit asks for a provider key
```

Everything that is yours (`commons.yaml`, `.env`, the database, backups) lives in one volume, `commons-data`. The port is published to `127.0.0.1` only: Commons holds your provider keys, so never publish it as `-p 4000:4000`. To use another port, `COMMONS_PORT=4100 docker compose up -d`. To reach Ollama on the host, set its URL to `http://host.docker.internal:11434/v1` in `commons.yaml`.

**Where your keys go.** Pick one; a shell variable wins over `.env`:

| Way | How |
|---|---|
| Setup dialog (default) | Paste the key in the dashboard on first run; Commons writes `.env` for you |
| `.env` file | `cp .env.example .env`, then fill in `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY` |
| Shell variable | `export OPENROUTER_API_KEY=...` before `npx commons serve` |

`commons.yaml` only names a key as `$NAME`; the value is never in it, and both `.env` and `commons.yaml` are git-ignored. If a key the config references is missing, `serve` stops and names the variable.

**Check it works:**

```bash
curl http://localhost:4000/v1/models      # the models Commons serves
npx commons cost --last                   # what the last conversation cost, request by request
npx commons dashboard                     # a fresh one-time link to the dashboard (the chat app is there too)
```

**Point a client at it:** Claude Code with `ANTHROPIC_BASE_URL=http://localhost:4000`; anything OpenAI-compatible with `OPENAI_BASE_URL=http://localhost:4000/v1`; or just use the chat built into the dashboard.

## What you get

| | |
|---|---|
| **Record** | Every request and response in SQLite plus one JSONL file per conversation: tokens, cost, latency, tool calls, typed errors. Secrets are masked before anything is stored; `trajectory.store_bodies: none` keeps the numbers and none of the text. |
| **Cost** | Per-request pricing from your catalog or the provider's report, cache hits counted, a daily warning and a hard cap, per-client budgets. Unknown cost is shown as unknown, never $0. |
| **Memory** | Project-scoped memories, added by hand or drawn from finished conversations, injected into the newest message (never `system`, so the prompt cache survives). Hybrid vector and keyword search. |
| **Routing** | `commons-auto` picks a model from the first message (a small classifier, or the optional Jev router), allows one upgrade, and falls back to the next model when a provider answers 429 or 5xx. Outcomes are graded, so the choice is measured. |
| **Any model** | Claude Code on any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama) through Anthropic ↔ OpenAI translation, streaming and tools included. |
| **Commons App** | A chat in the dashboard with branches, web search and citations, tools, tasks and, for each reply, what Commons did (route, memory, cost). |
| **Dashboard** | `/_commons/`: spend, conversations, memory, routing, errors and evaluations. It reads the database on its own thread and never slows a request. |
| **Tools** | A token-protected tool server at `/tools` (web read and search, YouTube subtitles, cookbook), also over MCP at `/tools/mcp`. Each family is off until enabled. |
| **Evaluation** | `compare` runs one prompt on several models; `eval`, `baseline`, `judge` and `eval-retrieval` measure routing, cost and memory search. |

```mermaid
flowchart LR
  C["Clients<br/>Claude Code · chat UIs · curl"] --> G
  subgraph G["Commons · 127.0.0.1:4000"]
    direction TB
    P["spend guard → route → memory → forward → record"]
    D[("SQLite + JSONL<br/>secrets masked")]
    W["Reflection worker<br/>conversations → memories"]
    P --> D --> W
    W -- memories --> P
  end
  G --> M["Your providers<br/>Anthropic · OpenRouter · OpenAI · Ollama"]
```

Every step is bounded and fails open: Commons never makes a request slower without limit or pricier than a plain passthrough.

## Memory in detail

- **Example.** You say "I moved from Haifa to Tel Aviv". The reflection worker saves the new fact, the judge sees the old "lives in Haifa" note as a conflict, and the old row becomes *superseded*: kept in the history, out of the prompt. `npx commons memory restore <id>` undoes a wrong supersede.
- **Where it goes.** Into the newest user message that has person text (even when tool results follow it), never into `system`, as a short note that says the user's message wins on conflict. A conversation's memory has a byte budget.
- **When the judge fails.** It has a deadline (5 s by default). If it is silent or its answer cannot be read, Commons falls back to distance rules and never decides `conflict` by guess; a failed reflection counts as a failure, never as "nothing to remember".
- **What is stored, and how to see it.** Memories are masked before they are written, scoped to a project (plus global preferences), and live in the SQLite file in `data_dir` (`~/.commons`). Inspect and edit them in the dashboard's Memory page or with `npx commons memory list | show | search | add | delete | restore`.
- **Untrusted input.** Results of web tools are withheld from reflection, so a fetched page cannot write itself into memory. Commons is single-user and loopback-only: it is not built to keep several people's memories apart ([SECURITY.md](SECURITY.md)).
- **What is not proven yet.** The cache guarantee is a test (`test/replay.test.ts`) and a [small measurement at one provider](BENCHMARKS.md#10-where-memory-goes-2026-12-26) on an invented chat (cached share 85.6% with memory and without it; simulate it for free with `npm run bench:cache`), not yet a broad benchmark, and memory quality on real conversations (conflict handling, retrieval recall) has no number yet. What was measured, including a review in which 15 of 20 stored memories were wrong, is in [BENCHMARKS.md](BENCHMARKS.md); the plan is in the [roadmap](ROADMAP.md).

## Clients

| Client | Setup |
|---|---|
| **Commons App** | Built into the dashboard; nothing to install |
| **Claude Code** | `ANTHROPIC_BASE_URL=http://localhost:4000` (needs an API key login, not a claude.ai subscription) |
| **Open WebUI** (optional) | A ready Docker setup with SearXNG search, page extraction and voice: [`deploy/chat-uis/`](deploy/chat-uis/README.md) |
| **Anything else** | `http://localhost:4000` (Anthropic format) or `http://localhost:4000/v1` (OpenAI format) |

## Configuration

One file, `commons.yaml`, written on first run. [`commons.example.yaml`](commons.example.yaml) documents every option. Each model has a provider, a price in USD per million tokens and a tier (`fast`, `balanced`, `code`, `deep`):

```yaml
providers:
  openrouter: { kind: openai, url: https://openrouter.ai/api/v1, key: $OPENROUTER_API_KEY, discover: true }
models:
  - { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
aliases:
  commons-auto: { pick: balanced }
spend:
  warn_usd: 1
  hard_usd: 3
```

## Updating

```bash
git pull
npm install        # only changes anything when package-lock.json changed
```

Then restart `serve`. The database migrates itself when `serve` opens it; your `commons.yaml`, `.env` and data folder are never touched by a pull, and options an older config lacks take their defaults. Read [CHANGELOG.md](CHANGELOG.md) first when a release lists a breaking change, and set `backup.dir` in `commons.yaml` for a daily copy of the database.

## Measured on real use

`commons baseline` snapshots the engine's metrics over a date range; `baseline diff` compares two. These are the maintainer's own traffic, as three windows of 30 days or less: **observations, not a controlled experiment** (the mix of work differs between windows).

| Window | Conversations | Turns | Cost per turn, p50 | p95 | Cost per conversation, p50 | p95 | Cache-read share |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2026-10-21 → 11-15 (before cost-aware routing) | 38 | 67 | $0.0038 | $0.031 | $0.0013 | $0.134 | 71.2% |
| 2026-11-11 → 12-10 (routing and memory on) | 137 | 262 | $0.0064 | $0.264 | $0.0124 | $1.016 | 86.1% |
| 2026-11-17 → 12-16 (v0.1.0) | 128 | 294 | $0.0044 | $0.205 | $0.0101 | $0.554 | 86.2% |

Between the last two windows the median turn got 31% cheaper and the 95th-percentile conversation 45% cheaper. The first window is a smaller, different kind of use. Rows with unknown cost are left out of the percentiles, never counted as $0. Measure your own: `npx commons baseline --range 30d --label mine`.

Other measurements, each with its date and what it does not show ([full write-up](BENCHMARKS.md)):

| Date | Measured | Result |
|---|---|---|
| 2026-10-26 | Memory retrieval on a synthetic 12-case set | Recall 0.727 → 0.909, MRR 0.65 → 0.783 after hybrid search and dedup |
| 2026-11-26 | Hand review of all 20 stored memories | 15 wrong (75%); the store was reset, and an admission check was designed from the causes |
| 2026-12-20 | Request-path embedding, 163 retrievals | 58% scored by cosine; a connection idle for 10+ minutes timed out 76% of the time; fixed by keeping it warm (effect not yet measured) |
| 2026-12-17 | MT-Bench through the router | No number published: the judge failed its calibration (5 of 6) |
| 2026-12-21 | Replaying 20 agent steps on a cheaper model | Same tool in 3 of 20; gate not met, so no downgrade |

## Security and privacy

Commons sits on the path of every prompt and every key, so its security model is small and written down in [SECURITY.md](SECURITY.md).

| Layer | What Commons does |
|---|---|
| **Network** | The gateway, tool server and dashboard listen on loopback only; the dashboard opens with a one-time token and pins the Host header (DNS-rebinding guard). |
| **Credentials** | A key a client sends is dropped and replaced with the configured provider key; it is never forwarded, stored or logged. Client tokens are kept as hashes. |
| **On the way out** | Secrets (API keys, tokens, passwords, private keys, cookies) in a request, **files your agent read included**, are replaced by a marker such as `SECRET_4F0A91C2D7E8` **before a provider receives them**. Commons puts the value back in the answer, so a file the agent writes holds the real one. If the model changed a marker inside a tool call, the call is stopped. Detection is by pattern: a secret with no known shape or name can pass. `outbound.mask_secrets`, on by default. |
| **Personal data** | A detect-only sensor counts Israeli ID numbers (with the check digit and a keyword), Israeli phones, emails, card numbers (Luhn) and IBANs in new outbound text. It stores kinds and counts, never a value or a position; the Overview page shows three tiles. `outbound.pii_detect`. |
| **At rest** | Bodies are masked (your keys first, then pattern rules) before they reach SQLite or the JSONL files. `scripts/data-acl.ps1` reports who can read the data folder, the backups and the key files on Windows, tightens them with `-Apply` and reports BitLocker status. |
| **Untrusted input** | Results of web tools are withheld from reflection, so a fetched page cannot write itself into memory. |
| **Spending** | A daily hard cap refuses new requests before any routing call is paid for, with per-client budgets and rate limits. Dashboard actions that call a model show an estimate first, under their own cap. |

**What it does not do yet:** it does not mask personal data (only counts it), does not mask secrets inside tool results (it counts them), does not encrypt the database or backups itself, and the Jev router path and `compare` replays are not covered by outbound masking. The counts decide which of these are worth building.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Command line

`npx commons` prints the full usage. The main commands: `serve`, `dashboard`, `init`, `cost`, `memory`, `reflect`, `compare`, `eval`, `baseline`, `benchmark`, `judge`, `eval-retrieval`, `check`.

## Development

```bash
npm test            # fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if any file mentions private material
```

All three run in CI on Linux and Windows. No test calls the network or a paid API. Runtime dependencies: `zod` and `yaml`. See [CONTRIBUTING.md](CONTRIBUTING.md); for questions, ideas or a provider you need, [open an issue](https://github.com/eyalshub/CommonsAI/issues/new/choose).

## Limits

- The Docker image is built from this repository (`docker compose up -d`); no image is published to a registry yet.
- No claude.ai subscription login: Commons replaces the client's credential with a configured API key.
- No OpenAI Responses API (`/v1/responses`).
- Translation runs one way: an Anthropic-format client can use an OpenAI-format model, not the reverse.

## License

[MIT](LICENSE)
