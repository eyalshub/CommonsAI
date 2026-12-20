<h1 align="center">Commons</h1>

<p align="center">
  <b>A local LLM gateway on your own keys.</b><br>
  It records every call, remembers across conversations, routes between models and shows what it all costs.
</p>

<p align="center">
  <a href="https://github.com/eyalshub/commons-/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/eyalshub/commons-/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-3c873a">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-no%20build%20step-3178c6">
  <img alt="Dependencies" src="https://img.shields.io/badge/runtime%20deps-2-blue">
  <a href="https://github.com/eyalshub/commons-/releases"><img alt="Release" src="https://img.shields.io/github/v/release/eyalshub/commons-"></a>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-lightgrey">
</p>

Commons runs on your machine, between your chat UIs and agents and the model providers you pay. Every request passes through one place, so Commons can record it, price it, add what it remembers, choose the model and fall back when a provider fails. Your keys and your data stay on your machine; nothing leaves it except the calls to the providers you configured.

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#where-your-keys-go">Your keys</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#model-selection">Model selection</a> ·
  <a href="#dashboard">Dashboard</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="ROADMAP.md">Roadmap</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

Built for one person or a small setup that already pays for model APIs and wants to see, control and reuse what goes through them: run it, point Claude Code, a chat UI or any OpenAI-compatible client at `localhost:4000`, and open the dashboard.

## What it does

