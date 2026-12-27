// Jev router §9: replays stored ladder chats through the production Jev questions and policy (spec §5), on a COPY of commons.db (read-only).
// Paid (about $0.00005 per Jev call): the user approves each run. Prints counts only, never message text or the key; --show adds the first
// 60 characters of each changed first decision.
// Usage: node scripts/route-eval.ts --db <copy.db> [--since YYYY-MM-DD] [--turns] [--permute] [--show] [--config commons.yaml]
// Prompt versions (plan Task 5): node scripts/route-eval.ts --set .commons/route-set --version jev:v1|ladder:v1 [--split tune|hold] [--compare jev:v2] [--config commons.yaml]
//   scores a prompt version on the labeled set (src/measure/route-score.ts), PAID; prints the scoreboard table, the flips (ids and labels only) and the cost;
//   saves each run's rows to <set>/runs/<version>-<split>-<date>.jsonl. How to read it: docs/routing-prompts/AGENTS.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Catalog } from "../src/models/catalog.ts";
import { classifyLadder, routeText } from "../src/routing/classify.ts";
import { openDb } from "../src/store/db.ts";
import { COMMONS_CONVERSATION, type OwnCallDeps } from "../src/models/llm.ts";
import { ownSecrets } from "../src/gateway/profiles.ts";
import { RecordStore } from "../src/store/record.ts";
import { JEV_VERSIONS, LADDER_VERSIONS } from "../src/core/route-prompts.ts";
import { compareRuns, formatMetrics, scoreRun, type EvalRow } from "../src/measure/route-score.ts";
import { readLabels, splitOf, type SetItem } from "../src/measure/route-set.ts";
import { rungOf } from "../src/routing/smart-route.ts";
import { loadConfig, type JevConfig } from "../src/core/config.ts";
import { jevJudge, jevRung, jevState, type JevResult } from "../src/routing/jev.ts";

const { values: args } = parseArgs({
  options: { set: { type: "string" }, version: { type: "string" }, compare: { type: "string" }, split: { type: "string" }, db: { type: "string" }, since: { type: "string", default: "1970-01-01" }, turns: { type: "boolean" }, permute: { type: "boolean" }, show: { type: "boolean" }, config: { type: "string" } },
});
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};
// spec §4 defaults; shortcut: duplicated from config.ts's zod defaults, upgrade if they drift (--config reads the real ones)
const DEFAULTS: Omit<JevConfig, "key"> = { model: "jev-1.14.0", url: "https://api.typesafe.ai/v1/systemone", timeout_ms: 1000, max_chars: 6000, context_turns: 4, context_chars: 400,
  price_in_per_mtok: 0.042, small_p: 0.6, min_confidence: 0.5, strong_p: 0.35, opener_p: 0.7, turn_checks: true };
if (args.set) {
  await runSet();
  process.exit(0);
}
if (!args.db) fail("--db <copy.db> is required");
const dbPath = resolve(args.db!);
// the live file (./.commons/commons.db or ~/.commons/commons.db): never read it while serve writes it
if (dbPath.toLowerCase().endsWith(`${sep}.commons${sep}commons.db`)) fail(`${args.db} is the live database: use a copy`);
if (!/^\d{4}-\d{2}-\d{2}$/.test(args.since!)) fail("--since must be YYYY-MM-DD");

const config = args.config ? loadConfig(args.config, process.env, { allowMissingKeys: true }) : undefined;
if (config && dbPath.toLowerCase() === resolve(config.data_dir, "commons.db").toLowerCase()) fail(`${args.db} is the live database: use a copy`);
const fromConfig = config?.routing.jev;
const key = fromConfig?.key || process.env.TYPESAFE_API_KEY;
if (!key) fail("no Jev key: set routing.jev.key in --config, or TYPESAFE_API_KEY");
const cfg: JevConfig = { ...DEFAULTS, ...fromConfig, key: key! };

const db = new DatabaseSync(dbPath, { readOnly: true });
const chats = db
  .prepare("select conversation_id id from route_decisions where rung is not null group by conversation_id having min(at) >= ? order by min(at)")
  .all(`${args.since}T00:00:00.000Z`) as { id: string }[];
const firstDecision = db.prepare("select family, rung from route_decisions where conversation_id = ? and rung is not null order by at, rowid limit 1");
const spend = db.prepare("select coalesce(sum(cost_usd), 0) usd from requests where conversation_id = ? and origin = 'client'");
const requests = db.prepare("select request_json, coalesce(usage_input, 0) + coalesce(cache_read, 0) + coalesce(cache_write, 0) context from requests where conversation_id = ? and origin = 'client' and purpose is null order by seq");

// the family question with its options in reverse order (--permute): a fetch that rewrites the request body
const reversed: typeof fetch = (url, init) => {
  const body = JSON.parse(String(init!.body));
  const c = body.questions.family.criteria;
  body.questions.family.criteria = Object.fromEntries(Object.entries(c).reverse());
  return fetch(url, { ...init, body: JSON.stringify(body) });
};

