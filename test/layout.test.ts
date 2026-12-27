import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { expect, it } from "vitest";

/** The parts of src/, earliest first: a file may import values only from its own part or an earlier one. `import type` is free: it is gone at run time. */
const ORDER = ["core", "translate", "safety", "store", "models", "guardrails", "routing", "memory", "gateway", "tools", "measure", "app", "dashboard", "cli"];
/** Files that do not sit in a folder named after their part. */
const LOOSE: Record<string, string> = {
  core: "config time tool-name tool-trim errors route-prompts", // route-prompts: config checks its version names, and it imports nothing
  safety: "redact secret-markers pii",
  store: "db record turns shape runs events backup",
  models: "catalog discovery cost llm keepwarm dashboard/spend",
  routing: "router smart-route route-rules classify jev",
  memory: "context dashboard/sensors",
  gateway: "server profiles identity client-limits forward sse fallback",
  measure: "baseline benchmark compare eval judge route-set route-score dashboard/queries dashboard/metrics dashboard/rebuild dashboard/routing",
  app: "chats chat-tools spaces space-wizard dashboard/chat dashboard/chat-loop dashboard/files dashboard/proposals dashboard/ask documents/docx documents/kind documents/pdf documents/text",
  cli: "cli",
};
/** Wrong-way imports still to remove; Stage 1 ends with []. Never add one. */
const KNOWN = [
  "chat-tools -> dashboard/api: ApiError, parse",
  "dashboard/chat -> dashboard/api: ApiError, parse",
  "dashboard/chat -> dashboard/http: SECURITY",
  "dashboard/chat -> dashboard/own: logOf",
  "dashboard/files -> dashboard/api: ApiError, parse",
  "dashboard/files -> dashboard/own: tokens",
  "db -> memory/store: REJECT_REASONS",
  "memory/store -> spaces: isSpaceProject",
  "server -> tools/server: TOOLS_PREFIX",
  "tools/mcp -> dashboard/api: ApiError",
  "tools/mcp -> dashboard/http: readJson",
  "tools/server -> dashboard/api: ApiError, parse",
  "tools/server -> dashboard/http: readJson",
  "turns -> profiles: UI_TASK_PATTERNS",
];

const FROM = /^(?:import|export)\s+(type\s+)?([^;"']*?)\s*from\s+"(\.[^"]+)"/gm;

/** The part of a file (its path under src/, no extension). */
function partOf(id: string): string {
  const part = Object.keys(LOOSE).find((p) => LOOSE[p]!.split(" ").includes(id)) ?? id.split("/")[0]!;
  if (!ORDER.includes(part)) throw new Error(`src/${id}.ts has no part: add it to LOOSE in test/layout.test.ts`);
  return part;
}

/** Every value import from a later part, sorted. */
function violations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [id, source] of Object.entries(files)) {
    const rank = ORDER.indexOf(partOf(id));
    for (const [, typeOnly, clause, path] of source.matchAll(FROM)) {
      if (typeOnly) continue;
      const names = clause!.replace(/[{}]/g, "").split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type "));
      const target = posix.join(posix.dirname(id), path!).replace(/\.ts$/, "");
      if (names.length && ORDER.indexOf(partOf(target)) > rank) out.push(`${id} -> ${target}: ${names.join(", ")}`);
    }
  }
  return out.sort();
}

const read = (dir: string): Record<string, string> =>
  Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => [f.replaceAll("\\", "/").replace(/\.ts$/, ""), readFileSync(join(dir, f), "utf8")]));

it("a part imports values only from itself or an earlier part", () => expect(violations(read("src"))).toEqual(KNOWN));

it("sees every import form, and leaves types alone", () => {
  const later = (source: string) => violations({ config: source, router: "" });
  const hit = ["config -> router: a"];
  expect(later('import { a } from "./router.ts";')).toEqual(hit);
  expect(later('import {\n  a,\n  type B,\n} from "./router.ts";')).toEqual(hit);
  expect(later('export { a } from "./router.ts";')).toEqual(hit);
  expect(later('import * as a from "./router.ts";')).toEqual(["config -> router: * as a"]);
  expect(later('import type { B } from "./router.ts";')).toEqual([]);
  expect(later('import { type B } from "./router.ts";')).toEqual([]);
  expect(violations({ router: 'import { a } from "./config.ts";', config: "" })).toEqual([]);
});

it("a new loose file must be given a part", () => expect(() => partOf("brand-new")).toThrow(/brand-new/));
