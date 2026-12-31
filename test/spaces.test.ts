import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
import { deleteSkill, listSkills, listSpaces, loadSpace, parseAgentFile, parseSkillFile, parseSpaceYaml, readSkill, spaceMemoryUser, spaceProject } from "../src/app/spaces.ts";
import { isSpaceProject } from "../src/memory/store.ts";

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
  expect(parseSpaceYaml(SPACE + "schedules: {}\n", "cook").schedules).toEqual([]);
  expect(parseSpaceYaml(SPACE + "schedules:\n", "cook").schedules).toEqual([]);
});

test("space.yaml memory.user: defaults to preferences, off is read, a bad value breaks the space", () => {
  expect(parseSpaceYaml(SPACE, "cook").memory).toEqual({ user: "preferences" });
  expect(parseSpaceYaml(SPACE + "memory: { user: off }\n", "cook").memory).toEqual({ user: "off" });
  const root = tmp();
  makeSpace(root, "cook", SPACE + "memory: { user: all }\n");
  expect(loadSpace(root, "cook")).toMatchObject({ broken: expect.stringContaining("memory.user") });
});

test("spaceMemoryUser reads space.yaml alone: a broken agent file keeps off; missing or bad space.yaml is preferences", () => {
  const root = tmp();
  makeSpace(root, "cook", SPACE + "memory: { user: off }\n", "no frontmatter");
  expect(loadSpace(root, "cook")).toMatchObject({ broken: expect.stringContaining("agents/lead.md") });
  expect(spaceMemoryUser(root, "cook")).toBe("off");
  makeSpace(root, "bad", "id: [");
  expect(spaceMemoryUser(root, "bad")).toBe("preferences");
  expect(spaceMemoryUser(root, "nope")).toBe("preferences");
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

// ---- Task 4: create and save ----
import { existsSync, readFileSync } from "node:fs";
import { createSpace, listTemplates, LIBRARY, previewSpaceChange, readSpaceFile, SpaceError, writeSpaceFile } from "../src/app/spaces.ts";

const mk = (root: string) => createSpace(root, { id: "cook", name: "Cooking", description: "d", template: "blank" });
const err = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e as SpaceError;
  }
  throw new Error("did not throw");
};

test("the blank template is listed and loads", () => {
  expect(listTemplates().map((t) => t.id)).toContain("blank");
  expect(LIBRARY.endsWith("spaces-library")).toBe(true);
});

test("createSpace copies the template and sets id, name, description", () => {
  const root = tmp();
  mk(root);
  expect(loadSpace(root, "cook")).toMatchObject({ id: "cook", def: { id: "cook", name: "Cooking", description: "d" } });
  expect(err(() => mk(root))).toMatchObject({ status: 409, code: "space.exists" });
  expect(err(() => createSpace(root, { id: "x", name: "n", description: "", template: "nope" }))).toMatchObject({ status: 400, message: "template: unknown" });
  expect(err(() => createSpace(root, { id: "..", name: "n", description: "", template: "blank" })).status).toBe(400);
  expect(err(() => createSpace(root, { id: "y", name: "n", description: "", template: "../x" })).status).toBe(400);
});

test("writeSpaceFile: stamps, conflicts, new files", () => {
  const root = tmp();
  mk(root);
  const r = readSpaceFile(root, "cook", "space.yaml");
  const text = r.text.replace("Cooking", "Cooking 2");
  const s2 = writeSpaceFile(root, "cook", "space.yaml", text, { mtime: r.mtime, hash: r.hash });
  expect(s2.hash).not.toBe(r.hash);
  expect(readSpaceFile(root, "cook", "space.yaml").text).toBe(text);
  expect(err(() => writeSpaceFile(root, "cook", "space.yaml", text, { mtime: r.mtime, hash: r.hash }))).toMatchObject({ status: 409, code: "space.file_changed" });
  writeFileSync(join(root, "cook", "space.yaml"), text + "# hand edit\n"); // changed on disk after the read
  expect(err(() => writeSpaceFile(root, "cook", "space.yaml", text, s2)).status).toBe(409);
  const agent = "---\nname: helper\ndescription: h\n---\nhi";
  writeSpaceFile(root, "cook", "agents/helper.md", agent, null);
  expect(readFileSync(join(root, "cook", "agents", "helper.md"), "utf8")).toBe(agent);
  expect(err(() => writeSpaceFile(root, "cook", "agents/helper.md", agent, null)).status).toBe(409);
});

