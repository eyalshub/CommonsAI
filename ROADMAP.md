# Roadmap

Where Commons stands, milestone by milestone. A milestone starts from a need seen in real use (the dashboard's data), not from a list.

**Status words:** **done** (built, reviewed, merged) · **closing** (built and merged; acceptance or a live check still open) · **in progress** · **next** (agreed, not started) · **parked** (stopped on purpose, kept).

## Done

| Milestone | What it delivered |
|---|---|
| M1–M5 | Passthrough gateway, recording, cost and the CLI · memory (store, states, injection) · reflection worker · `commons-auto` routing and `compare` · translation for Anthropic-format clients on OpenAI-format models |
| M6 | Chat clients (Open WebUI, LibreChat) with per-chat identity, evidence tables, the dashboard |
| M6.5 | Model discovery: a provider's whole model list, served per provider at `/p/<provider>/v1` |
| M7 | Reliability and memory safety: tier fallback, web results withheld from reflection, memory byte budget, Claude Code `SessionEnd` hook |
| M7.5 | Tool server `/tools`: web read, search and subtitles for any client |
| M10 | Memory search v2: hybrid vector + BM25, dedup, chunked reflection, `eval-retrieval` |
| Commons App | The dashboard chat: chat store, tools and citations, tasks, `@read` runs, first-run key setup, the Signal redesign |
| M11 | Cost-aware routing: chat sizing by classifier with one upgrade, savings and regret on the Routing page |
| Chef agent | Cited cookbook tools on `/tools` and an Open WebUI preset |
| Per-client budgets | A daily USD cap and a requests-per-minute cap on each client profile, beside the global cap |
| Guardrail detection | A refusal or block by a model raises an event on the Errors page and in the Inbox; off until `guardrails.enabled`. The planned rate tables, scans and dashboard page were dropped |
| M10.5 | Stable base: daily spend warning and hard cap, per-project memory opt-out, `serve` at logon, daily database backup |

## Closing

| Milestone | Built | Still open |
|---|---|---|
| M10.6 Measurement baseline | Engine metrics, `baseline` and `baseline diff`, Tools and Compare pages, the benchmark set (`benchmark suggest`, `eval --label benchmark`) | Picking the first benchmark set by hand |
| Routing ladder | Family + difficulty → rung, a random pick inside the rung, `commons judge` | Enough graded chats per model to learn the pick |
| Jev router | Jev decides first messages and checks every turn, with the ladder and the rules as fallbacks. Off until `routing.jev` is configured | More graded chats |
| MCP on the tool server | The `/tools` set over MCP at `/tools/mcp`, off until enabled | A live check from an MCP client |
| Outbound hardening, stage A | Secrets in a request, tool results included, masked before a provider gets them; personal data counted, never changed | A live check, then a week of counts before any further stage |
| Documents, stage 1 | PDF, docx and text files attached to a chat in the Commons App | A live check, chip styling |

## In progress

- **Agent Spaces:** spaces of agents and skills for the app chat. Files, the Spaces page, chat in a space, skills on demand and a wizard that drafts a space from a description are built; budget caps per reply are enforced; knowledge and delegation come later.
- **Memory admission:** only what the user said, checked against a quote of their own words, becomes a memory. The quotes, the rejected state and the check before a save are built.
- **Outside MCP servers:** their tools mounted on `/tools` per client profile. The client and the mounting are built, off by default; the dashboard’s Integrations page lists them.

## Next

- **Evals over live traffic (M12):** loop and tool-error detection, a sampled live judge, quality-drop alerts.
- **LLM wiki (M13):** research pages built from web-search turns, readable by the model and on the dashboard.
- **Document search:** one index over a chat's files and a space's knowledge, with citations.
- **Cleaner page extraction** on `/tools`. (Shrinking old tool results of long conversations is built: `routing.tool_trim`.)

## Known gaps

Not scheduled; each one waits for a need from real use ([Limits](README.md#limits)).

- **OpenAI Responses API** (`/v1/responses`): clients that speak only this API cannot use Commons yet.
- **Translation the other way:** an OpenAI-format client on an Anthropic-format model.
- **A published image:** no image on GHCR; `docker compose up -d` builds one locally. The npm package is `commonsai`.

## Parked

- **Voice agent:** a realtime talker with an `ask_commons` tool. No use case yet.
- **Open WebUI tuning:** the Commons App is the daily chat now; Open WebUI still works ([`deploy/chat-uis/`](deploy/chat-uis/README.md)).
- **LibreChat in daily use:** still supported and configured in the same folder.
- **Semantic cache for chats:** only if the data shows repeated questions.
