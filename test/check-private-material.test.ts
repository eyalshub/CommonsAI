import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "vitest";

const script = join(process.cwd(), "scripts/check-no-private-material.mjs");

test("clean tree passes", () => {
  expect(() => execFileSync("node", [script, process.cwd()])).not.toThrow();
}, 60_000); // it walks the whole checkout, with thousands of local files under evals/ and .claude/

test("a planted marker fails with the file name", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-"));
  mkdirSync(join(dir, "src"));
  const marker = Buffer.from("RVJBLQ==", "base64").toString() + "1234";   // built at runtime so this file never contains it
  writeFileSync(join(dir, "src/x.ts"), `// see ${marker} for history`);
  expect(() => execFileSync("node", [script, dir])).toThrow(/src[\\/]x\.ts/);
});

test("evals/results/ at the root is skipped; a folder named results elsewhere is still scanned", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-"));
  const marker = Buffer.from("RVJBLQ==", "base64").toString() + "1234";   // built at runtime so this file never contains it
  mkdirSync(join(dir, "evals", "results"), { recursive: true });
  writeFileSync(join(dir, "evals", "results", "run.json"), `{"basePath": "/home/${marker}/x"}`);
  expect(() => execFileSync("node", [script, dir])).not.toThrow();
  mkdirSync(join(dir, "src", "results"), { recursive: true });
  writeFileSync(join(dir, "src", "results", "y.json"), `"${marker}"`);
  expect(() => execFileSync("node", [script, dir])).toThrow(/src[\\/]results[\\/]y\.json/);
});