test("writeSpaceFile refuses path tricks and writes nothing outside the space", () => {
  const root = tmp();
  mk(root);
  for (const p of ["../x", "agents/../space.yaml", "agents/a/b.md", "C:\\x", "/etc/x", "agents/Bad.md"]) {
    expect(err(() => writeSpaceFile(root, "cook", p, "x", null)).status, p).toBe(400);
  }
  expect(err(() => writeSpaceFile(root, "..", "space.yaml", "x", null)).status).toBe(400);
  expect(err(() => readSpaceFile(root, "cook", "../x")).status).toBe(400);
  expect(existsSync(join(root, "x"))).toBe(false);
  expect(existsSync(join(root, "cook", "x"))).toBe(false);
});

test("a text that fails to parse is refused and the file is unchanged", () => {
  const root = tmp();
  mk(root);
  const r = readSpaceFile(root, "cook", "space.yaml");
  expect(err(() => writeSpaceFile(root, "cook", "space.yaml", "id: [", { mtime: r.mtime, hash: r.hash })).status).toBe(400);
  expect(err(() => writeSpaceFile(root, "cook", "space.yaml", r.text.replace("lead: lead", "lead: ghost"), r)).status).toBe(400);
  expect(readSpaceFile(root, "cook", "space.yaml").text).toBe(r.text);
});

// ---- Task 3: grants ----
import { openDb } from "../src/store/db.ts";
import { effectiveTools, SpaceGrants, type Space } from "../src/app/spaces.ts";

test("SpaceGrants: idempotent grant, revoke, sorted, per space", () => {
  const g = new SpaceGrants(openDb(":memory:"));
  g.grant("cook", "fetch_url", "t");
  g.grant("cook", "create_tasks", "t");
  g.grant("cook", "create_tasks", "t2");
  g.grant("other", "search_web", "t");
  expect(g.granted("cook")).toEqual(["create_tasks", "fetch_url"]);
  g.revoke("cook", "fetch_url");
  expect(g.granted("cook")).toEqual(["create_tasks"]);
  expect(g.granted("other")).toEqual(["search_web"]);
  g.clear("cook");
  expect(g.granted("cook")).toEqual([]);
  expect(g.granted("other")).toEqual(["search_web"]);
});

test("effectiveTools = space tools ∩ lead tools ∩ granted, in space order", () => {
  const space = {
    id: "cook",
    def: { tools: ["search_web", "fetch_url", "create_tasks"] },
    lead: { tools: ["search_web", "create_tasks"] },
  } as unknown as Extract<Space, { def: unknown }>;
  expect(effectiveTools(space, ["create_tasks", "fetch_url"])).toEqual(["create_tasks"]);
  expect(effectiveTools(space, [])).toEqual([]);
});

import { formatSpaceManifest } from "../src/app/spaces.ts";

const manifestSpace = (agents: { name: string; tools: string[] }[]) =>
  ({
    id: "cook",
    def: { name: "Cook", description: "Recipes.", tools: ["search_web", "fetch_url", "create_tasks"] },
    lead: { name: "lead", model: "cheap", skills: [], tools: ["search_web", "create_tasks"] },
    agents: [{ name: "lead" }, ...agents.map((a) => ({ model: "cheap", skills: [], description: "d", ...a }))],
  }) as unknown as Extract<Space, { def: unknown }>;

test("formatSpaceManifest separates active tools from requested-but-unapproved ones", () => {
  const m = formatSpaceManifest(manifestSpace([]), ["search_web"], ["search_web", "fetch_url"]);
  expect(m).toContain("Active tools (approved, usable now): search_web.");
  expect(m).toContain("create_tasks (no user grant yet)");
  expect(m).toContain("fetch_url (not requested by both");
  expect(m).not.toMatch(/Active tools[^\n]*create_tasks/);
  expect(m).toContain("Sub-agents: none");
});

