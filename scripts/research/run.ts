/**
 * The research golden set against the app chat, in its own `serve` on a temporary data dir. PAID with --yes: ask the user first.
 * Usage and files: evals/research/AGENTS.md.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { parse, stringify } from "yaml";
import { readEvents } from "../../ui/lib/chat/sse.js";
import { createFixtureServer } from "./fixture-server.ts";
import { score, totalUsd, type Question, type Result } from "./score.ts";
import { blind, compare, unblind } from "./compare.ts";

export async function runAll(o: {
  questions: Question[]; runs: number; capUsd: number; done: Result[];
  ask(q: Question, run: number): Promise<Result>; save(r: Result): void;
}): Promise<{ spent: number; left: string[]; stopped: string | null }> {
  const have = new Set(o.done.filter((r) => !r.error).map((r) => `${r.id}:${r.run}`));
  const todo = Array.from({ length: o.runs }, (_, i) => i + 1).flatMap((run) => o.questions.map((q) => ({ q, run }))).filter((t) => !have.has(`${t.q.id}:${t.run}`));
  let spent = o.done.reduce((s, r) => s + totalUsd(r), 0);
  let failures = 0;
  let stopped: string | null = null;
  let next = 0;
  while (next < todo.length && !stopped) {
    if (spent >= o.capUsd) {
      stopped = `spend cap ${o.capUsd} USD reached`;
      break;
    }
    const { q, run } = todo[next++]!;
    const r = await o.ask(q, run);
    o.save(r);
    spent += totalUsd(r);
    failures = r.error ? failures + 1 : 0;
    if (!r.error && r.cost_usd === null) stopped = "a reply has no price, so the cap cannot hold";
    else if (failures >= 3) stopped = `3 errors in a row, the last: ${r.error}`;
  }
  return { spent, left: todo.slice(next).map((t) => `${t.q.id}:${t.run}`), stopped };
}

/** The questions named by --ids, in that order; all of them without it. */
export function pick(questions: Question[], ids: string | undefined): Question[] {
  if (ids === undefined) return questions;
  return ids.split(",").map((id) => {
    const q = questions.find((x) => x.id === id.trim());
    if (!q) throw new Error(`--ids: no question ${id.trim()}`);
    return q;
  });
}

/** What the rows after `since` cost: a reply that failed has no `commons.done`, and was still billed. Read before the temporary folder goes. */
export function spentSince(dbFile: string, since: number) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const row = db.prepare("select sum(cost_usd) as usd, max(rowid) as last from requests where rowid > ?").get(since) as { usd: number | null; last: number | null };
    return { last: row.last ?? since, usd: row.usd };
  } finally {
    db.close();
  }
}

/** The `tools.research` events after row `since`: the stats of the reply just made (replies run one at a time) and their Jev cost. Read before the temporary folder goes. */
export function researchEvents(dbFile: string, since: number) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const rows = db.prepare("select rowid as row, json from events where code = 'tools.research' and rowid > ? order by rowid").all(since) as { row: number; json: string }[];
    const research = rows.map((x) => JSON.parse(x.json) as Record<string, unknown>);
    return { last: rows.at(-1)?.row ?? since, research, jev_usd: research.reduce((s, x) => s + (Number(x.usd) || 0), 0) };
  } finally {
    db.close();
  }
}

/** The user's config, cut down to a throwaway gateway: its own data dir and port, no memory, no backups, web tools only. */
export function evalConfig(path: string, o: { dataDir: string; port: number; extractUrl: string; capUsd: number; research: boolean }): string {
  const c = parse(readFileSync(path, "utf8")) as Record<string, any>;
  c.port = o.port;
  c.data_dir = o.dataDir;
  c.memory = { ...c.memory, enabled: false };
  c.backup = {}; // the real backup dir must never receive (or rotate for) a throwaway database
  delete c.guardrails;
  if (o.research && !c.routing?.jev) throw new Error("--research needs routing.jev in the config");
  c.tools = { web: { ...c.tools?.web, enabled: true, extract_url: o.extractUrl, research: { enabled: o.research } } };
  c.spend = { warn_usd: o.capUsd, hard_usd: o.capUsd, conversation_warn_usd: o.capUsd };
  return stringify(c);
}

