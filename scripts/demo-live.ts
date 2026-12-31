// node scripts/demo-live.ts: records the new-user demo against REAL models (paid: a few cents, capped by spend.hard_usd 0.5).
// Two fresh Commons instances on port 4100, each in a temp folder, never the user's commons.yaml or data:
//   1. first run with no key (the setup dialog), 2. a configured one whose OpenRouter key comes from this repo's .env as $OPENROUTER_API_KEY.
// Claude Code runs with an empty CLAUDE_CONFIG_DIR and a placeholder key that Commons replaces; it works on a sample file in the temp folder.
// Writes assets/demo-live.mp4 (the whole walk, with captions) and assets/demo.gif (the chat and memory teaser). Needs Chrome, ffmpeg and claude.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defaultConfigText } from "../src/core/config.ts";
import { openChrome, sleep } from "./lib/cdp.ts";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "src", "cli.ts");
const PORT = 4100;
const BASE = `http://127.0.0.1:${PORT}`;
const W = 1280;
const H = 800;
const tmp = mkdtempSync(join(tmpdir(), "commons-live-"));
const slash = (p: string) => p.replaceAll("\\", "/");

const ASK1 = "I'm starting a new service called shop-api: Node 22, PostgreSQL 16, and we deploy on Tuesdays only. Give me a short release checklist.";
const ASK2 = "Which database does shop-api use, and which day do we deploy?";
const ASK3 = "What is the current Node.js LTS release, and when does its support end?";
const REVIEW = "Review orders.js in two sentences: the biggest problem and the fix.";
const SPACE_ASK = "Review pull requests for shop-api: one agent checks correctness and tests, one checks security. Short findings, most severe first.";

const LIVE_CONFIG = `port: ${PORT}
data_dir: ${slash(join(tmp, "live", "data"))}
providers:
  openrouter: { kind: openai, key: $OPENROUTER_API_KEY, url: https://openrouter.ai/api/v1, discover: true }
models:
  - { name: deepseek/deepseek-v4-flash, provider: openrouter, tier: fast }
  - { name: z-ai/glm-5.3,               provider: openrouter, tier: balanced, price: { in: 0.0774, out: 1.554, cache_read: 0.0765 } }   # priced here: the routing baseline is read before discovery returns
  - { name: qwen/qwen3-coder-next,      provider: openrouter, tier: code }
  - { name: mistralai/codestral-2508,   provider: openrouter, tier: code }
  - { name: qwen/qwen3-coder,           provider: openrouter, tier: code }
  - { name: deepseek/deepseek-v4-pro,   provider: openrouter, tier: deep, price: { in: 1.3, out: 2.6, cache_read: 0.1 } }
aliases:
  commons-auto: { pick: balanced }
defaults:
  openai: openrouter
memory:
  enabled: true
  quiet_minutes: 1
spend: { warn_usd: 0.25, hard_usd: 0.5 }
clients:
  app: { mode: chat, side_models: [], session_header: x-commons-chat-id }
routing:
  explore: 0
  baseline: deepseek/deepseek-v4-pro   # savings against sending every chat to the strong model
tools:
  web: { enabled: true }
`;