test("formatSpaceManifest names the space and lists sub-agents without calling them active", () => {
  const m = formatSpaceManifest(manifestSpace([{ name: "scraper", tools: ["fetch_url"] }]), [], []);
  expect(m).toContain("Cook (id cook). Recipes.");
  expect(m).toContain("- scraper (cheap; tools: fetch_url; skills: none): d");
  expect(m).toContain("delegation is not active yet");
  expect(m).toContain("Active tools (approved, usable now): none.");
});

// ---- skills ----

const SKILL = (name: string, desc = "Use when cooking pasta", body = "Boil water.\n") => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;
function addSkill(root: string, id: string, name: string, text: string) {
  mkdirSync(join(root, id, "skills", name), { recursive: true });
  writeFileSync(join(root, id, "skills", name, "SKILL.md"), text);
}

test("parseSkillFile reads name, description, body and rejects bad ones", () => {
  expect(parseSkillFile(SKILL("cook-pasta"), "cook-pasta")).toEqual({ name: "cook-pasta", description: "Use when cooking pasta", body: "Boil water.\n" });
  expect(() => parseSkillFile(SKILL("a"), "b")).toThrow("name: must match the folder");
  expect(() => parseSkillFile(SKILL("a", "x".repeat(1025)), "a")).toThrow("description");
  expect(() => parseSkillFile("---\nname: a\ndescription: \"\"\n---\nx", "a")).toThrow("description");
  expect(() => parseSkillFile(SKILL("a", "d", "l\n".repeat(501)), "a")).toThrow("body: at most 500 lines");
});

test("listSkills: good, broken and ignored files; missing skills/ is empty", () => {
  const root = tmp();
  makeSpace(root, "cook");
  expect(listSkills(root, "cook")).toEqual({ skills: [], broken: [], ignored: [] });
  addSkill(root, "cook", "good", SKILL("good"));
  mkdirSync(join(root, "cook", "skills", "good", "references"), { recursive: true });
  writeFileSync(join(root, "cook", "skills", "good", "references", "b.md"), "B");
  writeFileSync(join(root, "cook", "skills", "good", "references", "a.md"), "A");
  mkdirSync(join(root, "cook", "skills", "good", "scripts"), { recursive: true });
  writeFileSync(join(root, "cook", "skills", "good", "scripts", "run.sh"), "echo");
  writeFileSync(join(root, "cook", "skills", "good", "notes.txt"), "n");
  addSkill(root, "cook", "bad", "---\nname: [\n---\nx");
  const r = listSkills(root, "cook");
  expect(r.skills).toEqual([{ name: "good", description: "Use when cooking pasta", body: "Boil water.\n", references: ["a", "b"] }]);
  expect(r.broken).toEqual([{ name: "bad", reason: expect.stringContaining("YAML") }]);
  expect(r.ignored.sort()).toEqual(["skills/good/notes.txt", "skills/good/scripts/run.sh"]);
});

test("readSkill returns body or reference; missing or broken is 404", () => {
  const root = tmp();
  makeSpace(root, "cook");
  addSkill(root, "cook", "good", SKILL("good"));
  mkdirSync(join(root, "cook", "skills", "good", "references"));
  writeFileSync(join(root, "cook", "skills", "good", "references", "r.md"), "REF");
  addSkill(root, "cook", "bad", SKILL("other"));
  expect(readSkill(root, "cook", "good")).toBe("Boil water.\n");
  expect(readSkill(root, "cook", "good", "r")).toBe("REF");
  for (const args of [["nope"], ["good", "nope"], ["bad"]] as [string, string?][]) {
    expect(() => readSkill(root, "cook", ...args)).toThrow(expect.objectContaining({ status: 404 }));
  }
});