| | |
|---|---|
| **Record** | Every request and response in SQLite, plus one JSONL file per conversation: turns, tool calls joined to their results, tokens, cost, latency and typed errors. Secrets are masked before anything is stored. |
| **Cost** | Per-request pricing from your catalog or the provider's reported cost, cache hits counted, a daily spend warning and a hard cap. Commons's own calls (classifier, judge, embeddings) are priced apart, as overhead. |
| **Memory** | Project-scoped memories, added by hand or drawn from finished conversations by the reflection worker. Injected into the newest user message, never into `system`, so the provider's prompt cache survives. Hybrid vector and keyword search; a judge reconciles conflicts, and a memory is superseded, never overwritten. |
| **Routing** | `commons-auto` picks a model in one of two ways. By default, a small DeepSeek classifier sizes the first message, locks the conversation to a tier (`fast`, `balanced`, `code`, `deep`), allows one upgrade later and reports the saving. Alternatively, an optional Jev router decides first messages and checks every turn, with the classifier as its fallback. If a model answers 429 or 5xx, or cannot be reached, the next model of its tier answers automatically. See [Model selection](#model-selection). |
| **Any model** | Claude Code on any OpenAI-compatible model (OpenRouter, DeepSeek, Ollama) through Anthropic ↔ OpenAI translation, streaming and tool use included. A provider's whole model list can be discovered and served at `/p/<provider>/v1`. |
| **Commons App** | A chat built into the dashboard, no other UI to install: branches, regenerate and edit, web search with numbered citations, a tools picker, per-chat tasks, `@read` for the coding agent, and for each reply what Commons did (route, memory, cost) with a link to its record. |
| **Dashboard** | `/_commons/`: spend, conversations, memory, routing, errors and evaluations, on its own reader thread. See [Dashboard](#dashboard). |
| **Evaluation** | `compare` runs one prompt or recorded request on several models; `eval` re-runs flagged requests and the benchmark set; `baseline` and `baseline diff` snapshot the engine's metrics and compare two snapshots; `judge` re-grades routing outcomes; `eval-retrieval` scores memory search. |
| **Tool server** | `/tools`, an OpenAPI tool server that always requires a client token. Web tools (`reach_read`, `reach_search`, `reach_subtitle`) and the chef's cookbook tools (`dish_lookup`, `pantry_match`, `cookbook_read`); each family is off until enabled. The same tools are also offered over MCP at `/tools/mcp` (`tools.mcp.enabled`, same client tokens). |
| **Chef agent** | An Open WebUI model preset that answers cooking questions from a local recipe corpus through the cookbook tools, citing every recipe and page it uses. |
| **Health** | Memory sensors count every day whether turns are detected, reflections run and embeddings work; an alert shows as a banner on every dashboard page. |
| **Operations** | `serve` at logon (Windows scheduled task), a daily online backup of the database with the newest N kept, "Allow more today" over the spend cap from the dashboard, and per-project opt-out of reflection (`memory.skip_projects`). |

## Quick start

**Requires** Node ≥ 22.18 (it runs TypeScript directly: no build step) and npm. **Optional:** Docker for the SearXNG, extractor and voice helpers (`deploy/chat-uis/`), Ollama for local models, and the Windows-only scripts (`serve` at logon, the one-click launcher). You need **one provider key** (OpenRouter, Anthropic or OpenAI) to talk to a hosted model, or Ollama to use none.

```bash
git clone https://github.com/eyalshub/commons-.git commons && cd commons
npm install
npx commons serve        # http://localhost:4000, loopback only; --port 4100 or `port:` in commons.yaml to change it
```

That is the whole install. **The first run sets itself up:**

1. `serve` writes a default `commons.yaml` next to you if there is none, and starts even with no key.
2. It prints a one-time **dashboard link**. Open it: the setup dialog asks for a provider and a key, tests the key with one call, and saves it. **Skip** keeps only a local Ollama.
3. The key goes to `.env` in this folder (owner-only, never echoed or logged), the provider is switched on in the default `commons.yaml`, and the config reloads without a restart.

Then point a client at it and check that it answers:

```bash
curl http://localhost:4000/v1/models      # the models Commons can serve
curl http://localhost:4000/v1/chat/completions -H "content-type: application/json" \
  -d "{\"model\": \"<a name from the list>\", \"messages\": [{\"role\": \"user\", \"content\": \"hello\"}]}"
npx commons cost --last   # what that conversation cost, request by request
npx commons dashboard     # a fresh one-time link to the dashboard (the chat app is there too)
```

For Claude Code: `ANTHROPIC_BASE_URL=http://localhost:4000`; for anything OpenAI-compatible: `OPENAI_BASE_URL=http://localhost:4000/v1`.

### Where your keys go

| Way | Use it when |
|---|---|
| **The setup dialog** (default) | First run: paste the key in the dashboard; it is written to `.env` for you |
| **`.env` file** in the folder you run `serve` from | You prefer a file: `cp .env.example .env`, fill in `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY` and/or `OPENAI_API_KEY` |
| **Shell variable** | Scripts and servers: `export OPENROUTER_API_KEY=...`. A variable set in the shell wins over `.env` |

`commons.yaml` only names a key as `$NAME`; the value is never in it. Both `.env` and `commons.yaml` are in `.gitignore`, so they are never committed. If a key that `commons.yaml` references is missing, `serve` stops before opening the port and names the variable. On startup it fetches the model list from each provider with `discover: true` (OpenRouter in the default), so it makes that one call before you send anything. `npx commons init` still exists to write `commons.yaml` ahead of time from the keys already in your environment; it never overwrites.

## How it works

```mermaid
flowchart LR
  subgraph clients["👤 Clients"]
    direction TB
    OW["<b>Open WebUI</b><br/>daily chat UI"]
    LC["<b>LibreChat</b><br/>first chat UI"]
    CC["<b>Claude Code</b><br/>and any API client"]
  end

  subgraph commons["⚙️ Commons · 127.0.0.1:4000"]
    direction TB
    GW["<b>Gateway</b><br/>route · memory · forward · record"]
    TL["<b>/tools</b> · token required<br/>web: read · search · subtitles<br/>chef: dish · pantry · cookbook"]
    DB[("<b>SQLite + JSONL</b><br/>secrets masked")]
    RW["<b>Reflection worker</b><br/>conversations → memories"]
    DS["<b>Dashboard · CLI</b><br/>own reader thread"]
    GW --> DB --> RW
    RW -- memories --> GW
    DB --> DS
  end

  subgraph models["🧠 Model providers · your keys"]
    direction TB
    PV["Anthropic · OpenRouter<br/>OpenAI · Ollama"]
  end

  subgraph web["🌐 Internet access"]
    direction TB
    SX["<b>SearXNG</b><br/>web search"]
    EX["<b>Extractor</b><br/>page → article text"]
    NET(("Web"))
    SX --> NET
    EX --> NET
  end

  OW & LC & CC --> GW
  GW --> PV
  OW -. "tool calls" .-> TL
  OW -. "web search" .-> SX
  OW -. "open a link" .-> EX
  TL --> NET

  classDef client fill:#e7f0ff,stroke:#3b6fd8,color:#0b1b33
  classDef core fill:#e9f8f1,stroke:#139a6b,color:#0b2a1f
  classDef store fill:#fff6e0,stroke:#d49a12,color:#33260b
  classDef ext fill:#f3effe,stroke:#7c5ad6,color:#1d1438
  classDef net fill:#f2f4f7,stroke:#6b7a90,color:#1b2430
  class OW,LC,CC client
  class GW,TL,RW,DS core
  class DB store
  class PV ext
  class SX,EX,NET net
```

### One request, step by step

```mermaid
flowchart LR
  A["<b>1 · Identify</b><br/>client token<br/>conversation · project"] --> B["<b>2 · Spend guard</b><br/>daily warning<br/>hard cap → 403"]
  B --> C["<b>3 · Route</b><br/>alias · tier<br/>DeepSeek classifier <i>or</i> Jev"]
  C --> D["<b>4 · Memory</b><br/>relevant memories<br/>into the newest message"]
  D --> E["<b>5 · Forward</b><br/>translate if needed<br/>fallback on 429 · 5xx"]
  E --> F["<b>6 · Record</b><br/>secrets masked<br/>usage · cost · latency"]

  classDef step fill:#e9f8f1,stroke:#139a6b,color:#0b2a1f
  classDef guard fill:#fdecec,stroke:#d0453a,color:#3a0e0b
  class A,C,D,E step
  class B,F guard
```

The spend guard runs before routing, so a refused request pays for no classifier or Jev call. Every step is bounded and fails open: Commons never makes a request slower without limit or pricier than a plain passthrough.

- **Clients.** Each client has its own token. A chat UI (`mode: chat`) gets per-chat conversations, turns and memory; an agent (`mode: agent`) passes through byte for byte apart from the model choice and the memory block.
- **Memory loop.** When a conversation goes quiet, the reflection worker reads it and saves what is worth remembering; the next request gets it back in step 4.
- **Dashboard.** It reads the database on its own worker thread, through covering indexes only, so it never slows the request path.
- **Internet access.** Open WebUI searches the web through a local SearXNG and turns links into clean article text with a local extractor. The `/tools` server gives any client with a token web read, search and YouTube subtitles. Results of web tools are withheld from reflection, so a fetched page cannot write itself into memory.

## Model selection

A chat that asks for `commons-auto` does not name a model: Commons chooses one from its first message, using models to judge the request and free rules as the last resort. Every decision is recorded with who made it and why, and its outcome is graded later, so the choice can be measured rather than assumed.

```mermaid
flowchart LR
  M["First message<br/>of a chat"] --> CAP{"Routing<br/>daily cap<br/>reached?"}
  CAP -- yes --> CHEAP["Cheapest rung"]
  CAP -- no --> JEV["<b>Jev</b><br/>LLM judgment<br/>1 s budget"]
  JEV -- "no answer" --> CLS["<b>Classifier model</b><br/>family + complexity 1–5"]
  CLS -- "no answer" --> RULES["<b>Free rules</b><br/>length · code · documents"]
  JEV --> RUNG
  CLS --> RUNG
  RULES --> RUNG
  RUNG["<b>Rung 1 · 2 · 3</b><br/>in the family:<br/>chat · code · deep"] --> PICK["Pick a model<br/>in the rung"]
  PICK --> BIND["Chat bound<br/>to that model"]
  BIND -. "regenerate · correction<br/>· Jev turn check" .-> UP["One upgrade,<br/>upward only"]
  BIND --> GRADE["Outcome graded<br/>reflection · judge"]
  GRADE --> PAGE["Routing page<br/>success − λ × cost"]

  classDef llm fill:#f3effe,stroke:#7c5ad6,color:#1d1438
  classDef step fill:#e9f8f1,stroke:#139a6b,color:#0b2a1f
  classDef learn fill:#fff6e0,stroke:#d49a12,color:#33260b
  class JEV,CLS llm
  class M,CAP,CHEAP,RULES,RUNG,PICK,BIND,UP step
  class GRADE,PAGE learn
```

- **Three deciders, in order.** Jev (TypeSafe, optional: `routing.jev`) judges the message first. If it does not answer in time, a small classifier model (`routing.classifier`) returns a family and a complexity from 1 to 5. If that fails too, free rules decide by length, code and attached documents. Routing never blocks a request: any failure falls back to the alias's default model.
- **Ladder.** Complexity 1–2 is rung 1, 3–4 rung 2, 5 rung 3. A model joins the ladder with a `family` and a `rung` in the catalog. Within a rung the pick is random; with Jev on it also leaves out models that failed recently and prefers cheaper ones. `routing.explore` sends a share of new chats to other models so they can be compared. With `routing.ladder` off, the same chain picks a tier (`fast`, `balanced`, `code`, `deep`) instead of a rung.
- **One upgrade.** A regenerate, a correction ("that's wrong") or Jev's check of a later turn can move the chat up once, never down.
- **Tool loops.** While a turn only adds tool results, a cheaper `routing.tool_worker` can serve the rounds; the bound model writes the final answer. Rounds are capped (`max_tool_rounds`) and oversized tool results trimmed without breaking the prompt cache.
- **Measured.** Reflection grades each routed chat as done, partial or failed; `commons judge` re-grades a sample with a strong model and reports how often the two agree. The Routing page shows the saving against the default model, the regret, and each model's score as success − λ × cost.
- **Scope.** This applies to chat clients. Agents such as Claude Code get the alias's tier model, with fallback.

## Measured on real use

Commons measures itself: `commons baseline` snapshots the engine's metrics over a date range and `baseline diff` compares two snapshots. These are the maintainer's own traffic, as three windows of 30 days or less. They are **observations, not a controlled experiment**: the mix of work differs between windows, and routing was one of several changes in them.

| Window | Conversations | Turns | Cost per turn, p50 | Cost per turn, p95 | Cost per conversation, p50 | Cost per conversation, p95 |
|---|---:|---:|---:|---:|---:|---:|
| 2026-10-21 → 2026-11-15 (before cost-aware routing) | 38 | 67 | $0.0038 | $0.031 | $0.0013 | $0.134 |
| 2026-11-11 → 2026-12-10 (routing and memory on) | 137 | 262 | $0.0064 | $0.264 | $0.0124 | $1.016 |
| 2026-11-17 → 2026-12-16 (v0.1.0, `v0-1-initial`) | 128 | 294 | $0.0044 | $0.205 | $0.0101 | $0.554 |

Between the last two windows the median turn got 31% cheaper and the 95th-percentile conversation 45% cheaper. The first window is a different, smaller kind of use and is not comparable with the others. Turns or conversations with an unpriced row are left out of the percentiles, never counted as $0. The error rate in the snapshots (12.0% to 15.1%) is almost all client probes for routes Commons does not serve (`/api/tags`, `/props`); since then they are counted apart and no longer in `error_rate`. Reproduce it on your own traffic: `npx commons baseline --range 30d --label mine`, then `npx commons baseline diff <a> <b>`.

## Dashboard

`npx commons dashboard` prints a one-time link to `http://127.0.0.1:4000/_commons/`. The dashboard reads the database on its own worker thread, through covering indexes only, so it never slows the request path. Any action that calls a model shows its cost estimate and asks first.

| Pages | What you see |
|---|---|
| **Overview · Inbox** | Spend against the limits and metrics over their warning threshold; open flags, new error codes, warnings and memories with no project |
| **Conversations** | Every conversation with its turns, requests, tool calls, cost, errors and routing decisions |
| **Memory · Reflection** | Memories by project and state, each reflection run and what it saved |
| **Cost · Routing · Models** | Spend by any dimension, routing savings and regret, the catalog and its prices |
| **Errors · Tools** | Errors, refusals and auth events by code; tool calls, error rates, result sizes and tools offered per request |
| **Compare · Annotations & eval · Settings** | Side-by-side model runs, flagged requests and their re-runs, providers, clients and engine runs |

<p align="center"><img alt="Overview: spend, clients side by side" src="assets/screenshots/overview.png" width="48%"> <img alt="Conversations with cost, errors and flags" src="assets/screenshots/traffic-routing.png" width="48%"></p>
<p align="center"><img alt="Cost by day, model, provider and project" src="assets/screenshots/cost.png" width="48%"></p>

<sub>Screenshots use generated demo data.</sub>

## Clients

| Client | API | Setup |
|---|---|---|
| **Commons App** | OpenAI | The chat built into the dashboard (`npx commons dashboard`): nothing to install, uses the same keys |
| **Open WebUI** | OpenAI | Optional chat UI. A ready Docker setup with SearXNG web search, page extraction, and voice (local Whisper speech-to-text, edge-tts text-to-speech with Hebrew voices): [`deploy/chat-uis/`](deploy/chat-uis/README.md) |
| **LibreChat** | OpenAI | Parked: the first chat UI. Its config and compose services are kept in the same folder, stopped |
| **Claude Code** | Anthropic | `ANTHROPIC_BASE_URL=http://localhost:4000`. Needs an API key login, not a claude.ai subscription |
| **Any other client** | Anthropic or OpenAI | `http://localhost:4000` or `http://localhost:4000/v1` |

Both chat UIs share the project `personal`, so a memory learned in one is seen in the other.

## Configuration

One file, `commons.yaml`, written by `init`. `port:` sets the port (default 4000) and `serve --port <n>` overrides it. [`commons.example.yaml`](commons.example.yaml) documents every option. Keys are referenced as `$NAME` and read from the environment: they never reach the database, the logs or the dashboard. Each model has a provider, a price in USD per million tokens and a tier (`fast`, `balanced`, `code`, `deep`); Commons never guesses a tier from a name.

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

## Command line

| Command | What it does |
|---|---|
| `commons init` · `serve` · `dashboard` | Write the config, run the gateway, print a dashboard link |
| `commons cost [--last \| <conversation>]` | Usage and cost per request, with `agent` and `overhead` totals |
| `commons memory …` | List, show, search, add, delete, restore and move memories |
| `commons reflect` | Reflect quiet conversations into memories now |
| `commons compare --models a,b …` | One prompt or recorded request on several models, side by side |
| `commons eval` | Re-run flagged requests, or the benchmark set with `--label benchmark` |
| `commons baseline` · `baseline diff` | Snapshot the engine's metrics over a range; compare two snapshots |
| `commons benchmark suggest` | Rank recorded requests as benchmark candidates |
| `commons judge` | Re-grade a sample of routing outcomes with a strong model |
| `commons eval-retrieval` | Score memory search against a fixed set |
| `commons check` | Scan the repository for private material |

`npx commons` with no arguments prints the full usage.

## Security and privacy

- **Loopback only.** The gateway and the dashboard never listen on another address. The dashboard opens with a one-time token and pins the Host header.
- **Your credential stays at the edge.** Whatever key a client sends is dropped and replaced with the configured provider key; it is never forwarded, stored or logged.
- **Masked before stored.** Request and response bodies are masked (configured keys first, then pattern rules) before they reach the database or the JSONL files.
- **Bounded own spending.** Each dashboard action that calls a model shows its estimate and asks first; together they stop at `dashboard.daily_spend_cap_usd`.
- **Guardrail Atlas (in progress).** Refusal detection per model is built; wiring it into the request path and the dashboard is next ([roadmap](ROADMAP.md)).
- **Web text stays out of memory.** Results of web tools are withheld from reflection, so a fetched page cannot write itself into memory.

## Guarantees

- **Never pricier than a plain passthrough.** Nothing is injected into `system`, and a replayed conversation keeps the same cache-read share (`test/replay.test.ts`).
- **Never slower without bound.** Every step on the request path has a time budget and fails open.
- **Unknown stays unknown.** Missing usage is `NULL`; a request that cannot be priced has unknown cost, never $0.
- **No silent loss.** A failed reflection counts as a failure, never as "nothing to remember".

## Updating

```bash
git pull
npm install          # only changes anything when package-lock.json changed
```

Then restart `serve` (stop it, run `npx commons serve` again; if you used the Windows logon task, restart that task). The database migrates itself to the new schema when `serve` opens it, and your `commons.yaml`, `.env` and data folder are never touched by a pull. Read [CHANGELOG.md](CHANGELOG.md) first when a release lists a breaking change, and set `backup.dir` in `commons.yaml` if you want a copy of the database before you upgrade: `serve` then writes one daily.

New options are added to [`commons.example.yaml`](commons.example.yaml); a `commons.yaml` written by an older version keeps working, and its missing options take their defaults.

## Documentation

| | |
|---|---|
| [Roadmap](ROADMAP.md) | What is done, closing, in progress and next |
| [Changelog](CHANGELOG.md) | What changed, month by month |
| [Contributing](CONTRIBUTING.md) | Set up, the three checks, what a pull request needs |
| [Updating](#updating) | Pull, install, restart |
| [Security](SECURITY.md) | The security model and how to report a vulnerability |
| [Chat UIs](deploy/chat-uis/README.md) | The Open WebUI and LibreChat setup |

## Development

```bash
npm test            # fixtures replayed through the real server against a mock provider
npm run typecheck
npm run check       # fails if any file mentions private material
```

All three run in CI on every push. No test calls the network or a paid API, and every fixture is invented for this repository. Runtime dependencies: `zod` and `yaml`.

### Repository layout

```
src/              the gateway: server, routing, forwarding, catalog, recording, cost, CLI
  memory/         store, search, reflection worker, judge
  translate/      Anthropic ↔ OpenAI requests and streams
  dashboard/      metrics and the dashboard API
  tools/          the /tools server and Open WebUI tools
  guardrails/     refusal detection (in progress)
ui/               the dashboard (Preact + htm, vendored, no build)
deploy/chat-uis/  Open WebUI, LibreChat and SearXNG setup
test/ fixtures/   vitest suites and invented recorded traffic
```

## Help and feedback

- **Questions, ideas, a provider you need:** open an [issue](https://github.com/eyalshub/commons-/issues/new/choose); say what you are building and what stopped you.
- **A vulnerability:** [SECURITY.md](SECURITY.md), privately.
- **A change:** [CONTRIBUTING.md](CONTRIBUTING.md).

## Limits

- No claude.ai subscription login: Commons replaces the client's credential with a configured API key.
- No OpenAI Responses API (`/v1/responses`).
- Translation runs one way: an Anthropic-format client can use an OpenAI-format model, not the reverse.

## License

[MIT](LICENSE)
