# Changelog

Notable changes, newest first. Planned work is in [ROADMAP.md](ROADMAP.md).

## Unreleased

- **Prompt cache:** tool results are cut the same way in every turn, `routing.tool_trim` moves in batches, the app chat's system message no longer carries the time, and OpenRouter is asked to keep a chat at one provider (`session_id`). A long tool result stays cut on later turns; before, the next turn sent it whole.
- **Tool worker:** `routing.tool_worker` takes a tool round only when that costs less than the chat's own model, caches included.
- **Claude through OpenRouter:** a request that comes back asks for prompt caching when the client did not; cache writes are recorded and priced.
- **Cache replay:** `node scripts/cache-replay.ts --db <copy>` shows, offline, why recorded requests lost their cache and what each rule is worth.

## 0.2.0 · 2026-12-29

**Upgrading from 0.1.0:** the database migrates itself on the first `serve`, so back it up first if you may need to go back. Secrets in requests are now replaced before they reach a provider (`outbound.mask_secrets`, on by default).

- **Memory admission:** a save is checked against a quote of the user's own words and hard rules; the judge can reject, and refuses one-off wishes and unsafe notes. The Inbox shows what was saved and what was rejected; `commons memory readmit` judges older memories again.
- **Web search:** blocked search engines are an error instead of "no results", searches are cached and filtered, only opened pages count as sources, and replies are checked against them.
- **Safety in the app chat:** a page address the model built asks you first; a refusal on the spend cap shows a card; background work waits at the daily cap.
- **Agent Spaces:** a space's budget caps apply to each reply, the proposal card shows a line diff and the lead's model picks the tier on `commons-auto`.
- **Routing:** versioned classifier prompts with a labeled test set and an A/B switch; `jev.unclear_p` (off by default) sends an underspecified code task to the strong rung.
- **Integrations page:** the dashboard lists outside MCP servers and agent profiles.
- **Fixes:** the tool-round cap applies to the app chat only, so outside agents keep their tools; a refused message stays in the composer and streamed text is whole.
- **Demo:** `node scripts/demo.ts` runs the dashboard on invented data, free and offline; the README's GIF and screenshots are recorded from it.
- **Recording:** `trajectory.store_bodies: none` now keeps no conversation text at all. Before, prompts, replies and tool text still reached the JSONL files and the turn and tool-call tables. With `none`, reflection has nothing to read, so memory no longer learns from conversations; use `delta` to keep that.
- **Cache benchmark:** `npm run bench:cache` compares no memory, memory in `system` and memory in the newest message on one scripted chat, free and offline; `--paid` measures it at a provider.
- **Documents:** attach PDF, docx, HTML and text files to a chat in the Commons App; the text is extracted and masked once and rides in the thread. PDF needs the `parse` service (`tools.documents.pdf_url`).
- **Outside MCP servers:** `tools.mcp_upstream` mounts the tools of other MCP servers on `/tools` and `/tools/mcp`, per client profile and by an allow list; off by default.
- **Long conversations:** `routing.tool_trim` (on by default) shrinks old tool results of an OpenAI-format conversation over about 100k tokens.
- **Hebrew:** a language switch for the dashboard, with right-to-left layout.
- **Dependencies:** zod 4 and vitest 5 close every `npm audit` finding (zod high; vite, vitest and tinypool critical, dev only). CodeQL and Dependabot now run on the repository.
- **First run:** `npm start` and `npm run dashboard` (a fresh one-time dashboard link) next to `npx commons`; the README opens with a five-minute quick start and a what-to-do-if table.
- **Docker:** a `Dockerfile` and `compose.yaml` run Commons without Node. One volume holds config, keys and data; the port is published to `127.0.0.1` only; `COMMONS_BIND` (set by the image) and `COMMONS_PORT` are the only new settings.
- **Outbound hardening (stage A):** secrets in a request, tool results included, are replaced by markers before a provider receives them and put back in the answer (`outbound.mask_secrets`); a detect-only sensor counts personal data in outbound text (`outbound.pii_detect`); three Overview tiles show requests with masked secrets, personal-data hits and secrets in tool results; `scripts/data-acl.ps1` reports and tightens access to the data and key files.
- **Providers:** a 402 cools the whole provider and falls back to another; error bodies are kept; a per-conversation spend warning (`spend.conversation_warn_usd`).
- **Commons App:** the dashboard has a chat of its own, stored per chat, with branches, regenerate and edit, web tools and numbered citations, a tools picker, per-chat tasks, `ask_user` and `@read` runs that outlive the tab. Each reply shows its route, memory and cost.
- **Signal redesign:** the dashboard has an icon rail, grouped pages with tabs, Dusk and Daylight themes and self-hosted fonts.
- **First run:** `serve` needs no `init` and no key; the dashboard asks for one, tests it and saves it to `.env`.
- **MCP:** the `/tools` set is also served over MCP at `/tools/mcp`, off until enabled.
- **Memory:** a rejected state with quotes and 30-day expiry; reflection keeps exact dates and numbers; the embedding connection stays warm while you are active.
- **Routing:** switch reasons, a cache-cold re-judge, retry and two hops.
- **Agent Spaces (first stage):** a space is a folder of agents and skills the app chat can run in, with its own memory project. The New space dialog can draft one from a description, for you to edit and approve.
- **Repository page:** the README quick start now follows the real first run (`npx commons serve`, the dashboard setup dialog, `.env`), says where keys go, and lists the Commons App; added CONTRIBUTING, issue forms and a pull request template.
- **Per-client budgets:** each client profile can set `limits: { daily_usd, rpm }`. Over its daily budget a client gets 403 `client_spend_cap`; over its rate, 429 `client_rate_limit` with `Retry-After`. The global cap still applies to everyone.