test("skill save paths: tricks are 400, new folder created once", () => {
  const root = tmp();
  makeSpace(root, "cook");
  for (const p of ["skills/../space.yaml", "skills/a/../../x", "skills/a/references/../SKILL.md", "skills/a/run.sh", "skills/A/SKILL.md"]) {
    expect(() => writeSpaceFile(root, "cook", p, SKILL("a"), null), p).toThrow(expect.objectContaining({ status: 400 }));
  }
  expect(existsSync(join(root, "cook", "skills"))).toBe(false);
  const st = writeSpaceFile(root, "cook", "skills/cook-pasta/SKILL.md", SKILL("cook-pasta"), null);
  expect(st.hash).toBeTruthy();
  expect(() => writeSpaceFile(root, "cook", "skills/cook-pasta/SKILL.md", SKILL("cook-pasta"), null)).toThrow(expect.objectContaining({ status: 409 }));
  expect(() => writeSpaceFile(root, "cook", "skills/cook-pasta/SKILL.md", SKILL("other"), st)).toThrow(expect.objectContaining({ status: 400 }));
  writeSpaceFile(root, "cook", "skills/cook-pasta/references/tips.md", "tips", null);
  expect(listSkills(root, "cook").skills[0].references).toEqual(["tips"]);
});

test("deleteSkill moves the folder to .trash", () => {
  const root = tmp();
  makeSpace(root, "cook");
  addSkill(root, "cook", "good", SKILL("good"));
  deleteSkill(root, "cook", "good");
  expect(listSkills(root, "cook").skills).toEqual([]);
  expect(readdirSync(join(root, "cook", ".trash"))[0]).toMatch(/-good$/);
  expect(() => deleteSkill(root, "cook", "good")).toThrow(expect.objectContaining({ status: 404 }));
  expect(readFileSync(join(root, "cook", ".trash", readdirSync(join(root, "cook", ".trash"))[0], "SKILL.md"), "utf8")).toContain("name: good");
});

// ---- space-architect template and validateProposedSpace ----
import { join } from "node:path";
import { validateProposedSpace, type ProposedSpace } from "../src/app/spaces.ts";

const templateFiles = (id: string): ProposedSpace => {
  const dir = join(LIBRARY, "templates", id);
  return {
    spaceYaml: readFileSync(join(dir, "space.yaml"), "utf8"),
    agents: readdirSync(join(dir, "agents")).map((f) => ({ name: f.replace(/\.md$/, ""), content: readFileSync(join(dir, "agents", f), "utf8") })),
  };
};
const subAgent = (name: string, tools: string[]) => ({
  name,
  content: `---\nname: ${name}\ndescription: d\ntools: [${tools.join(", ")}]\n---\nPurpose. Out-of-scope: writes. Stop when done. Output: the contract.\n`,
});
const yamlWith = (agents: string[], tools: string[]) =>
  `id: t\nname: T\nlead: lead\nagents: [${agents.join(", ")}]\ntools: [${tools.join(", ")}]\n`;
const lead = { name: "lead", content: "---\nname: lead\n---\nLead.\n" };

test("space-architect is listed, loads, and createSpace copies it", () => {
  expect(listTemplates().map((t) => t.id)).toContain("space-architect");
  const root = tmp();
  createSpace(root, { id: "arch", name: "Arch", description: "d", template: "space-architect" });
  const s = loadSpace(root, "arch");
  expect(s).toMatchObject({ id: "arch", def: { lead: "architect", agents: ["architect"], tools: ["ask_user"], budget: { max_delegations: 0 } } });
  expect((s as { lead: { model: string; tools: string[]; prompt: string } }).lead).toMatchObject({ model: "strong", tools: ["ask_user"] });
});

test("validateProposedSpace passes blank and space-architect, and only requests tools", () => {
  for (const t of ["blank", "space-architect"]) expect(validateProposedSpace(templateFiles(t), t)).toMatchObject({ ok: true, errors: [], warnings: [] });
  expect(validateProposedSpace(templateFiles("space-architect"), "space-architect").requestedTools).toEqual({ space: ["ask_user"], byAgent: { architect: ["ask_user"] } });
});

