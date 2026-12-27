// Where should memory go? The same scripted chat sent three ways: no memory, memory rewritten into `system` each turn,
// and Commons's way (a block on the newest user message, kept there byte for byte).
//   node scripts/bench-cache.ts                                  free: prefix arithmetic, no network
//   node --env-file=.env scripts/bench-cache.ts --paid --model <openrouter model> --provider <slug> [--repeats 3] [--max-usd 0.25]
// Paid mode calls OpenRouter directly (not through Commons, whose own memories would join every arm) and reports the provider's own cached_tokens and cost.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { renderBlock, withBlock } from "../src/memory/context.ts";
import type { MemoryHit } from "../src/memory/search.ts";

type Message = { role: string; content: string };
export const ARMS = ["none", "system", "newest"] as const;
export type Arm = (typeof ARMS)[number];

const TURNS = 12;
const PER_TURN = 3;
const WORDS = "build deploy server cache token record route model memory budget client stream header config schema query index worker error retry".split(" ");
const text = (seed: number, words: number) => Array.from({ length: words }, (_, i) => WORDS[(seed * 7 + i * i + i * seed) % WORDS.length]).join(" ");
const SYSTEM = `You are a coding assistant.\n${text(1, 2000)}`;
const MEMORIES = Array.from({ length: TURNS }, (_, i) => ({ id: `m${i}`, kind: "fact", title: `Invented fact ${i}`, content: text(i + 50, 25), state: "active", valid_from: "2026-01-01" }) as unknown as MemoryHit);

/** The request bodies' messages, turn by turn. Turn t retrieves memories t, t+1, t+2, so consecutive turns share two of three. */
export function conversation(arm: Arm, nonce = ""): Message[][] {
  const history: Message[] = [];
  const seen = new Set<string>();
  return Array.from({ length: TURNS }, (_, t) => {
    const hits = Array.from({ length: PER_TURN }, (_, i) => MEMORIES[(t + i) % MEMORIES.length]!);
    let user: Message = { role: "user", content: `Question ${t}: ${text(t + 100, 50)}. Reply with: ok` };
    if (arm === "newest") {
      const fresh = hits.filter((m) => !seen.has(m.id)); // Commons never repeats a memory the conversation already carries
      for (const m of fresh) seen.add(m.id);
      if (fresh.length) user = withBlock(user, renderBlock(fresh, "2026-12-26"), "openai") as Message;
    }
    const system = `${nonce}${SYSTEM}${arm === "system" ? `\n\n${renderBlock(hits, "2026-12-26")}` : ""}`;
    history.push(user);
    const messages = [{ role: "system", content: system }, ...history];
    history.push({ role: "assistant", content: `Answer ${t}: ${text(t + 200, 250)}` }); // scripted, so every arm has the same history
    return messages;
  });
}

/** Characters / 4 as tokens; the cached part is the longest common prefix with the previous request: the best a prefix cache can do. */
export function simulate(arm: Arm): { input: number; cached: number } {
  let previous = "";
  const total = { input: 0, cached: 0 };
  for (const messages of conversation(arm)) {
    const now = messages.map((m) => `${m.role}\n${m.content}\n`).join("");
    let i = 0;
    while (i < previous.length && now[i] === previous[i]) i++;
    total.input += Math.ceil(now.length / 4);
    total.cached += Math.floor(i / 4);
    previous = now;
  }
  return total;
}

const row = (arm: string, input: number, cached: number, extra = "") =>
  console.log(`${arm.padEnd(8)} input ${String(input).padStart(8)}  cached ${String(cached).padStart(8)}  share ${((100 * cached) / input).toFixed(1).padStart(5)}%  uncached ${String(input - cached).padStart(7)}${extra}`);

async function paid(model: string, provider: string, repeats: number, maxUsd: number): Promise<void> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set (run with node --env-file=.env)");
  let spent = 0;
  // conversations run side by side (each has its own first line, so its own cache); turns inside one stay in order
  const runs = Array.from({ length: repeats }, (_, i) => ARMS.map((arm) => ({ arm, r: i + 1 }))).flat();
  await Promise.all(
    runs.map(async ({ arm, r }) => {
      const sum = { input: 0, cached: 0, usd: 0 };
      for (const messages of conversation(arm, `Run ${randomUUID()}\n`)) { // a fresh first line, so no arm reads another's cache
        if (spent >= maxUsd) throw new Error(`stopped: $${spent.toFixed(4)} spent, --max-usd is ${maxUsd}`);
        const send = () => fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          // one pinned provider: a cache lives at one provider, and a silent switch would look like a cache miss
          body: JSON.stringify({ model, messages, max_tokens: 16, temperature: 0, reasoning: { enabled: false }, provider: { order: [provider], allow_fallbacks: false }, usage: { include: true } }),
          signal: AbortSignal.timeout(90_000),
        });
        let res = await send();
        for (let wait = 4; res.status === 429 && wait <= 16; wait *= 2) { // a rate limit is not a result: wait 4, 8, 16 s
          await new Promise((done) => setTimeout(done, wait * 1000));
          res = await send();
        }
        if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
        const { usage } = (await res.json()) as { usage?: { prompt_tokens: number; cost?: number; prompt_tokens_details?: { cached_tokens?: number } } };
        const cached = usage?.prompt_tokens_details?.cached_tokens;
        if (!usage || typeof usage.cost !== "number" || typeof cached !== "number") throw new Error("the provider reported no cost or cached_tokens: this model cannot be measured");
        sum.input += usage.prompt_tokens;
        sum.cached += cached;
        sum.usd += usage.cost;
        spent += usage.cost;
        await new Promise((done) => setTimeout(done, 2000)); // caches are written asynchronously
      }
      row(arm, sum.input, sum.cached, `  $${sum.usd.toFixed(5)}  run ${r}`);
    }),
  );
  console.log(`total $${spent.toFixed(4)}  model ${model}  provider ${provider}  ${new Date().toISOString().slice(0, 10)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: v } = parseArgs({
    options: { paid: { type: "boolean" }, model: { type: "string" }, provider: { type: "string" }, repeats: { type: "string", default: "3" }, "max-usd": { type: "string", default: "0.25" } },
  });
  if (v.paid) {
    const [repeats, maxUsd] = [Number(v.repeats), Number(v["max-usd"])];
    if (!v.model || !v.provider || !(Number.isInteger(repeats) && repeats > 0) || !(maxUsd > 0)) throw new Error("--paid needs --model, --provider, a whole --repeats and a positive --max-usd");
    await paid(v.model, v.provider, repeats, maxUsd);
  } else {
    console.log(`Simulated: ${TURNS} turns, tokens = characters / 4, no provider called`);
    for (const arm of ARMS) {
      const s = simulate(arm);
      row(arm, s.input, s.cached);
    }
  }
}