const stats = { calls: 0, failures: 0, ms: [] as number[], cost: 0 };
const judge = async (body: Record<string, unknown>, first: boolean, f: typeof fetch = fetch): Promise<JevResult> => {
  const r = await jevJudge(cfg, jevState(body, cfg, first), first, f);
  stats.calls++;
  stats.ms.push(r.ms);
  if (r.ok) stats.cost += r.answer.costUsd;
  else stats.failures++;
  return r;
};

const shift = new Map<string, { n: number; usd: number }>();
const counts = { chats: 0, badjson: 0, noTurn: 0, firstFailed: 0, openers: 0, rebinds: 0, upgrades: 0, shadowDown: 0, permuteAsked: 0, permuteAgree: 0 };
const upgradeContext: number[] = [];
const shown: string[] = [];

for (const { id } of chats) {
  counts.chats++;
  // person turns: the newest user text changes across the chat's client requests
  const turns: { body: Record<string, unknown>; text: string; context: number }[] = [];
  for (const r of requests.all(id) as { request_json: string | null; context: number }[]) {
    if (!r.request_json) continue;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(r.request_json);
    } catch {
      counts.badjson++; // e.g. a body the trajectory masker broke (spec §10.6)
      continue;
    }
    const text = routeText(body).text;
    if (text && text !== turns.at(-1)?.text) turns.push({ body, text, context: r.context });
  }
  if (!turns.length) {
    counts.noTurn++;
    continue;
  }
  const stored = firstDecision.get(id) as { family: string; rung: number };
  const first = await judge(turns[0]!.body, true);
  if (!first.ok) {
    counts.firstFailed++;
    continue;
  }
  if (args.permute) {
    const p = await judge(turns[0]!.body, true, reversed);
    if (p.ok) {
      counts.permuteAsked++;
      if (p.answer.family === first.answer.family) counts.permuteAgree++;
    }
  }
  // spec §5.2–§5.3 (signals and pools are not simulated: the policy's rung only)
  let provisional = first.answer.opener >= cfg.opener_p;
  let rung = provisional ? 1 : jevRung(first.answer, cfg).rung;
  let upgraded = false;
  if (provisional) counts.openers++;
  for (const t of args.turns ? turns.slice(1) : []) {
    if (provisional) {
      const r = await judge(t.body, true);
      // a failed call continues here because the script simulates no signals or rules (the code takes the bound path since the Stage 3 fix)
      if (!r.ok || r.answer.opener >= cfg.opener_p) continue;
      provisional = false;
      rung = jevRung(r.answer, cfg).rung;
      counts.rebinds++;
    } else if (!upgraded) {
      const r = await judge(t.body, false);
      if (!r.ok) continue;
      const to = jevRung(r.answer, cfg).rung;
      if (to > rung) {
        rung = to;
        upgraded = true;
        counts.upgrades++;
        upgradeContext.push(t.context);
      } else if (to < rung) counts.shadowDown++;
    }
  }
  const simFirst = provisional && !args.turns ? 1 : rung; // with --turns, the rung after any rebind and upgrade
  const k = `${stored.rung} → ${simFirst}`;
  const s = shift.get(k) ?? { n: 0, usd: 0 };
  s.n++;
  s.usd += (spend.get(id) as { usd: number }).usd;
  shift.set(k, s);
  if (args.show && stored.rung !== simFirst) shown.push(`${k}  ${turns[0]!.text.replace(/\s+/g, " ").slice(0, 60)}`);
}

const usd = (x: number) => `$${x.toFixed(x < 0.01 ? 5 : 2)}`;
const mean = stats.ms.length ? Math.round(stats.ms.reduce((a, b) => a + b, 0) / stats.ms.length) : 0;
console.log(`chats ${counts.chats} since ${args.since} (prompt as in src/routing/jev.ts; ${args.turns ? "every turn" : "first messages only"})`);
console.log(`skipped: bad JSON bodies ${counts.badjson}, chats with no person turn ${counts.noTurn}, first call failed ${counts.firstFailed}`);
console.log(`\nstored first rung → simulated rung${args.turns ? " (after rebind / upgrade)" : ""}`);
for (const [k, v] of [...shift].sort()) console.log(`  ${k}  chats ${String(v.n).padStart(3)}  actual spend ${usd(v.usd)}`);
console.log(`\nopeners ${counts.openers}  provisional rebinds ${counts.rebinds}  upgrades ${counts.upgrades}  shadow downs ${counts.shadowDown}`);
if (upgradeContext.length) console.log(`context tokens at each upgrade: ${upgradeContext.join(", ")}`);
console.log(`Jev calls ${stats.calls}  failures ${stats.failures}  mean ${mean} ms  max ${stats.ms.length ? Math.max(...stats.ms) : 0} ms  cost ${usd(stats.cost)}`);
if (args.permute) console.log(`family agreement with the options reversed: ${counts.permuteAgree}/${counts.permuteAsked}`);
if (shown.length) console.log(`\nchanged first decisions (first 60 characters):\n${shown.map((s) => `  ${s}`).join("\n")}`);