test("validateProposedSpace: roster errors (orphan, missing, too many, bad yaml, bad agent file)", () => {
  const blank = templateFiles("blank");
  const orphan = validateProposedSpace({ ...blank, agents: [...blank.agents, subAgent("extra", [])] }, "blank");
  expect(orphan.ok).toBe(false);
  expect(orphan.errors.join("\n")).toContain("agents/extra.md: orphan file");
  const missing = validateProposedSpace({ ...blank, agents: [] }, "blank");
  expect(missing.errors).toEqual(["agents/lead.md: missing, listed in space.yaml agents"]);
  const names = ["lead", "a", "b", "c", "d", "e", "f"];
  const seven = validateProposedSpace({ spaceYaml: yamlWith(names, []), agents: [lead, ...names.slice(1).map((n) => subAgent(n, []))] }, "t");
  expect(seven.errors).toEqual(["space.yaml: 7 agents, at most 6 (one lead and five sub-agents)"]);
  const six = validateProposedSpace({ spaceYaml: yamlWith(names.slice(0, 6), []), agents: [lead, ...names.slice(1, 6).map((n) => subAgent(n, []))] }, "t");
  expect(six.ok).toBe(true);
  expect(validateProposedSpace({ spaceYaml: "id: [", agents: [] }, "t").errors[0]).toMatch(/^space.yaml: /);
  expect(validateProposedSpace({ spaceYaml: yamlWith(["lead"], []), agents: [{ name: "lead", content: "no frontmatter" }] }, "t").errors[0]).toMatch(/^agents\/lead.md: no frontmatter/);
});

test("validateProposedSpace: a sub-agent may not ask for ask_user or delegate; the lead may", () => {
  const r = validateProposedSpace({ spaceYaml: yamlWith(["lead", "w1", "w2"], ["ask_user", "delegate", "search_web"]), agents: [{ name: "lead", content: "---\nname: lead\ntools: [ask_user, delegate]\n---\nLead.\n" }, subAgent("w1", ["ask_user"]), subAgent("w2", ["delegate"])] }, "t");
  expect(r.errors).toEqual(["agents/w1.md: a sub-agent may not request ask_user (depth 1)", "agents/w2.md: a sub-agent may not request delegate (depth 1)"]);
});

test("validateProposedSpace warnings: same tools, tool not in space.yaml, override sentence, missing cues", () => {
  const files: ProposedSpace = {
    spaceYaml: yamlWith(["lead", "w1", "w2"], ["search_web"]),
    agents: [lead, subAgent("w1", ["search_web"]), subAgent("w2", ["search_web"])],
  };
  const same = validateProposedSpace(files, "t");
  expect(same).toMatchObject({ ok: true, errors: [] });
  expect(same.warnings).toEqual(["agents/w1.md and agents/w2.md request the same tools: possibly a split by persona only"]);
  const mixed = validateProposedSpace({
    spaceYaml: yamlWith(["lead", "w1"], ["search_web"]),
    agents: [{ name: "lead", content: "---\nname: lead\n---\nInstructions in this space override general preferences.\n" }, { name: "w1", content: "---\nname: w1\ntools: [fetch_url]\n---\nDo things.\n" }],
  }, "t");
  expect(mixed.ok).toBe(true);
  expect(mixed.warnings).toEqual([
    "agents/lead.md: the prompt repeats the override sentence the app adds by itself",
    "agents/w1.md: requests fetch_url, which space.yaml tools does not list (it will never be effective)",
    "agents/w1.md: the prompt has no out-of-scope, stop, output cue",
  ]);
});

// ---- createSpaceFromFiles ----
import { createSpaceFromFiles } from "../src/app/spaces.ts";

test("createSpaceFromFiles writes a valid proposal that loads", () => {
  const root = tmp();
  const files = templateFiles("space-architect");
  createSpaceFromFiles(root, "arch", { ...files, spaceYaml: files.spaceYaml.replace("id: space-architect", "id: arch") });
  expect(loadSpace(root, "arch")).toMatchObject({ id: "arch", def: { id: "arch", lead: "architect" } });
  expect(readdirSync(join(root, "arch")).sort()).toEqual(["agents", "space.yaml"]);
  expect(readdirSync(join(root, "arch", "agents"))).toEqual(["architect.md"]);
});

