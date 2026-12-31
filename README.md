<h1 align="center">CommonsAI</h1>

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
  <a href="#how-it-compares">How it compares</a> ·
  <a href="#updating">Updating</a> ·
  <a href="BENCHMARKS.md">Benchmarks</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center"><img alt="A fresh Commons install with a real model: the first chat with its model, route and cost, the memory it saved quoting the user, and a new chat that answers from it" src="assets/demo.gif" width="90%"></p>
<p align="center"><sub>A fresh install against real models, nothing staged (<code>node scripts/demo-live.ts</code>). The whole two-minute walk, with Claude Code, web search, a space of agents, cost and routing: <a href="assets/demo-live.mp4">demo-live.mp4</a>.</sub></p>

Commons sits between your coding agents or chat UIs and the model providers you pay. Every request passes through one place, so Commons can record it, price it, add what it remembers, pick the model and fall back when a provider fails.

- **Memory that keeps the cache.** What it remembers goes into the newest message, so it does not break the provider's prompt cache. **With memory in the newest message 85.6% of input stayed cached, the same as with no memory; memory in the system prompt got 0%** (one model, one provider, a scripted chat: [how it was measured](BENCHMARKS.md#10-where-memory-goes-2026-12-26)).
- **Every call recorded and priced.** SQLite plus JSONL, secrets masked, unknown cost shown as unknown, a daily cap and per-client budgets.
- **A cheaper model when it is enough.** `commons-auto` picks a model per chat, falls back on 429 and 5xx, and grades its own choices.
- **Local and honest.** Listens on loopback only, your keys, your data on your disk, two runtime dependencies, and a plain list of [what is not proven yet](#memory).

## Quick start

You need [Node.js](https://nodejs.org) ≥ 22.18 and one provider key (OpenRouter, Anthropic or OpenAI) or [Ollama](https://ollama.com). In an empty folder:

```bash
npx commonsai serve    # http://localhost:4000, loopback only; prints a one-time dashboard link
```

Your `commons.yaml` and `.env` are written to that folder; run it from there again next time. Installed globally (`npm i -g commonsai`) the command is `commons`.

**From source** (git; there is no build step):

```bash
git clone https://github.com/eyalshub/CommonsAI.git commons
cd commons
npm install
npm start          # http://localhost:4000, loopback only; prints a one-time dashboard link
```

Open the link. The dashboard asks for a provider key, tests it and saves it to `.env`. Then chat on the **Ask** page, or [point your own tools at Commons](#clients).

| You see | Do this |
|---|---|
| `serve` fails right away | `node --version` must be 22.18 or newer |
| `port 4000 is in use` | `npm start -- --port 4100`, then `npm run dashboard -- --port 4100` |
| The dashboard link is refused | Links are one-time: `npm run dashboard` prints a new one |

**With Docker instead** (no Node needed):

```bash
docker compose up -d
docker compose exec commons node /app/src/cli.ts dashboard      # prints the dashboard link
```

Your config, keys and data live in the `commons-data` volume. The port is published to `127.0.0.1` only; never publish it wider, Commons holds your keys. For Ollama on the host, use `http://host.docker.internal:11434/v1`.

## How it works

<p align="center"><img alt="Map of Commons: a Gateway in the middle, surrounded by Routing, Safety, Memory, Store, Tools, App and Measure, each with its parts; you, the model providers and the web sit outside" src="assets/system-map.png" width="100%"></p>
<p align="center"><sub>Some parts stay off until you enable them, such as guardrails, the tool server, MCP and page scraping.</sub></p>

Your clients (Claude Code, chat UIs, curl) call the Gateway on `127.0.0.1:4000`, and every request takes the same path: **spend guard → route → memory → forward → record**. A reflection worker turns finished conversations into memories, which later requests pick up.

Every step is bounded and fails open: Commons never makes a request slower without limit or pricier than a plain passthrough.

### Why the memory goes into the newest message

Rewriting the system prompt to add memory changes the start of every request and throws away the provider's prompt cache. Commons adds memory to the **newest user message**, so the cached prefix stays byte-identical (`test/replay.test.ts`).

## What you get

| | |
|---|---|
| **Record** | Every request and response in SQLite plus one JSONL file per conversation: tokens, cost, latency, tool calls, typed errors. Secrets are masked before anything is stored; `trajectory.store_bodies: none` keeps the numbers and none of the text. |
| **Cost** | Per-request pricing from your catalog or the provider's report, cache hits counted, a daily warning and a hard cap, per-client budgets. Unknown cost is shown as unknown, never $0. |
| **Memory** | Project-scoped memories, added by hand or drawn from finished conversations, injected into the newest message (never `system`, so the prompt cache survives). Hybrid vector and keyword search. |
| **Routing** | `commons-auto` picks a model from the first message (a small classifier, or the optional Jev router), allows one upgrade, and falls back to the next model when a provider answers 429 or 5xx. Outcomes are graded, so the choice is measured. |
| **Any model** | Claude Code on any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama): Commons translates Anthropic-format requests to OpenAI format, streaming and tools included. |
| **Commons App** | A chat in the dashboard with branches, web search and citations (on your own SearXNG), tools, tasks and, for each reply, what Commons did (route, memory, cost). |
| **Spaces** | A team of agents for one job: describe it, an architect model proposes the agents and their tools, you approve each tool before it runs. |
| **Dashboard** | `/_commons/`: spend, conversations, memory, routing, errors and evaluations. It reads the database on its own thread and never slows a request. |
| **Tools** | A token-protected tool server at `/tools` (web read and search, YouTube subtitles, cookbook), also over MCP at `/tools/mcp`. Each family is off until enabled. |
| **Evaluation** | `compare` runs one prompt on several models; `eval`, `baseline`, `judge` and `eval-retrieval` measure routing, cost and memory search. |

## Screenshots

| Chat: model, route, cost and memories under each reply | Overview: spend by day, against your daily cap |
|---|---|
| <img alt="A chat reply in the Commons App with its model, cost and memory count (demo data)" src="assets/screenshots/chat.png"> | <img alt="The Overview page: total spend, cost per question and a chart by day (demo data)" src="assets/screenshots/overview.png"> |

| Memory: each memory with its kind, project, state and source | Cost: known cost by day, model, provider or project, unknown cost counted apart |
|---|---|
| <img alt="The Memory page: each memory with its kind, project, state and source (demo data)" src="assets/screenshots/memory.png"> | <img alt="The Cost page: known cost by day with a table per day (demo data)" src="assets/screenshots/cost.png"> |

<p align="center"><img alt="One recorded conversation: its client, project, model, each turn with its request, status and cost (demo data)" src="assets/screenshots/conversation.png" width="80%"></p>

## Memory

- **Facts change, history stays.** "I moved from Haifa to Tel Aviv": a judge model sees the conflict and marks the old note *superseded*, kept in the history and out of the prompt. `npx commons memory restore <id>` undoes it.
- **You control it.** Memories are masked, scoped to a project and stored in SQLite under `~/.commons`; view and edit them on the Memory page or with `npx commons memory`.
- **Web pages cannot write to it.** Web tool results are withheld from reflection. Commons is single-user ([SECURITY.md](SECURITY.md)).
- **Not proven yet:** memory quality on real conversations (conflict handling, recall) has no number.

## How it compares

Each cell comes from the vendor's own docs or repository, as read on 2026-12-31; **—** means their pages do not say. These tools often run together: a gateway in front, a memory library inside the app.

| | Self-hosted | Every call recorded and priced, self-hosted | Fallback to another provider | Memory across conversations | Says how added memory meets the prompt cache | License |
|---|---|---|---|---|---|---|
| **Commons** | yes | yes | yes | yes | yes, [measured](BENCHMARKS.md#10-where-memory-goes-2026-12-26) | MIT |
| **LiteLLM** | [yes](https://github.com/BerriAI/litellm) | [partial](https://docs.litellm.ai/docs/proxy/cost_tracking): needs a database; some reports are Enterprise | [yes](https://docs.litellm.ai/docs/proxy/reliability) | — | — | [MIT, except `enterprise/`](https://github.com/BerriAI/litellm/blob/main/LICENSE) |
| **Portkey gateway** | [yes](https://github.com/Portkey-AI/gateway) | [partial](https://github.com/Portkey-AI/gateway): local logs; cost in the open-source build not stated | [yes](https://github.com/Portkey-AI/gateway) | — | — | [MIT](https://github.com/Portkey-AI/gateway/blob/main/LICENSE) |
| **Helicone** | [yes](https://docs.helicone.ai/getting-started/self-deploy-docker) | [partial](https://docs.helicone.ai/getting-started/self-deploy-docker): request logs; cost when self-hosted not stated | [partial](https://docs.helicone.ai/gateway/provider-routing.md): the hosted gateway | — | — | [Apache 2.0](https://github.com/Helicone/helicone/blob/main/LICENSE) |
| **mem0** | [yes](https://docs.mem0.ai/open-source/overview) | — | — | [yes](https://docs.mem0.ai/) | — | [Apache 2.0](https://github.com/mem0ai/mem0/blob/main/LICENSE) |

**Pick something else when:** you serve a team with many keys and budgets (LiteLLM), you want observability with a large hosted product behind it (Helicone, Portkey), or you need a memory library inside your own app rather than a gateway (mem0). Commons is single-user and runs on one machine.

## Clients

| Client | Setup |
|---|---|
| **Commons App** | Built into the dashboard; nothing to install |
| **Claude Code** | `ANTHROPIC_BASE_URL=http://localhost:4000`; add `ANTHROPIC_MODEL=commons-auto` to let Commons route, and `ANTHROPIC_CUSTOM_HEADERS="x-commons-project: <name>"` to file the session under a project (needs an API key login, not a claude.ai subscription) |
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

## Measured

The maintainer's own traffic and test runs: observations, not controlled experiments. Method, limits and the runs that failed are in [BENCHMARKS.md](BENCHMARKS.md).

| What | Result | Scope |
|---|---|---|
| [Memory in the newest message](BENCHMARKS.md#10-where-memory-goes-2026-12-26) | 85.6% cached, the same as with no memory; memory in `system` got 0%. $0.0017 against $0.0049 | one model, one provider, an invented chat (2026-12-26) |
| [Routing against a strong model](BENCHMARKS.md#12-routing-against-one-strong-model-2026-12-28-and-12-29) | 47% cheaper, 47 of 50 tasks passed against 49 | held-out Python tasks, optional Jev router setting; **a second source failed** (2026-12-29) |
| [Most expensive conversations](BENCHMARKS.md#1-cost-and-cache-on-real-use) (p95) | 45% cheaper | two 30-day windows with a different mix of work (to 2026-12-16) |
| [Input served from the provider's cache](BENCHMARKS.md#11-what-the-cache-was-worth-2026-12-29) | 82%, a $24.54 discount on $47.33 at list prices | all recorded traffic, 2026-10-21 to 12-29; the providers' discount, not a saving Commons made |

## Security

- **Local only.** The gateway, tool server and dashboard listen on loopback; the dashboard opens with a one-time token.
- **Secrets stay home.** Keys, tokens and passwords in a request, files your agent read included, reach the provider as markers and come back in the answer. They are also masked before anything is stored.
- **Spending is capped.** A daily hard cap, per-client budgets and rate limits.
- **Limits:** detection is by pattern, personal data is counted but not masked, and data is not encrypted at rest.

The full model and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Updating

`npx commonsai@latest serve`, or `npm i -g commonsai@latest`. From source:

```bash
git pull
npm install
```

Restart `serve`. The database migrates itself and your config, keys and data are untouched; check [CHANGELOG.md](CHANGELOG.md) for breaking changes.

## Development

```bash
npm test            # recorded traffic replayed against a mock provider; no network, no paid calls
npm run typecheck
npm run check       # fails if any file mentions private material
```

CI runs all three on Linux and Windows. Runtime dependencies: `zod` and `yaml`. `npx commons` prints every command. See [CONTRIBUTING.md](CONTRIBUTING.md), or [open an issue](https://github.com/eyalshub/CommonsAI/issues/new/choose).

## Limits

- No image in a registry yet: `docker compose up -d` builds one locally.
- No claude.ai subscription login: Commons replaces the client's credential with a configured API key.
- No OpenAI Responses API (`/v1/responses`).
- Translation runs one way: an Anthropic-format client can use an OpenAI-format model, not the reverse.

## License

[MIT](LICENSE)
