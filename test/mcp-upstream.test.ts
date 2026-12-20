import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "cm-mcpup-"));
let n = 0;
const base = "providers: { anthropic: { kind: anthropic, key: $A } }\nmodels: [{ name: m, provider: anthropic, tier: fast }]\n";
const load = (tools: string) => {
  const file = join(dir, `c${n++}.yaml`);
  writeFileSync(file, `${base}tools: { mcp_upstream: ${tools} }\n`);
  return loadConfig(file, { A: "k" }).tools.mcp_upstream;
};

test("mcp_upstream: off by default, a server gets its defaults and clients [] (nobody)", () => {
  const file = join(dir, "d.yaml");
  writeFileSync(file, base);
  expect(loadConfig(file, { A: "k" }).tools.mcp_upstream).toEqual({ enabled: false, servers: {} });
  const c = load("{ enabled: true, servers: { rea: { url: 'http://127.0.0.1:9000/mcp', token_env: REA_TOKEN, allow: [open_binary] } } }");
  expect(c?.servers.rea).toEqual({ url: "http://127.0.0.1:9000/mcp", token_env: "REA_TOKEN", allow: ["open_binary"], clients: [], timeout_ms: 15000, max_chars: 8000, max_concurrency: 2 });
});

test("mcp_upstream: a bad server name, a non-http url and a token_env that is a value are refused", () => {
  expect(() => load("{ servers: { Bad_Name: { url: 'http://h/mcp' } } }")).toThrow(ConfigError);
  expect(() => load("{ servers: { a: { url: 'ftp://h/mcp' } } }")).toThrow(ConfigError);
  expect(() => load("{ servers: { a: { url: 'http://h/mcp', token_env: sk-live-123 } } }")).toThrow(ConfigError);
});