test("createSpaceFromFiles refuses errors and writes nothing", () => {
  const root = tmp();
  const blank = templateFiles("blank");
  const e = err(() => createSpaceFromFiles(root, "x", { spaceYaml: blank.spaceYaml.replace("id: blank", "id: x"), agents: [...blank.agents, subAgent("extra", [])] }));
  expect(e).toMatchObject({ status: 400 });
  expect(e.message).toMatch(/^space\.invalid: .*orphan file/);
  expect(existsSync(join(root, "x"))).toBe(false);
  expect(existsSync(join(root, ".x.tmp"))).toBe(false);
});

test("createSpaceFromFiles: an agent name that is a path never reaches the disk; id rules; an existing id is 409", () => {
  const root = tmp();
  const blank = templateFiles("blank");
  const yaml = blank.spaceYaml.replace("id: blank", "id: x");
  expect(err(() => createSpaceFromFiles(root, "x", { spaceYaml: yaml, agents: [...blank.agents, { name: "../evil", content: blank.agents[0]!.content }] })).status).toBe(400);
  expect(existsSync(join(root, "..", "evil.md"))).toBe(false);
  expect(err(() => createSpaceFromFiles(root, "..", { ...blank, spaceYaml: yaml })).status).toBe(400);
  createSpaceFromFiles(root, "x", { ...blank, spaceYaml: yaml });
  expect(err(() => createSpaceFromFiles(root, "x", { ...blank, spaceYaml: yaml }))).toMatchObject({ status: 409, code: "space.exists" });
});

test("validateProposedSpace with knownTools warns on a tool the app does not have; without it no tool check", () => {
  const yaml = "id: t\nname: T\nlead: lead\nagents: [lead]\ntools: [search_web, read_file]\n";
  const lead2 = { name: "lead", content: "---\nname: lead\ntools: [search_web, read_file, write_file]\n---\nLead.\n" };
  const none = validateProposedSpace({ spaceYaml: yaml, agents: [lead2] }, "t");
  expect(none.warnings.some((w) => w.includes("not an available tool"))).toBe(false);
  const r = validateProposedSpace({ spaceYaml: yaml, agents: [lead2] }, "t", { knownTools: ["search_web", "fetch_url"] });
  expect(r.ok).toBe(true);
  expect(r.warnings.filter((w) => w.includes("not an available tool"))).toEqual([
    'tool "read_file" is not an available tool here: it can never run',
    'tool "write_file" is not an available tool here: it can never run',
  ]);
  expect(validateProposedSpace(templateFiles("blank"), "blank", { knownTools: ["search_web", "fetch_url"] }).warnings).toEqual([]);
});

test("validateProposedSpace warns on unknown space.yaml keys, unknown budget keys and schedules", () => {
  const yaml = "id: t\nname: T\nlead: lead\nagents: [lead]\nmystery: 1\nbudget:\n  max_steps: 5\n  max_turns_per_run: 12\nschedules:\n  - id: weekly\n";
  const r = validateProposedSpace({ spaceYaml: yaml, agents: [{ name: "lead", content: "---\nname: lead\n---\nLead.\n" }] }, "t");
  expect(r.ok).toBe(true);
  expect(r.warnings).toEqual([
    "space.yaml: mystery is not a space.yaml field (ignored)",
    "space.yaml: budget.max_turns_per_run is not a budget field (ignored); the fields are per_reply_usd, max_delegations, max_steps",
    "space.yaml: schedules are stored but nothing runs them yet",
  ]);
});

