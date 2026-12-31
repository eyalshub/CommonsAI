import type { DatabaseSync } from "node:sqlite";
import type { Price } from "../core/config.ts";
import type { Catalog } from "../models/catalog.ts";

/** Tool rounds a handover is weighed over: a cold cache is paid once, so one round alone would refuse handovers that pay back on the next. */
const ROUNDS = 2;
const LOOK_BACK = 40;

type Row = { served_model: string; at: string; duration_ms: number; provider_kind: string | null; usage_input: number; cache_read: number | null; cache_write: number | null; usage_output: number | null };
/** An OpenAI usage_input already holds the cached part; an Anthropic one does not. */
const promptOf = (r: Row) => (r.provider_kind === "anthropic" ? r.usage_input + (r.cache_read ?? 0) + (r.cache_write ?? 0) : r.usage_input);

/** USD x 1e6 of ROUNDS tool rounds on one model: `warm` tokens of the first prompt come from its cache, every later prompt but its new part does. */
function roundsCost(p: Price, prompt: number, warm: number, added: number, output: number): number {
  const read = p.cache_read ?? p.in!;
  const first = (prompt - warm) * p.in! + warm * read;
  return first + (ROUNDS - 1) * (prompt * read + added * p.in!) + ROUNDS * output * p.out!;
}

/**
 * Whether handing the next tool rounds to `worker` costs less than keeping them on the chat's own model, caches included. Each model has its
 * own cache: the worker reads the conversation cold unless it answered in it within `coldMs`, and the chat's model later reads what the worker
 * added at full price. `added`: tokens of the new tool results. True when a price is missing or nothing is recorded yet: the setting stands.
 * Prices are the catalog's list prices; the provider that serves the call may charge another.
 */
export function workerPays(db: DatabaseSync, catalog: Catalog, q: { conversationId: string; bound: string; worker: string; now: string; coldMs: number; added: number }): boolean {
  if (q.bound === q.worker) return false;
  const [own, worker] = [catalog.price(q.bound), catalog.price(q.worker)];
  if (own?.in === undefined || own.out === undefined || worker?.in === undefined || worker.out === undefined) return true;
  const rows = db
    .prepare(
      `select r.served_model, r.at, r.duration_ms, m.provider_kind, r.usage_input, r.cache_read, r.cache_write, r.usage_output
       from requests r left join request_meta m on m.request_id = r.id
       where r.conversation_id = ? and r.origin = 'client' and r.purpose is null and r.usage_input is not null order by r.seq desc limit ${LOOK_BACK}`,
    )
    .all(q.conversationId) as Row[];
  const last = rows[0];
  if (!last) return true;
  const output = last.usage_output ?? 0;
  const prompt = promptOf(last) + output + q.added;
  const warmFor = (model: string) => {
    const r = rows.find((x) => x.served_model === model && Date.parse(q.now) - (Date.parse(x.at) + x.duration_ms) <= q.coldMs);
    return r ? Math.min(promptOf(r), prompt) : 0;
  };
  const ownWarm = warmFor(q.bound);
  const catchUp = (prompt + (ROUNDS - 1) * q.added - ownWarm) * (own.in - (own.cache_read ?? own.in)); // read cold by the chat's model when it answers
  return roundsCost(worker, prompt, warmFor(q.worker), q.added, output) + catchUp < roundsCost(own, prompt, ownWarm, q.added, output);
}

/** Tokens (characters / 4) of the messages after the last assistant one: what the coming round adds. */
export function addedTokens(body: Record<string, unknown>): number {
  const messages = (Array.isArray(body.messages) ? body.messages : []) as { role?: string }[];
  return Math.ceil(JSON.stringify(messages.slice(messages.map((m) => m.role).lastIndexOf("assistant") + 1)).length / 4);
}
