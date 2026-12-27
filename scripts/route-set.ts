// Prompt versions plan Task 4: builds and labels the local routing test set (spec §4.2). Docs: docs/routing-prompts/AGENTS.md.
//   node scripts/route-set.ts build --db <copy.db> [--since YYYY-MM-DD] [--out .commons/route-set]
//   node scripts/route-set.ts label --model <name> [--set .commons/route-set] [--config commons.yaml]   (PAID: ask the user first)
// build: the first person message of every commons-auto chat (spec §4.2; not only ladder-decided ones), plus fixtures/route-traps.json, into items.jsonl.
// label: one call per item to --model (own calls recorded in <set>/calls.db, not the live db), into labels.csv for the user to correct.
// Prints counts and cost only, never message text. The set holds real messages: it stays local (.commons/ is gitignored).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Catalog } from "../src/models/catalog.ts";
import { routeText } from "../src/routing/classify.ts";
import { loadConfig } from "../src/core/config.ts";
import { openDb } from "../src/store/db.ts";
import { complete, COMMONS_CONVERSATION, type OwnCallDeps } from "../src/models/llm.ts";
import { ownSecrets } from "../src/gateway/profiles.ts";
import { RecordStore } from "../src/store/record.ts";
import { LABEL_SYSTEM, writeLabels, type Label, type SetItem } from "../src/measure/route-set.ts";

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { db: { type: "string" }, since: { type: "string", default: "1970-01-01" }, out: { type: "string", default: ".commons/route-set" }, set: { type: "string", default: ".commons/route-set" }, model: { type: "string" }, config: { type: "string", default: "commons.yaml" } },
});
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};
const command = positionals[0];

if (command === "build") {
  if (!args.db) fail("--db <copy.db> is required");
  const dbPath = resolve(args.db!);
  if (dbPath.toLowerCase().endsWith(`${sep}.commons${sep}commons.db`)) fail(`${args.db} is the live database: use a copy`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.since!)) fail("--since must be YYYY-MM-DD");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const chats = db
    .prepare("select conversation_id id from requests where requested_model = 'commons-auto' and origin = 'client' and purpose is null group by conversation_id having min(at) >= ? order by min(at)")
    .all(`${args.since}T00:00:00.000Z`) as { id: string }[];
  const firstBody = db.prepare("select request_json from requests where conversation_id = ? and origin = 'client' and request_json is not null order by at, rowid limit 1");
  const items: SetItem[] = [];
  const skipped = { noBody: 0, badJson: 0, empty: 0, duplicate: 0 };
  const seen = new Set<string>(); // one row per distinct message: a repeated opener would weigh several times
  for (const { id } of chats) {
    const row = firstBody.get(id) as { request_json: string } | undefined;
    if (!row) { skipped.noBody++; continue; }
    let body: Record<string, unknown>;
    try { body = JSON.parse(row.request_json); } catch { skipped.badJson++; continue; }
    const { text, hasDocument } = routeText(body);
    if (!text.trim()) { skipped.empty++; continue; }
    const key = text.replace(/s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) { skipped.duplicate++; continue; }
    seen.add(key);
    items.push({ id: `db:${id}`, text, hasDocument, source: "db" });
  }
  const traps = JSON.parse(readFileSync(new URL("../fixtures/route-traps.json", import.meta.url), "utf8")) as { text: string; why: string }[];
  traps.forEach((t, i) => items.push({ id: `trap:${i + 1}`, text: t.text, hasDocument: false, source: "trap" }));
  mkdirSync(args.out!, { recursive: true });
  writeFileSync(join(args.out!, "items.jsonl"), items.map((x) => JSON.stringify(x)).join("\n") + "\n");
  console.log(`items ${items.length} (db ${items.length - traps.length}, traps ${traps.length}); skipped: no body ${skipped.noBody}, bad JSON ${skipped.badJson}, empty text ${skipped.empty}, duplicate text ${skipped.duplicate}`);
} else if (command === "label") {
  if (!args.model) fail("--model <name> is required (the labeling model; paid)");
  const itemsPath = join(args.set!, "items.jsonl");
  if (!existsSync(itemsPath)) fail(`${itemsPath} not found: run build first`);
  const config = loadConfig(args.config!);
  const items = readFileSync(itemsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as SetItem);
  const db = openDb(join(args.set!, "calls.db")); // scratch: the labeling calls are recorded here, never in the live db
  const store = new RecordStore(db, { trajectoriesDir: join(args.set!, "trajectories"), storeBodies: "full", maskSecrets: true, ownSecrets: ownSecrets(config) });
  const own: OwnCallDeps = { catalog: new Catalog(config), store, conversationId: COMMONS_CONVERSATION, log: (e) => console.error(e.code) };
  const rows: { item: SetItem; proposed: Label }[] = [];
  let usd = 0, failed = 0;
  for (const item of items) {
    const r = await complete(own, { model: args.model!, system: LABEL_SYSTEM, user: item.text, maxTokens: 200, purpose: "route_judge", timeoutMs: 60_000 }).catch(() => null);
    usd += r?.costUsd ?? 0;
    const m = r && /\{[\s\S]*\}/.exec(r.text);
    let j: { family?: string; complexity?: number; reason?: string } = {};
    try { j = m ? JSON.parse(m[0]) : {}; } catch { /* left blank for the user */ }
    const ok = ["chat", "code", "deep", "unclear"].includes(j.family ?? "") && Number.isInteger(j.complexity) && j.complexity! >= 1 && j.complexity! <= 5;
    if (!ok) failed++;
    // an unreadable proposal is prefilled chat/3 and marked, so the user cannot miss it
    rows.push({ item, proposed: ok ? { id: item.id, family: j.family as Label["family"], complexity: j.complexity as Label["complexity"], note: j.reason ?? "" } : { id: item.id, family: "chat", complexity: 3, note: "NO PROPOSAL: label by hand" } });
  }
  writeFileSync(join(args.set!, "labels.csv"), writeLabels(rows));
  console.log(`labeled ${rows.length} with ${args.model}; no proposal ${failed}; cost $${usd.toFixed(4)}. Next: correct family/complexity in ${join(args.set!, "labels.csv")}`);
} else {
  fail("usage: route-set.ts build --db <copy.db> | label --model <name>");
}