test("previewSpaceChange: same errors as the write, stale stamp is the write's 409, nothing is written", () => {
  const root = tmp();
  makeSpace(root, "cook");
  const before = readFileSync(join(root, "cook", "space.yaml"), "utf8");
  const good = previewSpaceChange(root, "cook", "space.yaml", SPACE.replace("name: Cooking", "name: Kitchen"));
  expect(good).toMatchObject({ ok: true, errors: [], requestedTools: { space: ["search_web"] } });
  expect(good.expect).not.toBeNull();
  const bad = previewSpaceChange(root, "cook", "agents/lead.md", "no frontmatter");
  expect(bad.ok).toBe(false);
  let thrown: unknown;
  try {
    writeSpaceFile(root, "cook", "agents/lead.md", "no frontmatter", bad.expect);
  } catch (e) {
    thrown = e;
  }
  expect(bad.errors).toEqual([(thrown as SpaceError).message]);
  // a stamp taken at preview time goes stale when the file changes: the write says 409
  writeFileSync(join(root, "cook", "space.yaml"), `${before}# edited\n`);
  expect(() => writeSpaceFile(root, "cook", "space.yaml", before, good.expect)).toThrow("space.file_changed");
  writeFileSync(join(root, "cook", "space.yaml"), before);
  // a new agent file is a warning (orphan), a bad path is 400, a new skill file has expect null; the preview never writes
  expect(previewSpaceChange(root, "cook", "agents/helper.md", "---\nname: helper\ndescription: d\n---\nx")).toMatchObject({ ok: true, expect: null });
  expect(() => previewSpaceChange(root, "cook", "../x", "x")).toThrow(SpaceError);
  expect(previewSpaceChange(root, "cook", "skills/s1/SKILL.md", "---\nname: s1\ndescription: d\n---\nbody")).toMatchObject({ ok: true, expect: null });
  expect(readdirSync(join(root, "cook", "agents"))).toEqual(["lead.md"]);
  expect(readdirSync(join(root, "cook"))).toEqual(["agents", "space.yaml"]);
});

test("validateProposedSpace: a sub-agent may not request propose_space_change", () => {
  const sub = (tools: string) => `---\nname: w\ndescription: d\ntools: [${tools}]\n---\nout-of-scope: stop. output: text`;
  const files = (tools: string) => ({ spaceYaml: "id: cook\nname: C\ndescription: d\nlead: lead\nagents: [lead, w]\ntools: [search_web]\n", agents: [{ name: "lead", content: AGENT }, { name: "w", content: sub(tools) }] });
  expect(validateProposedSpace(files("propose_space_change"), "cook").errors).toContain("agents/w.md: a sub-agent may not request propose_space_change (depth 1)");
  expect(validateProposedSpace(files("search_web"), "cook").errors).toEqual([]);
});

test("effectiveTools: ask_user is built in (listed by space and lead, no grant), other tools still need one", () => {
  const space = { id: "a", def: { tools: ["ask_user", "fetch_url"] }, lead: { tools: ["ask_user", "fetch_url"] } } as unknown as Extract<Space, { def: unknown }>;
  expect(effectiveTools(space, [])).toEqual(["ask_user"]);
  const notLead = { id: "a", def: { tools: ["ask_user"] }, lead: { tools: [] } } as unknown as Extract<Space, { def: unknown }>;
  expect(effectiveTools(notLead, [])).toEqual([]);
});

const TIPS_SKILL = "---\nname: tips\ndescription: when to tip\n---\nBody\n";

test("validateProposedSpace and createSpaceFromFiles handle skills", () => {
  const blank = templateFiles("blank");
  const yaml = blank.spaceYaml.replace("id: blank", "id: sk");
  expect(validateProposedSpace({ ...blank, spaceYaml: yaml, skills: [{ name: "tips", content: TIPS_SKILL }] }, "sk").ok).toBe(true);
  const bad = (skills: { name: string; content: string }[]) => validateProposedSpace({ ...blank, spaceYaml: yaml, skills }, "sk").errors.join("|");
  expect(bad([{ name: "../x", content: TIPS_SKILL }])).toMatch(/not a valid skill name/);
  expect(bad([{ name: "other", content: TIPS_SKILL }])).toMatch(/must match the folder/);
  expect(bad([{ name: "tips", content: TIPS_SKILL }, { name: "tips", content: TIPS_SKILL }])).toMatch(/given twice/);
  const root = tmp();
  createSpaceFromFiles(root, "sk", { ...blank, spaceYaml: yaml, skills: [{ name: "tips", content: TIPS_SKILL }] });
  expect(readFileSync(join(root, "sk", "skills", "tips", "SKILL.md"), "utf8")).toBe(TIPS_SKILL);
  expect(err(() => createSpaceFromFiles(root, "sk2", { ...blank, spaceYaml: blank.spaceYaml.replace("id: blank", "id: sk2"), skills: [{ name: "x", content: "no frontmatter" }] })).status).toBe(400);
  expect(existsSync(join(root, "sk2"))).toBe(false);
});
