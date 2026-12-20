import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { isSpaceProject, listSpaces, loadSpace, parseAgentFile, parseSpaceYaml, spaceProject } from "../src/spaces.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "spaces-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const AGENT = "---\nname: lead\ndescription: The lead\nmodel: strong\ntools: [search_web]\nskills: [s1]\nmax_turns: 4\nextra: ignored\n---\nYou lead.\n";
const SPACE = "id: cook\nname: Cooking\ndescription: d\nlead: lead\nagents: [lead]\ntools: [search_web]\n";

function makeSpace(root: string, id: string, space = SPACE, agent: string | null = AGENT) {
  mkdirSync(join(root, id, "agents"), { recursive: true });
  writeFileSync(join(root, id, "space.yaml"), space);
  if (agent !== null) writeFileSync(join(root, id, "agents", "lead.md"), agent);
}

test("parseAgentFile reads frontmatter and body; unknown fields are ignored", () => {
  expect(parseAgentFile(AGENT)).toEqual({ name: "lead", description: "The lead", model: "strong", tools: ["search_web"], skills: ["s1"], max_turns: 4, prompt: "You lead.\n" });
});

test("parseAgentFile defaults and errors", () => {
  expect(parseAgentFile("---\nname: a\ndescription: d\n---\nbody")).toMatchObject({ model: "cheap", tools: [], skills: [], max_turns: null, prompt: "body" });
  expect(() => parseAgentFile("---\nname: a\ndescription: d\nmodel: gpt-6\n---\nx")).toThrow("model: expected cheap or strong");
  expect(() => parseAgentFile("no frontmatter")).toThrow();
});

test("parseSpaceYaml: id matches, lead in agents, defaults", () => {
  const d = parseSpaceYaml(SPACE, "cook");
  expect(d.budget).toEqual({ per_reply_usd: null, max_delegations: 3, max_steps: 12 });
  expect(d.schedules).toEqual([]);
  expect(() => parseSpaceYaml(SPACE, "other")).toThrow("id");
  expect(() => parseSpaceYaml(SPACE.replace("agents: [lead]", "agents: [x]"), "cook")).toThrow("lead");
  expect(parseSpaceYaml(SPACE + "schedules: [{a: 1}]\n", "cook").schedules).toEqual([{ a: 1 }]);
});

test("loadSpace: good, bad yaml, missing lead file, no folder", () => {
  const root = tmp();
  makeSpace(root, "cook");
  const s = loadSpace(root, "cook");
  expect(s).toMatchObject({ id: "cook", def: { lead: "lead" }, lead: { name: "lead" } });
  makeSpace(root, "bad", "id: [");
  expect(loadSpace(root, "bad")).toMatchObject({ id: "bad", broken: expect.stringContaining("space.yaml") });
  makeSpace(root, "nolead", SPACE.replace("id: cook", "id: nolead"), null);
  expect(loadSpace(root, "nolead")).toMatchObject({ broken: expect.stringContaining("agents/lead.md") });
  expect(loadSpace(root, "nope")).toBeNull();
});

test("listSpaces skips bad names and files; missing root is []", () => {
  const root = tmp();
  expect(listSpaces(join(root, "missing"))).toEqual([]);
  makeSpace(root, "b");
  makeSpace(root, "a");
  mkdirSync(join(root, "Bad_Name"));
  writeFileSync(join(root, "plain.txt"), "x");
  expect(listSpaces(root).map((s) => s.id)).toEqual(["a", "b"]);
});

test("space project helpers", () => {
  expect(spaceProject("cook")).toBe("space:cook");
  expect(isSpaceProject("space:cook")).toBe(true);
  expect(isSpaceProject("personal")).toBe(false);
  expect(isSpaceProject(null)).toBe(false);
});
