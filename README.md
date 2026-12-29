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
  <a href="#how-it-works">How it works</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#updating">Updating</a> ·
  <a href="BENCHMARKS.md">Benchmarks</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center"><img alt="Commons on demo data: two chats, the second answering from memory, with model, route, cost and memories under each reply; then the Cost page and the recorded conversation" src="assets/demo.gif" width="90%"></p>
<p align="center"><sub>Recorded from the real app on invented data, against a mock provider (<code>node scripts/demo.ts</code>).</sub></p>

Commons sits between your coding agents or chat UIs and the model providers you pay. Every request passes through one place, so Commons can record it, price it, add what it remembers, pick the model and fall back when a provider fails.

- **Memory that keeps the cache.** What it remembers goes into the newest message, so it does not break the provider's prompt cache. **82% of input tokens came from that cache**; at list prices that was worth $24.54 of $47.33 on the maintainer's recorded traffic, 2026-10-21 to 12-29 ([all measurements, dated](BENCHMARKS.md#11-what-the-cache-was-worth-2026-12-29)).
- **Every call recorded and priced.** SQLite plus JSONL, secrets masked, unknown cost shown as unknown, a daily cap and per-client budgets.
- **A cheaper model when it is enough.** `commons-auto` picks a model per chat, falls back on 429 and 5xx, and grades its own choices.
- **Local and honest.** Listens on loopback only, your keys, your data on your disk, two runtime dependencies, and a plain list of [what is not proven yet](#memory-in-detail).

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
- **From your own tools:** point them at Commons ([clients](#clients)).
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
```

## How it works

<p align="center"><img alt="Map of Commons: a Gateway in the middle, surrounded by Routing, Safety, Memory, Store, Tools, App and Measure, each with its parts; you, the model providers and the web sit outside" src="assets/system-map.png" width="100%"></p>
<p align="center"><sub>Some parts stay off until you enable them, such as guardrails, the tool server, MCP and page scraping.</sub></p>

Your clients (Claude Code, chat UIs, curl) call the Gateway on `127.0.0.1:4000`, and every request takes the same path: **spend guard → route → memory → forward → record**. A reflection worker turns finished conversations into memories, which later requests pick up.

Every step is bounded and fails open: Commons never makes a request slower without limit or pricier than a plain passthrough.

### Why the memory goes into the newest message

A common way to add memory is to rewrite the system prompt, which changes the start of every request and throws away the provider's prompt cache. Commons adds what it remembers to the **newest user message** instead, so the cached prefix stays byte-identical: a replayed conversation keeps the same cache-read share (`test/replay.test.ts`). When a fact changes, the old memory is **superseded, never overwritten**, and a judge model decides whether two notes are the same, distinct or in conflict. Details are [below](#memory-in-detail).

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

## Screenshots

| Chat: model, route, cost and memories under each reply | Overview: spend by day, against your daily cap |
|---|---|
| <img alt="A chat reply in the Commons App with its model, cost and memory count (demo data)" src="assets/screenshots/chat.png"> | <img alt="The Overview page: total spend, cost per question and a chart by day (demo data)" src="assets/screenshots/overview.png"> |

<p align="center"><img alt="The Memory page: each memory with its kind, project, state and source (demo data)" src="assets/screenshots/memory.png" width="80%"></p>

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

The maintainer's own traffic: **observations, not a controlled experiment**. Each number with its date and what it does not show is in [BENCHMARKS.md](BENCHMARKS.md).

| Measured | Result |
|---|---|
| Cost per turn, median, between two 30-day windows (to 2026-12-16) | 31% lower; the mix of work differs between windows |
| Memory retrieval, synthetic 12-case set (2026-10-26) | Recall 0.727 → 0.909 after hybrid search and dedup |
| Hand review of all 20 stored memories (2026-11-26) | 15 were wrong; the store was reset and an admission check built from the causes |
| Agent steps replayed on a cheaper model (2026-12-21) | Same tool in 3 of 20, so no automatic downgrade |

Measure your own: `npx commons baseline --range 30d --label mine`.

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

**What it does not do yet:** it counts personal data but does not mask it; secret detection is by pattern, and images, tool definitions and signed thinking blocks are not scanned; the database and backups are not encrypted by Commons.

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
