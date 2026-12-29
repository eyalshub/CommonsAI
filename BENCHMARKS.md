# Measurements

Everything Commons has measured about itself, with the date of each run and what it does **not** show. All numbers come from the maintainer's own traffic and runs on one machine (an 8 GB Windows PC), one user, a mix of real chats and evaluation runs. They are observations, not controlled experiments, and several of them are failures that were fixed afterwards. They are listed anyway.

| Date | What | Result in one line |
|---|---|---|
| 2026-10-21 → 12-16 | [Cost and cache, four windows](#1-cost-and-cache-on-real-use) | Prompt-cache read share 71% → 86%; between the last two 30-day windows the median turn got 31% cheaper |
| 2026-10-26 | [Retrieval, synthetic set](#2-memory-retrieval-synthetic-fixture-2026-10-26) | Recall 0.727 → 0.909, MRR 0.65 → 0.783 on 12 invented cases |
| 2026-11-23 | [Memory pipeline](#3-memory-pipeline-2026-11-23) | Found: turns stopped on 11-18, 42 of 51 embedding calls timed out |
| 2026-11-26 | [Memory review](#4-review-of-the-stored-memories-2026-11-26) | 15 of 20 stored memories were wrong; reset to 2 |
| 2026-12-14 → 12-20 | [Stage 1 exit check](#5-stage-1-exit-check-2026-12-14-to-12-20) | Embedding success 81%, 78%, 98%, 99% per day |
| 2026-12-20 | [Embedding misses](#6-request-path-embedding-misses-2026-12-20) | 58% of retrievals scored by cosine; 76% of calls after a 10-minute pause timed out |
| 2026-12-20 | [Memory analysis](#7-memory-analysis-2026-12-20) | 70 active memories, 42% of personal turns got a memory block |
| 2026-12-16 / 12-17 | [MT-Bench through `commons-auto`](#8-mt-bench-through-the-router-2026-12-16-and-12-17) | **No quality number published**: the judge failed its calibration |
| 2026-12-21 | [Agent replay, stage A](#9-agent-replay-on-a-cheaper-model-2026-12-21) | A cheaper model chose the same tool in 3 of 20 recorded steps; gate not met |
| 2026-12-26 | [Where memory goes](#10-where-memory-goes-2026-12-26) | One model at one provider, invented chat: cached share 85.6% with memory in the newest message, 85.6% with no memory, 0% with memory rewritten in `system` |
| 2026-12-29 | [What the cache was worth](#11-what-the-cache-was-worth-2026-12-29) | $24.54 of $47.33 at list prices over ten weeks; $4.49 of $15.58 in the last 30 days |
| 2026-12-28 / 12-29 | [Routing against one strong model](#12-routing-against-one-strong-model-2026-12-28-and-12-29) | 50 held-out Python tasks: 47% cheaper, 47 passed against 49. A second task source failed: 18% cheaper, 25 points fewer |

Reproduce any of the cost numbers on your own traffic: `npx commons baseline --range 30d --label mine`, then `npx commons baseline diff <a> <b>`.

## 1. Cost and cache on real use

`commons baseline` snapshots the engine's metrics over a date range (the snapshots are kept as JSON). Unknown cost is left out of the percentiles, never counted as $0. The windows overlap and the mix of work differs between them: the first is a smaller, different kind of use, and the third holds the heaviest research chats.

| Window | Requests | Conversations | Turns | Cost per turn p50 / p95 | Cost per conversation p50 / p95 | Cache-read share | Upstream TTFB p50 / p95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2026-10-21 → 11-15 (before cost-aware routing) | 273 | 38 | 67 | $0.0038 / $0.031 | $0.0013 / $0.134 | 71.2% | 1.26 s / 3.9 s |
| 2026-11-17, one day (routing day 1) | 200 | 18 | 34 | $0.0014 / $0.082 | $0.0016 / $0.227 | 85.8% | 1.42 s / 9.3 s |
| 2026-11-11 → 12-10 (routing and memory on) | 2,523 | 137 | 262 | $0.0064 / $0.264 | $0.0124 / $1.016 | 86.1% | 1.37 s / 8.5 s |
| 2026-11-17 → 12-16 (v0.1.0) | 2,612 | 128 | 294 | $0.0044 / $0.205 | $0.0101 / $0.554 | 86.2% | 1.36 s / 8.4 s |

- **Cache-read share** is the part of input tokens the provider served from its prompt cache. It rose from 71% to 86% once memory injection and routing were on, and stayed there. Cache breaks (a request whose cached prefix changed) per window: 8, 2, 43, 40.
- Between the last two 30-day windows the median turn got 31% cheaper and the 95th-percentile conversation 45% cheaper. Against the first window the median turn is not cheaper: the first window is a different kind of use (median input 6.3K tokens against 17.5K), so it is not a fair baseline.
- **Error rate** (any upstream error status): 0.4%, 5.2%, 12.0%, 15.1%. In the 2026-11-17 → 12-16 window, 367 of 2,609 requests errored; 219 are `upstream.timeout` on the embedding provider, 153 of the 367 fall on 2026-11-29 (the day of the RAM thrashing on the 8 GB machine), and most of the rest are 401 and 404 from keys and model names since replaced. It counts embedding calls, not only chat completions, and is not split further here.
- Spend in the last window: $19.00 on agent requests, $0.011 on side calls (classifier, judge, reflection), $0.073 on overhead.
- Tool use in the last window: 12.9 tools offered per request on average, 3.7% of tool results were errors, 38.6% of offered tools were never used (the input to the "fewer tools per request" work).

## 2. Memory retrieval, synthetic fixture (2026-10-26)

`commons eval-retrieval` measures recall, MRR and duplicates for the memories a request would get. This run is the **synthetic** set in `fixtures/retrieval-set.json`: 16 invented memories in four projects, 12 cases, `limit 3`, run in `test/retrieval-eval.test.ts`.

| Scorer | Recall | MRR | Duplicate pairs |
|---|---:|---:|---:|
| Before the BM25 rank term and dedup (M10) | 8/11 = 0.727 | 0.650 | 3 |
| With the rank term and dedup (M10) | 10/11 = 0.909 | 0.783 | 0 |

The one case missed by both is a keyword hit under the cosine floor, by design. These are designed cases, not real traffic: no recall number on real conversations exists yet, and no golden set has been built.

## 3. Memory pipeline (2026-11-23)

Read-only queries on the maintainer's database, 2026-10-21 → 11-23: 796 requests, 79 conversations, $2.89.

- **Turns stopped on 2026-11-18.** From 2026-11-17 Open WebUI's Skills sent a tool-listing message first in a turn, and the turn detector only saw user text when the user message was last. Retrieval was skipped on 423 requests, no reflection ran after 11-18 and no memory was saved after 11-17. Found by this query, fixed afterwards.
- **Embeddings cut by a 200 ms deadline.** 42 of 51 embedding calls failed with a timeout, 33 of them at 208–229 ms; the 9 that succeeded took 193–1,380 ms. The timeout-rate alert stood at 0.82 and nobody was looking.
- Of 63 real retrieval attempts, 10 injected anything.

## 4. Review of the stored memories (2026-11-26)

All 20 stored memories were read and labelled by hand.

| Verdict | Count |
|---|---:|
| Keep | 3 |
| Borderline | 2 |
| About someone or something else than the user | 9 |
| Inferred, never said | 3 |
| Momentary state saved as durable | 4 |
| A world fact | 1 |

**15 of 20 (75%) were wrong.** 11 of the 15 came from outside-agent conversations on the day `@read` went live; the other causes were no "who is this about" check, inferences saved as facts and confidence stuck at 55. The store was reset to the 2 good memories the same day (the other 18 deleted with the audit trail kept, each restorable). The redesign that followed (admission checks, a quote check, rejection reasons) is in the [roadmap](ROADMAP.md).

## 5. Stage 1 exit check (2026-12-14 to 12-20)

The exit criterion for the memory sensors: embedding success of at least 95% on days with at least 5 chat requests. Measured from the database over the local days 2026-12-14 → 12-20 (UTC+2).

| Day | Chat requests | Turns | Embedding calls ok |
|---|---:|---:|---:|
| 12-14 | 65 | 32 | 26/32 = 81% |
| 12-15 | 78 | 21 | 21/27 = 78% |
| 12-16 | 1,425 | 690 | 941/962 = 98% |
| 12-17 | 411 | 222 | 285/287 = 99% |
| 12-18, 12-19 | 0 | 0 | none (no requests) |

12-14 and 12-15 are real use; 12-16 and 12-17 are almost all evaluation runs (about 1,500 model-trial and 300 long-memory requests). Those projects hold no memories, so their cosine share says nothing about embedding. The criterion was **not met on real-use days**; the fix is in section 6.

## 6. Request-path embedding misses (2026-12-20)

163 fresh retrievals, 2026-11-26 → 12-20, one project.

| Class | Retrievals | Share |
|---|---:|---:|
| Query embedded, items scored by cosine | 95 | 58% |
| Query embedding timed out (1,500 ms deadline) | 58 | 36% |
| Host stall (the machine, not the provider) | 10 | 6% |

What predicted a timeout was **how long the connection had been idle**, not the language or the hour:

| Gap since the previous embedding call | Calls | Timed out |
|---|---:|---:|
| under 5 s | 60 | 1 (2%) |
| 5–60 s | 26 | 0 (0%) |
| 1–10 min | 106 | 25 (24%) |
| over 10 min | 51 | 39 (76%) |

Successful request-path calls: p50 570 ms, p90 1,211 ms, p99 1,474 ms. All 110 injected items without a cosine came from the query embedding arriving too late; none from the memory side. Since then the embedding connection is kept warm while you are active and the request-path embedding gets 2,500 ms of a 3,000 ms context budget. **The effect of both is not measured yet.**

## 7. Memory analysis (2026-12-20)

Read-only, from the 2026-11-26 reset to 2026-12-20: 70 active memories (51 facts, 16 preferences, 3 procedures; 4 superseded).

- Memory itself costs almost nothing: reflection $0.087 over 307 calls, the judge $0.005 over 118. The spend is conversation length: requests average 65K input tokens (56K of them cached), maximum 1.36M.
- 69 of 163 personal turns (42%) got a memory block; the rest got only the date.
- Roughly half of the 70 titles (about 35) were task state rather than facts about the person, which the admission work targets.
- No accuracy number for memory exists: no label was ever set on an injected memory.

## 8. MT-Bench through the router (2026-12-16 and 12-17)

80 MT-Bench turn-1 questions, judged on the 1–10 scale (pass = 7 or more), through `commons-auto` and `glm-5.3`, with promptfoo.

- **2026-12-16: invalid.** The judge never saw the question. The judge was rebuilt the same day.
- **2026-12-17: not published as a result.** The judge failed its own calibration: it graded 5 of 6 saved answers as expected and wrongly failed a correct one, and the judge model is a cheap model the router can also pick. Raw outcome for the record: `commons-auto` 45 judged passes of 75 answers (60%), 3 errors; `glm-5.3` 43 of 43 answers judged (100%) but 35 of its 80 cases ended in upstream errors, so the two columns are not comparable.

A usable MT-Bench number needs a judge model the router never picks and a clean calibration first.

## 9. Agent replay on a cheaper model (2026-12-21)

20 recorded agent steps from `glm-5.3` (tool calls, 8K–71K tokens, 8 conversations) replayed on `deepseek-v4-flash` with `commons compare --request`. Cost of the replay: $0.018 against $0.133 recorded for the originals.

The gate was 16 of 20 steps choosing the same tool with equivalent arguments. **Result: 3 of 20; the gate was not met.** The cheaper model never called the skill-loading tool the original used in 4 steps, and it issued more parallel searches. Strict equality is harsh, since many differing next steps are valid, so this is not proof that the cheaper model is worse; the gate said stop, so no cheaper rung was adopted for this kind of chat. A test on two real tasks (stage B) is the next step and has not run.

## What has no number yet

- **The prompt-cache guarantee** is a test (`test/replay.test.ts`: a replayed conversation keeps the same cache-read share with memory on), not a published benchmark.
- **Memory quality on real conversations** (conflict handling, retrieval recall). A 24-case conflict set for "memory against the user's current message" is built but has no run yet.
- **Routing savings on real work** (agent sessions, long chats). Section 12 measures single-answer Python tasks only; the dashboard shows savings and regret per decision from the router's own grading.
- **A long-memory benchmark.** A LongMemEval slice was run on 2026-12-16, cut off, and left no saved result.

## 10. Where memory goes (2026-12-26)

The same scripted 12-turn chat, sent three ways. Each turn retrieves three memories, two of them the same as the turn before. 

**Simulated** (free: `npm run bench:cache`):

| Memory goes | Input tokens | Cached | Cached share | Uncached |
|---|---:|---:|---:|---:|
| nowhere (no memory) | 74,017 | 65,021 | 87.8% | 8,996 |
| at the end of `system`, rewritten each turn | 76,519 | 36,465 | 47.7% | 40,054 |
| into the newest user message (Commons) | 83,049 | 72,916 | 87.8% | 10,133 |

The simulation is arithmetic, not a measurement. Tokens are characters / 4, and the cache is the longest common prefix with the previous request, the best any prefix cache can do. The chat, its sizes and its memories are invented. Commons sends more input in total (12% here), because earlier blocks stay in the history. A system prompt whose memories never change would keep its cache too. 

**Measured** on `deepseek/deepseek-v4-flash` at DeepInfra (`deepinfra/fp8`) through OpenRouter, 3 runs of each arm, 108 calls, $0.029 in all (`--paid`). Median of the runs, from the provider's own `cached_tokens`:

| Memory goes | Input tokens | Cached | Cached share | Uncached | Cost at list price |
|---|---:|---:|---:|---:|---:|
| nowhere (no memory) | 52,637 | 45,056 | 85.6% | 7,581 | $0.0015 |
| at the end of `system`, rewritten each turn | 54,878 | 0 | 0.0% | 54,878 | $0.0049 |
| into the newest user message (Commons) | 60,743 | 51,968 | 85.6% | 8,775 | $0.0017 |

The cached counts were the same in all three runs. Memory in the newest message cost about 16% more input money than no memory, and about a third of memory in `system`.

What it does **not** show:

- **The 0% is not explained.** The unchanged start of the system prompt should still be a common prefix, and the simulation gives 47.7%. This provider returned no hit for it. Another provider may, and the gap would then be smaller.
- **Cost is computed**, not billed: input tokens at the provider's list price that day ($0.09 per million, $0.018 cached). The billed cost of runs with the same tokens differed by up to 1.5 times.
- One model, one provider, one invented chat, and it calls the provider directly with Commons's own block functions, not through the gateway. It says nothing about the quality of the answers.

## 11. What the cache was worth (2026-12-29)

The provider's cache discount on every recorded request that could be priced, from 2026-10-21 to 2026-12-29: cached tokens × (input price − cache-read price), with the price list saved with each request.

| Window | Paid | Without the cache discount | Difference |
|---|---:|---:|---:|
| All, 2026-10-21 → 12-29 | $22.79 | $47.33 | $24.54 (52%) |
| Last 30 days | $11.08 | $15.58 | $4.49 (29%) |

82% of input tokens came from the cache over the whole period.

What it does **not** show:

- **It is the providers' discount, not a saving Commons made.** Nothing here measures the same work without Commons. What Commons adds is memory that leaves the cache intact (section 10).
- **One model carries most of it.** `qwen/qwen3.8-max-prime` is $19.45 of the $24.54, from 15 chats. Without it the discount is 28%.
- **Share of tokens is not share of money.** It depends on each model's cache price: on `z-ai/glm-5.3`, 82% of input was cached and the difference was 6%.
- **Computed at list prices**, not billed. Of 8,888 requests 4,509 were priced; the rest are mostly embedding calls, Commons's own calls and requests with no usage data. Evaluation runs are included.

## 12. Routing against one strong model (2026-12-28 and 12-29)

Single-answer coding tasks, graded only by each task's own tests (no judge model), priced at list prices including the router's own calls. Three arms: the router, always `openai/gpt-6.2-sol`, always `deepseek/deepseek-v4-flash`. The targets were written down before the results: at least 25% cheaper than the strong model, at most 5 points fewer tasks passed, and more passed than the cheap model.

| Run | Tasks | Router | Strong | Cheap | Saving against strong | Targets |
|---|---|---:|---:|---:|---:|---|
| Router before the change | 150 (HumanEval+ and Aider Python) | 121 | 143 | 119 | 79.8% | **missed**: 14.7 points fewer, not above cheap |
| With `jev.unclear_p: 0.38` | 50 of them, held out from tuning | 47 | 49 | 41 | 47.3% | met: 4 points fewer (95% interval -9.5 to +1.5) |
| With `jev.unclear_p: 0.38` | all 150 (100 were used for tuning) | 133 | 143 | 119 | 45.2% | missed: 6.7 points fewer |
| With `jev.unclear_p: 0.38` | 100 from LiveCodeBench v6, nothing tuned on them | 67 | 92 | 55 | 17.9% | **failed**: 25 points fewer |

The 47% holds for the first task source only and did not carry over to the second, so `jev.unclear_p` is off unless you set it.

What it does **not** show: agent sessions with tools, long contexts and prompt caching, other languages, or one answer's quality beyond its tests. The tasks are public, so models may have seen them; that applies to every arm.