/** No provider key from the shell reaches an instance; the live one reads them from the repo's .env itself. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/_API_KEY$/.test(k)));

async function serve(cwd: string, config: string): Promise<ChildProcess> {
  const p = spawn(process.execPath, [cli, "serve", "--config", config], { cwd, env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  await new Promise<void>((ok, no) => {
    const timer = setTimeout(() => no(new Error(`serve did not start:\n${out}`)), 30_000);
    const read = (d: Buffer) => {
      out += d;
      if (out.includes("commons listening")) {
        clearTimeout(timer);
        ok();
      }
    };
    p.stdout!.on("data", read);
    p.stderr!.on("data", read);
    p.once("exit", (code) => no(new Error(`serve exited ${code}:\n${out}`)));
  });
  return p;
}
const stop = async (p: ChildProcess) => {
  const gone = new Promise((r) => p.once("exit", r));
  p.kill();
  await gone;
};
const link = async (cwd: string, config: string) => {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "dashboard", "--config", config], { cwd, env: cleanEnv() });
  return /http:\/\/\S+/.exec(stdout)![0];
};

// ---- the recorder: a frame as fast as Chrome gives one; `speed` below 1 fast-forwards a wait ----
type Frame = { file: string; seconds: number; teaser: boolean };
const frames: Frame[] = [];
let recording = false;
let speed = 1;
let teaser = false;

const b = await openChrome(W, H);
const { send, js, until } = b;
let loop: Promise<void> = Promise.resolve();
const startRecorder = () => {
  recording = true;
  loop = (async () => {
    let last = Date.now();
    while (recording) {
      const buf = await b.png();
      const now = Date.now();
      if (frames.length) frames.at(-1)!.seconds = ((now - last) / 1000) * frames.at(-1)!.seconds; // seconds held the speed until now
      const file = join(b.work, `f${String(frames.length).padStart(5, "0")}.png`);
      writeFileSync(file, buf);
      frames.push({ file, seconds: speed, teaser });
      last = now;
    }
    frames.at(-1)!.seconds = 1;
  })();
};
const pause = async () => {
  recording = false;
  await loop;
};
const fast = async <T>(f: () => Promise<T>, factor = 0.2): Promise<T> => {
  speed = factor;
  try {
    return await f();
  } finally {
    speed = 1;
  }
};

const caption = (text: string) =>
  js(`(() => { let c = document.getElementById("demo-cap");
    if (!c) { c = document.createElement("div"); c.id = "demo-cap"; document.body.appendChild(c);
      c.style.cssText = "position:fixed;left:50%;top:14px;transform:translateX(-50%);width:max-content;max-width:860px;padding:11px 18px;border-radius:10px;background:rgba(24,26,40,.92);color:#fff;font:500 16px/1.45 system-ui,sans-serif;z-index:99999;box-shadow:0 6px 24px rgba(0,0,0,.25);text-align:center"; }
    c.textContent = ${JSON.stringify(text)}; c.style.display = ${JSON.stringify(text ? "block" : "none")}; })()`);
const go = async (hash: string, ready: string) => {
  await js(`location.hash = ${JSON.stringify(hash)}`);
  await until(ready, 20_000);
  await sleep(600);
};
const pageReady = `!!document.querySelector('#main h1') && !document.querySelector('#main').textContent.includes('Loading')`;
const typeInto = async (selector: string, text: string) => {
  for (let i = 4; i < text.length + 4; i += 4) {
    await js(`(() => { const t = document.querySelector(${JSON.stringify(selector)}); t.value = ${JSON.stringify(text.slice(0, i))}; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(45);
  }
};
const pick = (selector: string, value: string) =>
  js(`(() => { const s = document.querySelector(${JSON.stringify(selector)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const clickText = (scope: string, text: string) =>
  js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(scope + " button, " + scope + " a")})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(text)})); if (!el) throw new Error("no button " + ${JSON.stringify(text)}); el.click(); })()`);
const replies = () => js(`document.querySelectorAll('.msg-reply[aria-busy="false"]').length`) as Promise<number>;
const ask = async (text: string, waiting: string, timeoutMs = 150_000) => {
  const before = await replies();
  await typeInto("textarea[aria-label]", text);
  await sleep(400);
  await js(`document.querySelector('textarea[aria-label]').form.requestSubmit()`);
  await sleep(1200);
  await caption(waiting);
  const done = `document.querySelectorAll('.msg-reply[aria-busy="false"]').length > ${before}`;
  const asking = `[...document.querySelectorAll('.ask-card button')].some((x) => x.textContent.trim() === 'Allow')`;
  for (let i = 0; i < 4 && !(await js(done)); i++) {
    await fast(() => until(`${done} || ${asking}`, timeoutMs));
    if (await js(asking)) {
      // the model built a page address itself: Commons asks before opening it (it may carry text from the chat)
      await caption("The model built this address itself, so Commons asks before opening it: it could carry text from the chat.");
      await sleep(4500);
      await clickText(".ask-card", "Allow");
      await caption(waiting);
    }
  }
  await until(done, 1000);
  await sleep(800);
};
/** The video shows no warning and no error: a run that meets one stops here, writes no video, and is recorded again. */
const DIRTY = /Web search failed|search_web failed|is not answering|Error upstream|Provider returned error|fell back from|over the warning threshold|Saved by routing -/;
const assertClean = async (where: string) => {
  const text = (await js(`document.querySelector('#main')?.textContent ?? ''`)) as string;
  const hit = DIRTY.exec(text);
  const badge = (await js(`document.querySelector('a[href="#/errors"]')?.getAttribute('aria-label') ?? ''`)) as string;
  if (hit || /\d+ errors?/.test(badge)) throw new Error(`not clean at ${where}: ${hit?.[0] ?? badge}`);
};
const lastReply = () => js(`[...document.querySelectorAll('.msg-reply')].at(-1)?.textContent ?? ''`) as Promise<string>;