async function startGateway(configPath: string, port: number, dataDir: string) {
  const child = spawn(process.execPath, ["src/cli.ts", "serve", "--config", configPath, "--port", String(port)], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ok, no) => {
    let out = "";
    child.stdout.on("data", (d) => (out += d).includes("commons listening") && ok());
    child.on("exit", (code) => no(new Error(`serve exited with ${code}`)));
  });
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/_commons/?t=${readFileSync(join(dataDir, "dashboard.token"), "utf8").trim()}`, { redirect: "manual" });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`no dashboard session (HTTP ${login.status})`);
  return { child, origin, headers: { cookie, origin, "content-type": "application/json" } };
}

export async function askApp(gw: { origin: string; headers: Record<string, string> }, model: string, stamp: string, q: Question, run: number): Promise<Result> {
  const r: Result = { id: q.id, run, answer: "", sources: [], tools: [], ms: 0, cost_usd: null, error: null };
  const t0 = performance.now();
  const chatId = `eval-${stamp}-${q.id}-${run}`;
  try {
    const res = await fetch(`${gw.origin}/_commons/api/v1/chat`, {
      method: "POST", headers: gw.headers, signal: AbortSignal.timeout(600_000),
      body: JSON.stringify({ chat_id: chatId, model, parent_id: null, parts: [{ type: "text", text: q.question }], tools: ["search_web", "fetch_url", "create_tasks"] }),
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    let done = false;
    for await (const { event, data } of readEvents(res.body)) {
      if (data === "[DONE]") continue;
      const d = JSON.parse(data);
      // nobody is here to approve: deny at once, or the reply waits until its time runs out (2026-12-31)
      if (event === "commons.ask") {
        await fetch(`${gw.origin}/_commons/api/v1/chat/answer`, { method: "POST", headers: gw.headers, body: JSON.stringify({ chat_id: chatId, ask_id: d.id, text: "deny" }) });
      } else if (event === "commons.tool" && d.status !== "running") {
        r.tools.push(d.name);
        r.sources.push(...(d.sources ?? []));
      } else if (event === "commons.done") {
        done = true;
        r.cost_usd = d.cost_usd;
        r.model = d.served_model;
        if (d.error) r.error = `${d.error.code} ${d.error.message ?? ""}`.trim();
      } else if (!event) r.answer += d.choices?.[0]?.delta?.content ?? "";
    }
    if (!done) r.error = "the stream ended without commons.done";
  } catch (e) {
    r.error = e instanceof Error ? e.message : String(e);
  }
  r.ms = Math.round(performance.now() - t0);
  return r;
}

const readJson = <T>(path: string, otherwise: T): T => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : otherwise);

async function main(): Promise<void> {
  const { values: f, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      research: { type: "boolean", default: false }, ids: { type: "string" }, compare: { type: "boolean", default: false }, blind: { type: "boolean", default: false },
      model: { type: "string" }, config: { type: "string", default: "commons.yaml" }, port: { type: "string", default: "4099" },
      cap: { type: "string", default: "10" }, runs: { type: "string", default: "3" }, out: { type: "string" },
      yes: { type: "boolean", default: false }, check: { type: "boolean", default: false }, score: { type: "string" },
    },
  });
  const questions = parse(readFileSync("evals/research/questions.yaml", "utf8")) as Question[];
  if (f.compare || f.blind) {
    const [a, b] = positionals;
    if (!a || !b) throw new Error("give two results files: <a.json> <b.json>");
    const [ra, rb] = [a, b].map((p) => {
      if (!existsSync(p)) throw new Error(`no such file: ${p}`);
      return readJson<Result[]>(p, []);
    }) as [Result[], Result[]];
    const stem = `${a.replace(/\.json$/, "")}.vs.${basename(b, ".json")}.blind`;
    if (f.blind) {
      // never over a sheet that may hold hand judgments
      if (existsSync(`${stem}.json`)) throw new Error(`${stem}.json exists: delete it to make a new sheet`);
      const made = blind(questions, ra, rb);
      writeFileSync(`${stem}.md`, made.sheet);
      writeFileSync(`${stem}.json`, JSON.stringify(made.judgments, null, 2));
      writeFileSync(`${stem}.key.json`, JSON.stringify(made.key, null, 2));
      console.log(`read ${stem}.md, fill ${stem}.json; do not open ${stem}.key.json`);
      return;
    }
    const sheet = existsSync(`${stem}.json`) ? unblind(readJson(`${stem}.key.json`, {}), readJson(`${stem}.json`, {})) : null;
    const judgments = (p: string) => readJson(p.replace(/\.json$/, ".judged.json"), {});
    console.log(JSON.stringify(compare(questions, { results: ra, judgments: sheet?.a ?? judgments(a) }, { results: rb, judgments: sheet?.b ?? judgments(b) }), null, 2));
    return;
  }
  if (f.score) {
    const results = readJson<Result[]>(f.score, []);
    console.log(JSON.stringify(score(questions, results, readJson(f.score.replace(/\.json$/, ".judged.json"), {})), null, 2));
    return;
  }
  const [capUsd, runs, port] = [Number(f.cap), Number(f.runs), Number(f.port)];
  if (!(capUsd > 0) || !(runs >= 1) || !(port > 0)) throw new Error("--cap, --runs and --port are positive numbers");
  const asked = pick(questions, f.ids);
  if (!f.check && (!f.yes || !f.model)) {
    console.log(`${asked.length} questions x ${runs} runs = ${asked.length * runs} paid replies, research ${f.research ? "on" : "off"}, cap ${capUsd} USD. To run: --model <id> --yes`);
    return;
  }
  const web = (parse(readFileSync(f.config, "utf8")) as Record<string, any>).tools?.web ?? {};
  const real: string = web.extract_url ?? "http://127.0.0.1:8889";
  // before any paid reply: with a service down every search fails and is still billed
  if (!f.check)
    for (const url of [web.searxng_url ?? "http://127.0.0.1:8888", real])
      await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => {
        throw new Error(`${url} is not answering: start searxng and extract first`);
      });
  const dir = mkdtempSync(join(tmpdir(), "commons-research-"));
  const dataDir = join(dir, "data");
  const fixture = createFixtureServer(real);
  await new Promise<void>((ok) => fixture.listen(0, "127.0.0.1", ok));
  let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    const configPath = join(dir, "commons.yaml");
    writeFileSync(configPath, evalConfig(f.config, { dataDir, port, capUsd, research: f.research, extractUrl: `http://127.0.0.1:${(fixture.address() as AddressInfo).port}` }));
    gw = await startGateway(configPath, port, dataDir);
    const session = gw;
    if (f.check) {
      const { tools } = (await (await fetch(`${session.origin}/_commons/api/v1/chat/tools`, { headers: session.headers })).json()) as { tools: { name: string }[] };
      console.log(`gateway up, session ok, tools: ${tools.map((t) => t.name).join(", ")}`);
      return;
    }
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const out = f.out ?? `evals/research/results/${stamp}.json`;
    mkdirSync(dirname(out), { recursive: true });
    const results = readJson<Result[]>(out, []);
    let seen = 0;
    let billed = 0;
    const end = await runAll({
      questions: asked, runs, capUsd, done: results,
      ask: async (q, run) => {
        const r = await askApp(session, f.model!, stamp, q, run);
        const { last, ...spent } = researchEvents(join(dataDir, "commons.db"), seen);
        seen = last;
        const rows = spentSince(join(dataDir, "commons.db"), billed);
        billed = rows.last;
        return { ...r, ...spent, cost_usd: r.cost_usd ?? rows.usd };
      },
      save: (r) => {
        results.push(r);
        writeFileSync(out, JSON.stringify(results, null, 2));
        console.log(`${r.id}:${r.run} ${r.model ?? "?"} ${(r.ms / 1000).toFixed(0)}s ${r.cost_usd ?? "?"} USD + Jev ${(r.jev_usd ?? 0).toFixed(5)} ${r.error ?? "ok"}`);
      },
    });
    console.log(`${out}: spent ${end.spent.toFixed(3)} USD${end.stopped ? `; stopped: ${end.stopped}; left: ${end.left.join(" ")}` : ""}`);
  } finally {
    gw?.child.kill();
    fixture.close();
    const child = gw?.child;
    if (child) await new Promise((ok) => (child.exitCode !== null || child.signalCode !== null ? ok(null) : child.once("exit", ok)));
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      console.log(`temporary folder left behind: ${dir}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
