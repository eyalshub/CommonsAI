// node scripts/demo.ts: the real server and dashboard on invented data against the mock provider (free, offline, in a temp folder;
// never the user's commons.yaml, .env or data). --capture re-records assets/demo.gif and assets/screenshots/ (needs Chrome and ffmpeg).
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCommons } from "../test/helpers/mock-upstream.ts";
import type { MemoryInput } from "../src/memory/store.ts";

const root = resolve(import.meta.dirname, "..");
const ASK = "Plan the release checklist for our service.";
const ASK2 = "Which database do we use, and when do we deploy?";

const ANSWERS: [RegExp, string][] = [
  [/release checklist/i, "## Release checklist\n\n1. Run the test suite and the type check.\n2. Take a database backup and verify it restores.\n3. Deploy to staging and smoke-test sign-in and billing.\n4. Deploy on Tuesday morning and watch the error rate for an hour.\n\n**Rollback:** redeploy the previous tag; migrations are additive, so no data step is needed."],
  [/which database/i, "You use **PostgreSQL 16**, and you deploy on **Tuesdays**, never on Fridays."],
  [/flaky/i, "The test reads the clock twice and the two reads can fall in different seconds. Pass one `now` into the function and assert against it."],
  [/pagination/i, "Use keyset pagination on `(created_at, id)`: it stays fast on deep pages and does not skip rows when new ones arrive."],
  [/docker/i, "Copy `package.json` and the lock file first and run `npm ci` before the sources, so the dependency layer stays cached."],
  [/index/i, "Add a composite index on `(account_id, created_at desc)`; it serves both the filter and the sort."],
  [/retry/i, "Retry only idempotent calls, with jittered backoff and a cap of three attempts."],
];

const MEMORIES: MemoryInput[] = [
  { kind: "fact", title: "Database is PostgreSQL 16", content: "The service database is PostgreSQL 16.", project: "personal" },
  { kind: "preference", title: "Deploy on Tuesdays", content: "We deploy on Tuesdays and never deploy on Fridays.", project: "personal" },
  { kind: "constraint", title: "Migrations are additive", content: "Database migrations must be additive so a rollback needs no data step.", project: "shop-api" },
  { kind: "preference", title: "Tests use vitest", content: "Write tests with vitest, one file per module.", project: "shop-api" },
  { kind: "procedure", title: "Release steps", content: "Tag, build, deploy to staging, smoke-test, then production.", project: "shop-api" },
];

const lastText = (body: any): string => {
  const m = body.messages?.findLast?.((x: any) => x.role === "user");
  return typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join(" ");
};

const app = await startCommons([{ response: { status: 200, content: [{ type: "text", text: "Done." }], stopReason: "end_turn", usage: {} } } as any], {
  uiDir: join(root, "ui"),
  aliases: { "commons-auto": { pick: "code" } },
  memory: { enabled: true },
  clients: { app: { mode: "chat", project: "personal", side_models: [], session_header: "x-commons-chat-id" } },
  reply: (body) => {
    const hit = ANSWERS.find(([re]) => re.test(lastText(body)));
    return { content: [{ type: "text", text: hit?.[1] ?? "Done." }], delayMs: 900 };
  },
});

app.config.spend = { warn_usd: 1, hard_usd: 3 };
for (const m of MEMORIES) app.memories.insert(m, null, "active", null, "dashboard");

