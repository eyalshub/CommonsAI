import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

/** The parts of src/, earliest first: a file may import values only from its own part or an earlier one. `import type` is free: it is gone at run time (`import { type A }` is not: the file still loads). */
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

/** The part of a file (its path under src/, no extension). */
function partOf(id: string): string {
  const part = Object.keys(LOOSE).find((p) => LOOSE[p]!.split(" ").includes(id)) ?? id.split("/")[0]!;
  if (!ORDER.includes(part)) throw new Error(`src/${id}.ts has no part: add it to LOOSE in test/layout.test.ts`);
  return part;
}

/** The relative files a source loads at run time: static, side-effect and dynamic imports, and re-exports. */
function loads(source: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    const from =
      ts.isImportDeclaration(n) && !n.importClause?.isTypeOnly ? n.moduleSpecifier
      : ts.isExportDeclaration(n) && !n.isTypeOnly ? n.moduleSpecifier
      : ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword ? n.arguments[0]
      : undefined;
    if (from && ts.isStringLiteralLike(from) && from.text.startsWith(".")) out.push(from.text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest));
  return out;
}

/** Every import from a later part, sorted. */
function violations(files: Record<string, string>): string[] {
  const rank = (id: string) => ORDER.indexOf(partOf(id));
  return Object.entries(files)
    .flatMap(([id, source]) => loads(source).map((path) => [id, posix.join(posix.dirname(id), path).replace(/\.ts$/, "")] as const))
    .filter(([id, target]) => rank(target) > rank(id))
    .map(([id, target]) => `${id} -> ${target}`)
    .sort();
}

const read = (dir: string): Record<string, string> =>
  Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => [f.replaceAll("\\", "/").replace(/\.ts$/, ""), readFileSync(join(dir, f), "utf8")]));

it("a part imports values only from itself or an earlier part", () => expect(violations(read("src"))).toEqual([]));

it.each([
  'import { a } from "./router.ts";',
  'import { type B } from "./router.ts";', // Node drops the name and still loads the file
  "import { a } from './router.ts';",
  'import {\n  a, // the router\'s own\n  type B,\n} from "./router.ts";',
  'import * as a from "./router.ts";',
  'import "./router.ts";',
  'export { a } from "./router.ts";',
  'export * from "./router.ts";',
  'const f = async () => {\n  await import("./router.ts");\n};',
])("sees a wrong-way import: %s", (source) => expect(violations({ config: source, router: "" })).toEqual(["config -> router"]));

it("leaves types, earlier parts and packages alone", () => {
  expect(violations({ config: 'import type { B } from "./router.ts";\nexport type { C } from "./router.ts";\nimport { z } from "zod";', router: 'import { a } from "./config.ts";' })).toEqual([]);
});

it("a new loose file must be given a part", () => expect(() => partOf("brand-new")).toThrow(/brand-new/));
