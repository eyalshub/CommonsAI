import { test, expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/store/db.ts";
import { METRICS } from "../src/dashboard/metrics.ts";
import { sensorAlerts, sensorCounters } from "../src/dashboard/sensors.ts";

type Req = { endpoint?: string; origin?: "client" | "commons"; purpose?: string | null; ok?: 0 | 1 };

/** A database with one engine run and one client conversation; helpers add rows at given instants. */
function fresh() {
  const db: DatabaseSync = openDb(":memory:");
  db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('run', 'serve', null, '2026-11-01T00:00:00Z', '1', null, '', '{}')").run();
  db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_a', 'cv_a', 'other', '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z')").run();
  let seq = 0;
  let n = 0;
  const req = (at: string, r: Req = {}) => {
    const id = `req_${++n}`;
    db.prepare(`insert into requests(id, conversation_id, seq, at, endpoint, origin, purpose, requested_model, served_model, served_provider, stream, duration_ms)
      values (?, 'cv_a', ?, ?, ?, ?, ?, 'm', 'm', 'p', 0, 1)`).run(id, ++seq, at, r.endpoint ?? "messages", r.origin ?? "client", r.purpose ?? null);
    db.prepare("insert into request_meta(request_id, run_id, ok, provider_kind) values (?, 'run', ?, 'anthropic')").run(id, r.ok ?? 1);
    return seq;
  };
  const turn = (startedSeq: number) => db.prepare("insert into turns(id, conversation_id, idx, started_seq, status) values (?, 'cv_a', ?, ?, 'completed')").run(`turn_${startedSeq}`, startedSeq, startedSeq);
  const run = (at: string, returned: number) =>
    db.prepare(`insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, model, ms)
      values (?, 'cv_a', ?, 1, 1, 1, ?, 0, 0, 0, 1, 1, 'm', 1)`).run(`ref_${++n}`, at, returned);
  const decision = (at: string, outcome: string) => db.prepare("insert into save_decisions(id, at, run_id, source, outcome) values (?, ?, 'run', 'reflection', ?)").run(`dec_${++n}`, at, outcome);
  const embedFailed = (at: string, cause?: string) =>
    db.prepare("insert into events(id, at, run_id, kind, code, owner, retry, message, json) values (?, ?, 'run', 'error', 'commons.embed_failed', 'commons', 'never', 'emb: failed', ?)")
      .run(`ev_${++n}`, at, cause ? JSON.stringify({ cause }) : null);
  const embeds = (at: string, calls: number, ok: number) => {
    for (let i = 0; i < calls; i++) req(at, { endpoint: "embeddings", origin: "commons", purpose: "embedding", ok: i < ok ? 1 : 0 });
  };
  return { db, req, turn, run, decision, embedFailed, embeds };
}

const NOW = new Date("2026-11-26T12:00:00Z"); // the last 24 h: from 2026-11-25T12:00Z
const IN = "2026-11-26T08:00:00Z";
const TZ = "Asia/Jerusalem"; // UTC+2 in November: local 2026-11-25 is [2026-11-24T22:00Z, 2026-11-25T22:00Z)

test("counts the five counters for a day", () => {
  const s = fresh();
  s.turn(s.req("2026-11-24T21:00:00Z")); // local 11-24: out
  s.turn(s.req("2026-11-24T23:00:00Z")); // local 11-25 01:00: in
  s.req("2026-11-25T09:00:00Z"); // a request of the open turn
  s.turn(s.req("2026-11-25T10:00:00Z"));
  s.turn(s.req("2026-11-25T22:30:00Z")); // local 11-26: out
  s.run("2026-11-25T11:00:00Z", 3);
  s.run("2026-11-25T12:00:00Z", 2);
  s.run("2026-11-26T11:00:00Z", 9); // out
  for (const o of ["created", "updated", "unchanged", "failed", "superseded"]) s.decision("2026-11-25T11:00:00Z", o);
  s.decision("2026-11-24T10:00:00Z", "created"); // out
  s.embeds("2026-11-25T11:00:00Z", 4, 3);
  s.embeds("2026-11-24T10:00:00Z", 2, 0); // out
  const day = sensorCounters(s.db, "2026-11-25", TZ);
  expect(day).toEqual({ turns_detected: 2, reflections_run: 2, candidates_extracted: 5, candidates_admitted: 2, embed_success_rate: 0.75 });
  // the five dashboard metrics read the same counts
  const r = { from: "2026-11-25", to: "2026-11-25", tz: TZ };
  expect(Object.fromEntries(Object.keys(day).map((k) => [k, METRICS[k]!(s.db, r).value]))).toEqual(day);
  // a day with nothing: zeros, and no embedding rate
  expect(sensorCounters(s.db, "2026-11-20", TZ)).toEqual({ turns_detected: 0, reflections_run: 0, candidates_extracted: 0, candidates_admitted: 0, embed_success_rate: null });
});

test("no_turns fires at 5 chat requests and 0 turns", () => {
  const s = fresh();
  for (let i = 0; i < 4; i++) s.req(IN);
  s.req("2026-11-25T11:00:00Z"); // older than 24 h
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.req(IN, { endpoint: "chat_completions" }); // the fifth: both chat endpoints count
  expect(sensorAlerts(s.db, NOW)).toEqual([{ code: "sensor.no_turns", message: expect.stringContaining("5 client chat requests") }]);
  s.turn(s.req(IN)); // one turn opened: nothing
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("a quiet day raises nothing", () => {
  const s = fresh();
  for (let i = 0; i < 3; i++) s.req(IN);
  s.embeds(IN, 3, 0);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("side calls do not count toward no_turns", () => {
  const s = fresh();
  for (let i = 0; i < 4; i++) s.req(IN);
  for (let i = 0; i < 4; i++) s.req(IN, { purpose: "side" });
  s.req(IN, { endpoint: "count_tokens" });
  s.req(IN, { origin: "commons", purpose: "reflection" });
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
});

test("embed_failing fires at 10 calls and 8 ok, not at 9 calls", () => {
  const s = fresh();
  s.embeds(IN, 9, 7);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.embeds(IN, 1, 1); // 10 calls, 8 ok: 80%
  s.embedFailed(IN, "upstream.http_401");
  s.embedFailed(IN, "upstream.http_401");
  s.embedFailed(IN, "upstream.timeout");
  s.embedFailed("2026-11-25T11:00:00Z", "upstream.timeout"); // older than 24 h
  s.embedFailed("2026-11-25T11:00:00Z", "upstream.timeout");
  const alerts = sensorAlerts(s.db, NOW);
  expect(alerts).toEqual([{ code: "sensor.embed_failing", message: expect.stringContaining("8 of 10") }]);
  expect(alerts[0]!.message).toContain("upstream.http_401"); // the most common error code: a dead key, not a slow provider
});

test("embeddings of CLI runs and of cv_dashboard are left out: a failing eval raises nothing, a passing one hides nothing", () => {
  const s = fresh();
  s.db.prepare("insert into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json) values ('cli', 'cli', 'eval-admission', '2026-11-01T00:00:00Z', '1', null, '', '{}')").run();
  s.db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values ('cv_dashboard', 'cv_dashboard', 'other', '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z')").run();
  const last = (n: number) => `(select id from requests order by rowid desc limit ${n})`;
  const cliEmbeds = (calls: number, ok: number) => {
    s.embeds(IN, calls, ok);
    s.db.prepare(`update request_meta set run_id = 'cli' where request_id in ${last(calls)}`).run();
  };
  s.embeds(IN, 10, 10);
  cliEmbeds(59, 0); // 2026-12-26: an eval with a dead key
  s.embeds(IN, 20, 0);
  s.db.prepare(`update requests set conversation_id = 'cv_dashboard' where id in ${last(20)}`).run();
  for (let i = 0; i < 3; i++) s.embedFailed(IN, "upstream.http_401");
  s.db.prepare("update events set run_id = 'cli'").run();
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  expect(sensorCounters(s.db, "2026-11-26", TZ).embed_success_rate).toBe(1);
  s.embeds(IN, 10, 0);
  s.embedFailed(IN, "upstream.timeout");
  cliEmbeds(1000, 1000);
  const alerts = sensorAlerts(s.db, NOW);
  expect(alerts.map((a) => a.message)).toEqual([expect.stringContaining("10 of 20")]);
  expect(alerts[0]!.message).toContain("upstream.timeout"); // serve's own cause, not the eval's
});

test("embed_failing: exactly 90% is not failing; a failure with no recorded cause names unknown", () => {
  const s = fresh();
  s.embeds(IN, 10, 9);
  expect(sensorAlerts(s.db, NOW)).toEqual([]);
  s.embeds(IN, 1, 0); // 9 of 11
  s.embedFailed(IN); // an event written before the cause field
  expect(sensorAlerts(s.db, NOW)[0]!.message).toContain("unknown");
});

test("reflection_empty fires at 3 reflected conversations and 0 saved over 3 days; not at 2, not with one save, not with older runs", () => {
  const { db } = fresh();
  const runOn = (conv: string, at: string, saved = 0) => {
    db.prepare("insert or ignore into conversations(id, conversation_key, client, first_at, last_at) values (?, ?, 'other', '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z')").run(conv, conv);
    db.prepare(`insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, parse_ok, attempts, model, ms)
      values (?, ?, ?, 1, 1, 1, 0, ?, 0, 0, 1, 1, 'm', 1)`).run(`ref_${conv}_${at}`, conv, at, saved);
  };
  const codes = () => sensorAlerts(db, NOW).map((a) => a.code);
  runOn("cv_a", "2026-11-20T00:00:00Z", 5); // older than 3 days: left out
  runOn("cv_a", "2026-11-24T00:00:00Z");
  runOn("cv_b", "2026-11-25T00:00:00Z");
  expect(codes()).toEqual([]); // 2 conversations
  runOn("cv_b", "2026-11-26T00:00:00Z"); // the same conversation again
  expect(codes()).toEqual([]);
  runOn("cv_c", "2026-11-23T12:00:01Z"); // just inside the 72 h before NOW
  const alerts = sensorAlerts(db, NOW);
  expect(alerts.map((a) => a.code)).toEqual(["sensor.reflection_empty"]);
  expect(alerts[0]!.message).toBe("Reflection saved nothing: 4 runs on 3 conversations in the last 3 days, 0 memories saved.");
  runOn("cv_c", "2026-11-26T01:00:00Z", 1);
  expect(codes()).toEqual([]);
});

test("reflection_empty names the rejected candidates when every one was refused", () => {
  const { db } = fresh();
  for (const conv of ["cv_x", "cv_y", "cv_z"]) {
    db.prepare("insert into conversations(id, conversation_key, client, first_at, last_at) values (?, ?, 'other', '2026-11-01T00:00:00Z', '2026-11-30T00:00:00Z')").run(conv, conv);
    db.prepare(`insert into reflection_runs(id, conversation_id, at, from_turn, to_turn, turns, memories_returned, saved, unchanged, failed, rejected, parse_ok, attempts, model, ms)
      values (?, ?, '2026-11-26T00:00:00Z', 1, 1, 1, 2, 0, 0, 0, 2, 1, 1, 'm', 1)`).run(`ref_${conv}`, conv);
  }
  expect(sensorAlerts(db, NOW).map((a) => a.message)).toEqual(["Reflection saved nothing: 3 runs on 3 conversations in the last 3 days, 0 memories saved, 6 candidates rejected (Memories, state rejected, shows why)."]);
});

test("secret_hidden sums the secrets hidden in the last 24 h by kind; nothing hidden raises nothing", () => {
  const { db } = fresh();
  const hidden = (id: string, at: string, kinds: object) =>
    db.prepare("insert into events(id, at, run_id, kind, code, owner, json) values (?, ?, 'run', 'sensor', 'outbound.secret_hidden', 'commons', ?)").run(id, at, JSON.stringify({ kinds }));
  hidden("a", "2026-11-25T11:00:00Z", { password: 9 }); // older than 24 h
  expect(sensorAlerts(db, NOW)).toEqual([]);
  hidden("b", IN, { password: 1, api_key: 2 });
  hidden("c", IN, { password: 1 });
  expect(sensorAlerts(db, NOW)).toEqual([{ code: "sensor.secret_hidden", message: "4 secrets were hidden from providers in the last 24 h: 2 passwords, 2 API keys or tokens." }]);
});