let live: ChildProcess | undefined;
try {
  // ---- 1. first run: no key ----
  const first = join(tmp, "first");
  mkdirSync(first, { recursive: true });
  const firstConfig = join(first, "commons.yaml");
  // the first-run file plus the app profile (else a yellow notice); its Ollama line stays: a file with no provider does not start
  const firstText = defaultConfigText({}).replace("port: 4000", `port: ${PORT}`).replace("data_dir: ~/.commons", "data_dir: ./data").replace("~/.commons/guardrails", "./data/guardrails");
  writeFileSync(firstConfig, `${firstText}\nclients:\n  app: { mode: chat, side_models: [], session_header: x-commons-chat-id }\n`);
  const a = await serve(first, firstConfig);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("commons.lang", "en"); localStorage.setItem("commons.theme", "light")` });
  await send("Page.navigate", { url: await link(first, firstConfig) });
  await until(`!!document.querySelector('form.setup')`, 20_000);
  await sleep(500);
  if (await js(`/No app profile|errors?\b/.test(document.body.innerText.split("\\n").slice(0, 3).join(" "))`)) throw new Error("the first-run screen shows a notice");
  startRecorder();
  await caption("A fresh install, no key yet. Commons asks for one provider key, tests it and saves it to .env on this machine.");
  await sleep(5500);
  await pause();
  await stop(a);

  // ---- 2. the configured instance: a real key, empty data ----
  const dir = join(tmp, "live");
  mkdirSync(dir, { recursive: true });
  const config = join(dir, "commons.yaml");
  writeFileSync(config, LIVE_CONFIG);
  const sample = join(tmp, "shop-api");
  mkdirSync(sample);
  writeFileSync(join(sample, "orders.js"), "// GET /orders?page=N\nexport async function listOrders(db, page) {\n  const offset = page * 50;\n  return db.query(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 50 OFFSET ${offset}`);\n}\n");
  live = await serve(root, config); // cwd = the repo, so serve reads its .env; config and data stay in the temp folder
  await send("Page.navigate", { url: await link(root, config) });
  await until(`!!document.querySelector('textarea[aria-label]')`, 20_000);
  await sleep(500);
  teaser = true;
  startRecorder();
  await caption("Key saved. Name a project, so what Commons learns stays with it.");
  await pick('select[aria-label="Project"]', "\u0000new");
  await sleep(300);
  await typeInto('input[aria-label="New project"]', "shop-api");
  await js(`document.querySelector('input[aria-label="New project"]').dispatchEvent(new FocusEvent('blur'))`); // blur() does not fire in a headless page
  await sleep(900);
  await ask(ASK1, "Commons picks a model for this chat, forwards the request, records it and prices it.");
  await assertClean("the first reply");
  await caption("Under the reply: the model, why it was picked, the cost and the time, and a link to the full record.");
  await sleep(7000);
  teaser = false;

  // ---- 3. Claude Code through the same gateway (memory is being written meanwhile) ----
  await js(`(() => { const t = document.createElement("div"); t.id = "demo-term";
    t.style.cssText = "position:fixed;inset:70px 90px 60px;background:#15171f;color:#d7dae0;border-radius:12px;padding:22px 26px;font:15px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;z-index:99998;box-shadow:0 20px 60px rgba(0,0,0,.35);overflow:hidden";
    document.body.appendChild(t); })()`);
  await caption("Coding agents use the same gateway: point Claude Code at Commons with one variable.");
  const term = (text: string) => js(`document.getElementById("demo-term").textContent += ${JSON.stringify(text)}`);
  await term("~/shop-api ");
  for (const line of ["$ export ANTHROPIC_BASE_URL=http://localhost:4100\n", "$ export ANTHROPIC_MODEL=commons-auto\n", `$ claude -p "${REVIEW}"\n`]) {
    for (let i = 0; i < line.length; i += 3) {
      await term(line.slice(i, i + 3));
      await sleep(35);
    }
    await sleep(500);
  }
  const claude = promisify(execFile)("claude", ["-p", REVIEW, "--allowedTools", "Read", "--max-turns", "4"], {
    cwd: sample,
    timeout: 180_000,
    env: { ...cleanEnv(), CLAUDE_CONFIG_DIR: join(tmp, "claude-home"), ANTHROPIC_BASE_URL: `http://localhost:${PORT}`, ANTHROPIC_API_KEY: "sk-placeholder-commons-replaces-it", ANTHROPIC_MODEL: "commons-auto", ANTHROPIC_SMALL_FAST_MODEL: "commons-auto", ANTHROPIC_CUSTOM_HEADERS: "x-commons-project: shop-api" },
  });
  const { stdout } = await fast(() => claude);
  await term(`\n${stdout.trim()}\n`);
  await sleep(6000);
  await js(`document.getElementById("demo-term").remove()`);
  await go("#/conversations", pageReady);
  await caption("Every call is recorded: the Claude Code session sits beside the chat, with its client, project and model.");
  await sleep(5500);

  // ---- 4. memory ----
  await caption("When a chat goes quiet, Commons reflects on it and keeps what you said, quoting your own words.");
  const memories = `fetch('/_commons/api/v1/memories').then((r) => r.json()).then((j) => j.items ?? j)`;
  await fast(() => until(`${memories}.then((ms) => ms.some((m) => m.state === 'active'))`, 240_000), 0.05).catch(async (e) => {
    console.error("memories:", JSON.stringify(await js(`${memories}.then((ms) => ms.map((m) => [m.title, m.state, m.project, m.reject_reason]))`)));
    console.error("conversations:", JSON.stringify(await js(`fetch('/_commons/api/v1/conversations').then((r) => r.json()).then((j) => (j.items ?? j).map((c) => [c.client, c.project, c.turns, c.reflected_through_turn ?? c.reflected]))`)));
    throw e;
  });
  await go("#/memories", `document.querySelector('#main table a') !== null`);
  teaser = true;
  await sleep(3500);
  await js(`document.querySelector('#main table a').click()`);
  await until(pageReady, 10_000);
  await sleep(4500);

  // ---- 5. a new chat answers from memory ----
  await go("#/chat?new=1", `!!document.querySelector('textarea[aria-label]') && !document.querySelector('.msg')`);
  await pick('select[aria-label="Project"]', "shop-api");
  await sleep(400);
  await ask(ASK2, "A new chat. The memory goes into the newest message, so the provider's prompt cache stays warm.");
  await assertClean("the memory reply");
  await caption("It already knows, from the earlier chat.");
  await sleep(6000);
  teaser = false;

  // ---- 6. web search ----
  const searx = (await (await fetch("http://127.0.0.1:8888/search?q=node.js+lts&format=json")).json()) as { results: unknown[] };
  if (searx.results.length < 5) throw new Error(`SearXNG gave ${searx.results.length} results: its engines are blocking, record later`);
  await go("#/chat?new=1", `!!document.querySelector('textarea[aria-label]') && !document.querySelector('.msg')`);
  await js(`(() => { const s = document.querySelector('button[aria-pressed]'); if (s && s.getAttribute('aria-pressed') === 'false') s.click(); })()`);
  await caption("Search runs on your own SearXNG. Only pages the model opened count as sources.");
  await sleep(1500);
  await ask(ASK3, "Searching and reading pages: every search and page is a recorded tool call.", 300_000);
  await assertClean("the search reply");
  await caption("Answers cite the pages they read, numbered.");
  await sleep(7000);

  // ---- 7. a space of agents ----
  await go("#/spaces", pageReady);
  await caption("Spaces: describe a team of agents, and an architect proposes the files for you to approve.");
  await clickText("#main", "New space");
  await sleep(700);
  await clickText('[role="dialog"]', "Describe it");
  await sleep(500);
  await js(`(() => { const [name, id] = document.querySelectorAll('[role="dialog"] input[type="text"], [role="dialog"] input:not([type])'); name.id = "demo-name"; id.id = "demo-id"; })()`); // labelled by <label>, not aria-label
  await typeInto("#demo-name", "Code review");
  await typeInto("#demo-id", "code-review");
  await typeInto('[role="dialog"] textarea', SPACE_ASK);
  await sleep(600);
  const createButton = `[...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.includes('Create this space'))`;
  for (let attempt = 1; ; attempt++) {
    await clickText('[role="dialog"]', "Propose a space");
    await fast(() => until(`!!${createButton}`, 90_000));
    if (!(await js(`${createButton}.disabled`))) break;
    // the check refused this proposal (a model slip such as a lead missing from agents): propose again, as a user would, off camera
    const why = await js(`[...document.querySelectorAll('[role="dialog"] [role="alert"]')].map((x) => x.textContent).join(" | ")`);
    if (attempt === 3) throw new Error(`three proposals refused, last: ${why}`);
    console.error(`proposal ${attempt} refused: ${why}`);
    await pause();
    await clickText('[role="dialog"]', "Back");
    await sleep(500);
    startRecorder();
  }
  await sleep(4000);
  await js(`document.querySelector('[role="dialog"] h2, [role="dialog"] h3')?.scrollIntoView()`);
  await js(`[...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.includes("Create this space")).scrollIntoView({ behavior: "smooth", block: "end" })`);
  await sleep(2500);
  await clickText('[role="dialog"]', "Create this space");
  await until(`location.hash.includes("spaces/code-review")`, 20_000).catch(async (e) => {
    console.error("dialog:", await js(`[...document.querySelectorAll('[role="dialog"] [role="alert"], [role="dialog"] .error')].map((x) => x.textContent).join(" | ") || "no error shown; Create disabled: " + [...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.includes("Create this space"))?.disabled`));
    throw e;
  });
  await until(pageReady, 10_000);
  await sleep(4500);

  // ---- 8. cost, routing, quality ----
  await go("#/cost?range=today", pageReady);
  await assertClean("cost");
  await caption("Every call is priced: chats, Claude Code, search and Commons's own small calls, with unknown cost shown as unknown.");
  await sleep(5500);
  await go("#/routing?range=today", pageReady);
  await assertClean("routing");
  await caption("Routing: which tier each chat got, what it cost and what it saved against the baseline model.");
  await sleep(5500);

  // ---- end card ----
  await caption("");
  // styles set through the DOM: the dashboard's CSP drops style attributes written in innerHTML
  await js(`(() => { const e = document.createElement("div");
    e.style.cssText = "position:fixed;inset:0;background:#f4f5fb;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;z-index:99999;color:#1d2033";
    for (const [text, css] of [["CommonsAI", "font:700 60px system-ui,sans-serif"], ["A local LLM gateway on your own keys", "font:400 26px system-ui,sans-serif;color:#4a4f6a"], ["Memory that keeps the cache · every call recorded and priced · routing with fallback", "font:400 19px system-ui,sans-serif;color:#4a4f6a"], ["github.com/eyalshub/CommonsAI", "font:500 20px ui-monospace,Consolas,monospace;margin-top:22px"]]) {
      const d = document.createElement("div"); d.textContent = text; d.style.cssText = css; e.appendChild(d); }
    document.body.appendChild(e); })()`);
  await sleep(4500);
  await pause();

  // ---- encode ----
  const list = (fs: Frame[], name: string) => {
    const f = join(b.work, name);
    writeFileSync(f, fs.map((x) => `file '${slash(x.file)}'\nduration ${Math.max(x.seconds, 0.02).toFixed(3)}\n`).join("") + `file '${slash(fs.at(-1)!.file)}'\n`);
    return f;
  };
  const ffmpeg = (args: string[]) => promisify(execFile)("ffmpeg", ["-y", "-loglevel", "error", ...args], { maxBuffer: 1 << 24 });
  const mp4 = join(root, "assets", "demo-live.mp4");
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", list(frames, "all.txt"), "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-crf", "23", "-movflags", "+faststart", mp4]);
  const gif = join(root, "assets", "demo.gif");
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", list(frames.filter((f) => f.teaser), "teaser.txt"), "-vf", "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", "-loop", "0", gif]);
  const total = (fs: Frame[]) => fs.reduce((s, f) => s + f.seconds, 0).toFixed(1);
  console.log(`recorded ${frames.length} frames: ${mp4} (${total(frames)} s), ${gif} (${total(frames.filter((f) => f.teaser))} s)`);
} catch (e) {
  const shot = join(tmpdir(), "commons-demo-live-failed.png");
  writeFileSync(shot, await b.png());
  console.error(`failed; the page at that moment: ${shot}`);
  throw e;
} finally {
  recording = false;
  await loop.catch(() => {});
  if (live) await stop(live);
  await b.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