// agent traffic: a coding agent's long system prompt and growing history, so cost and cache share have something to show
const SYSTEM = "You are a coding agent working in the shop-api repository. ".repeat(600);
const AGENT = ["Why is the date test flaky?", "Add pagination to the orders endpoint.", "Speed up the Docker build.", "Which index fixes the slow account query?", "Add retry to the payment client."];
for (const [n, first] of AGENT.entries()) {
  const messages: unknown[] = [];
  for (const text of [first, "Show me the change.", "Now add a test."].slice(0, 2 + (n % 2))) {
    messages.push({ role: "user", content: text });
    const res = await fetch(`${app.base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "demo", "anthropic-version": "2023-06-01", "x-commons-project": "shop-api" },
      body: JSON.stringify({ model: n % 3 === 2 ? "claude-haiku-4-5" : "commons-auto", max_tokens: 1024, system: `${first} ${SYSTEM}`, messages }),
    });
    const reply: any = await res.json();
    if (!res.ok) throw new Error(`seed request failed: ${res.status} ${JSON.stringify(reply)}`);
    messages.push({ role: "assistant", content: reply.content });
  }
}
// spread the conversations over the last week so the charts are not one bar
const convs = app.db.prepare("select id from conversations order by first_at").all() as { id: string }[];
for (const [i, c] of convs.entries()) {
  const back = `-${convs.length - i} days`;
  app.db.prepare("update requests set at = strftime('%Y-%m-%dT%H:%M:%fZ', at, ?) where conversation_id = ?").run(back, c.id);
  app.db.prepare("update conversations set first_at = strftime('%Y-%m-%dT%H:%M:%fZ', first_at, ?), last_at = strftime('%Y-%m-%dT%H:%M:%fZ', last_at, ?) where id = ?").run(back, back, c.id);
}

const link = () => `${app.base}/_commons/?t=${app.dashboard!.oneTimeToken()}`;

if (!process.argv.includes("--capture")) {
  console.log(`demo dashboard (invented data, Ctrl+C to stop): ${link()}`);
} else {
  await capture();
  await app.close();
}

async function capture() {
  const W = 1280;
  const H = 800;
  const work = mkdtempSync(join(tmpdir(), "commons-demo-"));
  const chromePath = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "chrome")}`, "--hide-scrollbars", "--no-first-run", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const port = await new Promise<string>((ok, no) => {
      chrome.on("error", no);
      chrome.stderr!.on("data", (d) => {
        const m = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(String(d));
        if (m) ok(m[1]!);
      });
    });
    const tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const ws = new WebSocket(tabs.find((t) => t.type === "page")!.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pending = new Map<number, (v: any) => void>();
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      pending.get(m.id)?.(m);
    };
    const send = async (method: string, params: object = {}): Promise<any> => {
      const n = ++id;
      const m: any = await new Promise((ok) => {
        pending.set(n, ok);
        ws.send(JSON.stringify({ id: n, method, params }));
      });
      pending.delete(n);
      if (m.error) throw new Error(`${method}: ${m.error.message}`);
      return m.result;
    };
    const js = async (expression: string) => (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })).result.value;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const until = async (expression: string) => {
      for (let i = 0; i < 100; i++) {
        if (await js(expression)) return;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${expression}`);
    };
    const png = async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64");

    const frames: { file: string; seconds: number }[] = [];
    const frame = async (seconds: number) => {
      const file = join(work, `f${String(frames.length).padStart(3, "0")}.png`);
      writeFileSync(file, await png());
      frames.push({ file, seconds });
    };
    const go = async (hash: string, ready: string) => {
      await js(`location.hash = ${JSON.stringify(hash)}`);
      await until(ready);
      await sleep(700);
    };
    const shots = join(root, "assets", "screenshots");
    mkdirSync(shots, { recursive: true });
    const shot = async (name: string) => writeFileSync(join(shots, `${name}.png`), await png());

    const ask = async (text: string, answered: string) => {
      await go("#/chat?new=1", `!!document.querySelector('textarea[aria-label]') && !document.querySelector('.msg')`);
      await frame(0.8);
      for (let i = 8; i < text.length + 8; i += 8) {
        await js(`(() => { const t = document.querySelector('textarea[aria-label]'); t.value = ${JSON.stringify(text.slice(0, i))}; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await sleep(60);
        await frame(0.18);
      }
      await js(`document.querySelector('textarea[aria-label]').form.requestSubmit()`);
      await sleep(350);
      await frame(1);
      await until(`document.querySelector('.msg-reply[aria-busy="false"]')?.textContent.includes(${JSON.stringify(answered)})`);
      await sleep(800);
    };

    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await send("Emulation.setTimezoneOverride", { timezoneId: "UTC" });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("commons.lang", "en")` });
    await send("Page.navigate", { url: link() });
    await until(`!!document.querySelector('#main h1, #main textarea')`);

    await ask(ASK, "Rollback");
    await frame(4);
    await shot("chat");
    await ask(ASK2, "Tuesdays");
    await frame(4.5);
    await go("#/cost?range=7d", `!!document.querySelector('#main table')`);
    await frame(4);
    await go("#/overview?range=7d", `!!document.querySelector('#main svg')`);
    // cut above the clients table, whose note names a client this demo does not use
    await send("Emulation.setDeviceMetricsOverride", { width: W, height: 660, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await shot("overview");
    await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await go("#/memories", `document.querySelector('#main').textContent.includes('PostgreSQL')`);
    await shot("memory");
    const conv = (app.db.prepare("select conversation_id c from requests order by rowid desc limit 1").get() as { c: string }).c;
    await go(`#/conversations/${conv}`, `!!document.querySelector('#main h1')`);
    await frame(4);
    ws.close();

    const list = join(work, "frames.txt");
    const path = (f: string) => f.replaceAll("\\", "/");
    writeFileSync(list, frames.map((f) => `file '${path(f.file)}'\nduration ${f.seconds}\n`).join("") + `file '${path(frames.at(-1)!.file)}'\n`);
    const gif = join(root, "assets", "demo.gif");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-vf", "fps=10,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", "-loop", "0", gif]);
    console.log(`recorded ${frames.length} frames, ${frames.reduce((s, f) => s + f.seconds, 0).toFixed(1)} s: ${gif}`);
  } finally {
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await gone;
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
