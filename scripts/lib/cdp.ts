// Headless Chrome over the DevTools protocol, for the demo recordings (scripts/demo.ts, scripts/demo-live.ts). No dependency: a WebSocket and fetch.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Browser = {
  send: (method: string, params?: object) => Promise<any>;
  js: (expression: string) => Promise<any>;
  until: (expression: string, timeoutMs?: number) => Promise<void>;
  png: () => Promise<Buffer>;
  work: string;
  close: () => Promise<void>;
};

/** Starts headless Chrome at W x H (CHROME overrides the path); `work` is a temp folder removed by close(). */
export async function openChrome(W: number, H: number): Promise<Browser> {
  const work = mkdtempSync(join(tmpdir(), "commons-demo-"));
  const chromePath = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const chrome = spawn(chromePath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "chrome")}`, "--hide-scrollbars", "--no-first-run", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const close = async () => {
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await gone;
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Chrome's helper processes can still hold the folder on Windows; it is only a temp folder
    }
  };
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
    const until = async (expression: string, timeoutMs = 10_000) => {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) if (await js(expression)) return;
      throw new Error(`timed out waiting for ${expression}`);
    };
    const png = async () => Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    return {
      send,
      js,
      until,
      png,
      work,
      close: async () => {
        ws.close();
        await close();
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