/** --set mode (prompt versions spec §4.3): every labeled item of the split through one or two versions, first-message policy only. */
async function runSet(): Promise<void> {
  const setDir = args.set!;
  const versions = [args.version, args.compare].filter((v): v is string => !!v);
  if (!versions.length) fail("--version jev:vN or ladder:vN is required");
  for (const v of versions) {
    const [kind, id] = v.split(":");
    if (!((kind === "jev" && id! in JEV_VERSIONS) || (kind === "ladder" && id! in LADDER_VERSIONS))) fail(`unknown version ${v}: use jev:<id> or ladder:<id> from src/core/route-prompts.ts`);
  }
  if (args.split && args.split !== "tune" && args.split !== "hold") fail("--split must be tune or hold");
  for (const p of ["items.jsonl", "labels.csv"]) if (!existsSync(join(setDir, p))) fail(`${join(setDir, p)} not found: build and label the set first (scripts/route-set.ts)`);
  const items = new Map(readFileSync(join(setDir, "items.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { const x = JSON.parse(l) as SetItem; return [x.id, x]; }));
  const labels = readLabels(readFileSync(join(setDir, "labels.csv"), "utf8")).filter((l) => items.has(l.id) && (!args.split || splitOf(l.id) === args.split));
  const config = args.config ? loadConfig(args.config, process.env, { allowMissingKeys: true }) : undefined;
  const needJev = versions.some((v) => v.startsWith("jev:"));
  const key = config?.routing.jev?.key || process.env.TYPESAFE_API_KEY;
  if (needJev && !key) fail("no Jev key: set routing.jev.key in --config, or TYPESAFE_API_KEY");
  const cfg: JevConfig = { ...DEFAULTS, ...config?.routing.jev, key: key ?? "" };
  let own: OwnCallDeps | undefined;
  if (versions.some((v) => v.startsWith("ladder:"))) {
    if (!config) fail("--config commons.yaml is required for a ladder version (the classifier model and its provider key)");
    const store = new RecordStore(openDb(join(setDir, "calls.db")), { trajectoriesDir: join(setDir, "trajectories"), storeBodies: "full", maskSecrets: true, ownSecrets: ownSecrets(config!) });
    own = { catalog: new Catalog(config!), store, conversationId: COMMONS_CONVERSATION, log: (e) => console.error(e.code) };
  }
  const runs: EvalRow[][] = [];
  let usd = 0;
  for (const v of versions) {
    const [kind, id] = v.split(":") as ["jev" | "ladder", string];
    const rows: EvalRow[] = [];
    for (const label of labels) {
      const item = items.get(label.id)!;
      const body = { messages: [{ role: "user", content: item.text }] };
      if (kind === "jev") {
        const r = await jevJudge(cfg, { ...jevState(body, cfg, true), has_attached_document: item.hasDocument }, true, fetch, id);
        if (!r.ok) { rows.push({ id: label.id, label, got: { failed: r.error } }); continue; }
        usd += r.answer.costUsd;
        // production first-message policy (smart-route): an opener binds chat/1, else Jev's family at jevRung's rung
        const opener = r.answer.opener >= cfg.opener_p;
        rows.push({ id: label.id, label, got: { family: opener ? "chat" : r.answer.family, score: r.answer.score, confidence: r.answer.confidence, rung: opener ? 1 : jevRung(r.answer, cfg).rung } });
      } else {
        const c = await classifyLadder(own!, config!.routing, item.text, id);
        if (!c) { rows.push({ id: label.id, label, got: { failed: "ladder.unreadable" } }); continue; }
        rows.push({ id: label.id, label, got: { family: c.family, score: c.score, confidence: c.confidence, rung: rungOf(c.family, c.score, c.confidence, config!.routing.min_confidence ?? 0.7) } });
      }
    }
    runs.push(rows);
    const date = new Date().toISOString().slice(0, 10);
    mkdirSync(join(setDir, "runs"), { recursive: true });
    writeFileSync(join(setDir, "runs", `${v.replace(":", "-")}-${args.split ?? "all"}-${date}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(formatMetrics(`${v} ${args.split ?? "all"}`, scoreRun(rows)));
  }
  if (runs.length === 2) {
    const { flips } = compareRuns(runs[0]!, runs[1]!);
    console.log(`flips ${versions[0]} → ${versions[1]}: ${flips.length}`);
    for (const f of flips) console.log(`  ${f.id}  label ${f.label}  ${f.a} → ${f.b}`);
  }
  console.log(`rows ${labels.length}; Jev cost $${usd.toFixed(5)} (LADDER calls are priced in ${join(setDir, "calls.db")})`);
}
