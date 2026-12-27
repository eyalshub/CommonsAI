import type { DatabaseSync } from "node:sqlite";
import type { SecretKind } from "../safety/redact.ts";
import { addDays, dayStart } from "../models/spend.ts";

/** Memory Stage 1 §5: the memory pipeline's five counters for one local day. */
export type SensorCounters = { turns_detected: number; reflections_run: number; candidates_extracted: number; candidates_admitted: number; embed_success_rate: number | null };
export type SensorAlert = { code: "sensor.no_turns" | "sensor.embed_failing" | "sensor.reflection_empty" | "sensor.secret_hidden"; message: string };

/** Everything the counters and the alerts are made of, for one window [fromIso, toIso). The five metrics read it too (metrics.ts). */
export type SensorCounts = {
  chat_requests: number; // client requests to a chat endpoint, side calls and count_tokens left out
  turns_detected: number; reflections_run: number; candidates_extracted: number; candidates_admitted: number;
  embed_calls: number; embed_ok: number;
};

/** The no_turns and embed_failing thresholds (plan, Global Constraints). */
export const NO_TURNS_MIN_REQUESTS = 5;
export const EMBED_MIN_CALLS = 10;
export const EMBED_MIN_SUCCESS = 0.9;
/** reflection_empty (memory P1, B7): reflection ran on at least this many conversations over REFLECTION_EMPTY_DAYS and saved 0 memories. */
export const REFLECTION_EMPTY_MIN_CONVERSATIONS = 3;
export const REFLECTION_EMPTY_DAYS = 3;
const DAY_MS = 86_400_000;
const SECRET_NAMES: Record<SecretKind, [string, string]> = {
  password: ["password", "passwords"], api_key: ["API key or token", "API keys or tokens"], private_key: ["private key", "private keys"],
  cookie: ["cookie", "cookies"], own_key: ["key of Commons itself", "keys of Commons itself"],
};

/** Every read goes through a covering index on `requests` (requests_window) and never a body column (dashboard rule 1). */
export function sensorCounts(db: DatabaseSync, fromIso: string, toIso: string): SensorCounts {
  const one = (sql: string) => db.prepare(sql).get(fromIso, toIso) as Record<string, number | null>;
  const chat = one(`select count(*) as n from requests r where r.at >= ? and r.at < ? and r.origin = 'client' and r.purpose is null and r.endpoint in ('messages', 'chat_completions')`);
  // a turn started in the window: its first request's time (turns have no time of their own)
  const turns = one("select count(*) as n from requests r join turns t on t.conversation_id = r.conversation_id and t.started_seq = r.seq where r.at >= ? and r.at < ?");
  const runs = one("select count(*) as n, coalesce(sum(memories_returned), 0) as returned from reflection_runs where at >= ? and at < ?");
  const admitted = one("select count(*) as n from save_decisions where at >= ? and at < ? and outcome in ('created', 'updated')");
  // serve's own calls only: an eval with a dead key raised embed_failing for a day (2026-12-26), and a large good one would hide a real failure
  const embeds = one(`select count(*) as n, coalesce(sum(m.ok), 0) as ok from requests r join request_meta m on m.request_id = r.id join engine_runs e on e.id = m.run_id
      where r.at >= ? and r.at < ? and r.endpoint = 'embeddings' and e.kind = 'serve' and r.conversation_id <> 'cv_dashboard'`);
  return {
    chat_requests: chat.n!, turns_detected: turns.n!, reflections_run: runs.n!, candidates_extracted: runs.returned!, candidates_admitted: admitted.n!,
    embed_calls: embeds.n!, embed_ok: embeds.ok!,
  };
}

export const countersOf = (c: SensorCounts): SensorCounters => ({
  turns_detected: c.turns_detected, reflections_run: c.reflections_run, candidates_extracted: c.candidates_extracted, candidates_admitted: c.candidates_admitted,
  embed_success_rate: c.embed_calls ? c.embed_ok / c.embed_calls : null,
});