## 0.1.0 · 2026-12-10

The first tagged release: everything built from October to December 2026, listed below by month.

### December 2026

- **Project page:** a public README with the system map and the model-selection flow, CI on Node 22 and the current LTS on Linux and Windows, a security policy and this changelog.

- **Benchmark set (M10.6):** mark requests for the benchmark by hand; `commons benchmark suggest` ranks candidates by measurable trouble, with an optional strong-model review that estimates its cost first; `commons eval --label benchmark` runs the set on the current engine.
- **Routing on the Conversation page (M11):** every routing decision of a chat, with who decided and why.
- **Spend guard before routing:** the daily hard cap is checked before any classifier or Jev call, so a refused request pays for none.
- **Step-aware tool routing:** mid-turn tool rounds can go to a cheaper `routing.tool_worker`; rounds are capped (`max_tool_rounds`), oversized tool results are trimmed without breaking the prompt cache, and the model is told to wrap up as the cap nears.

### November 2026

- **Jev router:** TypeSafe's Jev decides a chat's first message and checks every turn; the ladder classifier, then the free rules, are its fallbacks. Off until `routing.jev` is set.
- **Guardrail Atlas, first part:** refusal detection and the `guardrails:` config section, not yet wired into the request path.
- **Open WebUI stability:** a forced final answer after the tool-round cap, so long tool loops end with an answer.
- **Routing ladder (M11 v2):** a classifier gives each chat a family (chat, code, deep) and a 1–5 complexity; the chat binds a random model of the matching rung and may move up one rung. Reflection grades the outcome, `commons judge` re-grades a sample with a strong model, and the Routing page shows savings, regret and agreement.
- **Chef agent:** cited cookbook tools on `/tools` (`dish_lookup`, `pantry_match`, `cookbook_read`) and an Open WebUI preset.
- **Measurement baseline (M10.6):** engine metrics per day, `commons baseline` and `baseline diff`, the Tools and Compare pages.
- **Stable base (M10.5):** daily spend warning and hard cap with "Allow more today", per-project reflection opt-out, `serve` at logon, a daily online database backup.
- **Model discovery (M6.5):** a provider's whole model list, served per provider at `/p/<provider>/v1`.
- **Tool server (M7.5):** `/tools` with web read, search and subtitles for any client with a token.

### October 2026

- **Memory search v2 (M10):** hybrid vector + BM25 search, dedup, chunked reflection, `commons eval-retrieval`.
- **Reliability and memory safety (M7):** tier fallback on 429, 5xx or no connection; web results withheld from reflection; a byte budget for memory; Claude Code `SessionEnd` hook.
- **Chat clients and dashboard (M6):** Open WebUI and LibreChat with per-chat identity and memory; the dashboard at `/_commons/`.
- **The gateway (M1–M5):** passthrough with recording and cost, the CLI, memory with states and injection, the reflection worker, `commons-auto` and `compare`, Anthropic ↔ OpenAI translation.