/** The five counters for local `day` in `tz`. */
export function sensorCounters(db: DatabaseSync, day: string, tz: string): SensorCounters {
  return countersOf(sensorCounts(db, dayStart(day, tz), dayStart(addDays(day, 1), tz)));
}

/** The most common `cause` of serve's commons.embed_failed events in the window (llm.ts embed), "unknown" when none recorded one. */
function topEmbedCause(db: DatabaseSync, fromIso: string, toIso: string): string {
  const row = db.prepare(`select coalesce(json_extract(ev.json, '$.cause'), 'unknown') as cause, count(*) as n from events ev join engine_runs e on e.id = ev.run_id
      where ev.code = 'commons.embed_failed' and ev.at >= ? and ev.at < ? and e.kind = 'serve' group by cause order by n desc, cause limit 1`).get(fromIso, toIso) as { cause: string } | undefined;
  return row?.cause ?? "unknown";
}

/** The open alerts over the 24 h before `now` (spec §5). A quiet day (fewer requests or calls than the minimum) raises nothing. */
export function sensorAlerts(db: DatabaseSync, now: Date): SensorAlert[] {
  const toIso = now.toISOString();
  const fromIso = new Date(now.getTime() - DAY_MS).toISOString();
  const c = sensorCounts(db, fromIso, toIso);
  const alerts: SensorAlert[] = [];
  if (c.chat_requests >= NO_TURNS_MIN_REQUESTS && c.turns_detected === 0)
    alerts.push({ code: "sensor.no_turns", message: `No turn opened in the last 24 h for ${c.chat_requests} client chat requests: memory will reflect nothing from them.` });
  if (c.embed_calls >= EMBED_MIN_CALLS && c.embed_ok / c.embed_calls < EMBED_MIN_SUCCESS)
    alerts.push({
      code: "sensor.embed_failing",
      message: `Embeddings failing: ${c.embed_ok} of ${c.embed_calls} calls ok in the last 24 h (${Math.round((100 * c.embed_ok) / c.embed_calls)}%); most common error ${topEmbedCause(db, fromIso, toIso)}.`,
    });
  // its own window: 2026-12-09 and 12-14 saved nothing for days (a reasoning model spent the cap) and no sensor said so
  const runs = db.prepare("select count(*) as n, count(distinct conversation_id) as convs, coalesce(sum(saved), 0) as saved, coalesce(sum(rejected), 0) as rejected from reflection_runs where at >= ? and at < ?")
    .get(new Date(now.getTime() - REFLECTION_EMPTY_DAYS * DAY_MS).toISOString(), toIso) as { n: number; convs: number; saved: number; rejected: number };
  if (runs.convs >= REFLECTION_EMPTY_MIN_CONVERSATIONS && runs.saved === 0)
    alerts.push({ code: "sensor.reflection_empty", message: `Reflection saved nothing: ${runs.n} runs on ${runs.convs} conversations in the last ${REFLECTION_EMPTY_DAYS} days, 0 memories saved${runs.rejected ? `, ${runs.rejected} candidates rejected (Memories, state rejected, shows why)` : ""}.` });
  // outbound hardening layer 4: what server.ts alertSecrets wrote, summed by kind; never a value
  const hidden = db.prepare(`select k.key as kind, sum(k.value) as n from events e, json_each(e.json, '$.kinds') k
      where e.code = 'outbound.secret_hidden' and e.at >= ? and e.at < ? group by k.key`).all(fromIso, toIso) as { kind: string; n: number }[];
  const total = hidden.reduce((s, h) => s + h.n, 0);
  if (total) {
    const parts = Object.entries(SECRET_NAMES).flatMap(([kind, [one, many]]) => {
      const n = hidden.find((h) => h.kind === kind)?.n;
      return n ? [`${n} ${n === 1 ? one : many}`] : [];
    });
    alerts.push({ code: "sensor.secret_hidden", message: `${total} ${total === 1 ? "secret was" : "secrets were"} hidden from providers in the last 24 h: ${parts.join(", ")}.` });
  }
  return alerts;
}
