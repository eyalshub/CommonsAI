import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { Config } from "../core/config.ts";

export const SPACE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The template and live space id of the Builder Chat. */
export const ARCHITECT_ID = "space-architect";
export const spaceProject = (id: string) => `space:${id}`;
/** `config.data_dir` is already home-expanded by `loadConfig`. */
export const spacesRoot = (config: Config) => resolve(config.data_dir, "spaces");

export type AgentFile = { name: string; description: string; model: "cheap" | "strong"; tools: string[]; skills: string[]; max_turns: number | null; prompt: string };
export type SpaceDef = {
  id: string;
  name: string;
  description: string;
  lead: string;
  agents: string[];
  tools: string[];
  budget: { per_reply_usd: number | null; max_delegations: number; max_steps: number };
  schedules: unknown[];
  /** What the space reads of the user level: its preferences (default) or nothing. */
  memory: { user: "preferences" | "off" };
};
export type Space = { id: string; def: SpaceDef; lead: AgentFile; agents: AgentFile[] } | { id: string; broken: string };

const names = z.array(z.string()).default([]);
const AgentSchema = z
  .object({
    name: z.string().regex(NAME, "expected a lowercase name"),
    description: z.string().default(""),
    model: z.enum(["cheap", "strong"], { message: "expected cheap or strong" }).default("cheap"),
    tools: names,
    skills: names,
    max_turns: z.number().int().positive().nullable().default(null),
  })
  .passthrough();
const SpaceSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  description: z.string().default(""),
  lead: z.string(),
  agents: z.array(z.string().regex(NAME)).min(1),
  tools: names,
  budget: z
    .object({
      per_reply_usd: z.number().positive().nullable().default(null),
      max_delegations: z.number().int().min(0).default(3),
      max_steps: z.number().int().positive().default(12),
    })
    .default({ per_reply_usd: null, max_delegations: 3, max_steps: 12 }),
  // a model told to leave schedules empty often writes `schedules: {}` or a bare key; both mean none
  schedules: z.preprocess((v) => (v == null || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length) ? [] : v), z.array(z.unknown())).default([]),
  memory: z.object({ user: z.enum(["preferences", "off"], { message: "expected preferences or off" }).default("preferences") }).default({ user: "preferences" }),
});

const why = (e: z.ZodError) => e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");

function splitFrontmatter(text: string): { fm: unknown; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("no frontmatter: the file must start with a --- block");
  try {
    return { fm: parseYaml(m[1]), body: m[2] };
  } catch (e) {
    throw new Error(`frontmatter is not valid YAML: ${(e as Error).message}`);
  }
}

export function parseAgentFile(text: string): AgentFile {
  const { fm, body } = splitFrontmatter(text);
  const r = AgentSchema.safeParse(fm ?? {});
  if (!r.success) throw new Error(why(r.error));
  const { name, description, model, tools, skills, max_turns } = r.data;
  return { name, description, model, tools, skills, max_turns, prompt: body };
}

export const SKILL_LINES_MAX = 500;
export const SKILLS_MAX = 20;
const REFERENCE_CHARS_MAX = 200_000;
export type SkillFile = { name: string; description: string; body: string; references: string[] };
const SkillSchema = z.object({ name: z.string(), description: z.string().min(1).max(1024) }).passthrough();

export function parseSkillFile(text: string, folder: string): Omit<SkillFile, "references"> {
  const { fm, body } = splitFrontmatter(text);
  const r = SkillSchema.safeParse(fm ?? {});
  if (!r.success) throw new Error(why(r.error));
  if (r.data.name !== folder) throw new Error("name: must match the folder");
  if (body.replace(/\r?\n$/, "").split("\n").length > SKILL_LINES_MAX) throw new Error(`body: at most ${SKILL_LINES_MAX} lines`);
  return { name: r.data.name, description: r.data.description, body };
}

export function parseSpaceYaml(text: string, id: string): SpaceDef {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    throw new Error(`not valid YAML: ${(e as Error).message}`);
  }
  const r = SpaceSchema.safeParse(raw ?? {});
  if (!r.success) throw new Error(why(r.error));
  if (r.data.id !== id) throw new Error(`id: "${r.data.id}" must equal the folder name "${id}"`);
  if (!r.data.agents.includes(r.data.lead)) throw new Error(`lead: "${r.data.lead}" is not in agents`);
  return r.data;
}

/** A space's `memory.user` switch from its `space.yaml` alone (a broken agent file keeps it); a missing or unparseable `space.yaml` reads `preferences`. */
export function spaceMemoryUser(root: string, id: string): "preferences" | "off" {
  try {
    return parseSpaceYaml(readFileSync(join(root, id, "space.yaml"), "utf8"), id).memory.user;
  } catch {
    return "preferences";
  }
}

/** null = no such folder; any read or parse problem becomes `broken`, never a throw. */
export function loadSpace(root: string, id: string): Space | null {
  const dir = join(root, id);
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  let def: SpaceDef;
  try {
    def = parseSpaceYaml(readFileSync(join(dir, "space.yaml"), "utf8"), id);
  } catch (e) {
    return { id, broken: `space.yaml: ${(e as Error).message}` };
  }
  const agents: AgentFile[] = [];
  for (const name of def.agents) {
    const file = `agents/${name}.md`;
    try {
      const a = parseAgentFile(readFileSync(join(dir, file), "utf8"));
      agents.push(a);
    } catch (e) {
      return { id, broken: `${file}: ${(e as Error).message}` };
    }
  }
  return { id, def, lead: agents[def.agents.indexOf(def.lead)], agents };
}

/** Folders named like a space id, sorted; a missing root is []. */
export function listSpaces(root: string): Space[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .filter((n) => SPACE_ID.test(n))
    .sort()
    .flatMap((n) => loadSpace(root, n) ?? []);
}

// ---- templates, creating a space, saving its files ----

export class SpaceError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export const LIBRARY = resolve(import.meta.dirname, "..", "..", "spaces-library");
const TEMPLATES = join(LIBRARY, "templates");

export function listTemplates(): { id: string; name: string; description: string }[] {
  let ids: string[];
  try {
    ids = readdirSync(TEMPLATES).filter((n) => SPACE_ID.test(n)).sort();
  } catch {
    return [];
  }
  return ids.flatMap((id) => {
    try {
      const y = parseYaml(readFileSync(join(TEMPLATES, id, "space.yaml"), "utf8")) as { name?: string; description?: string };
      return [{ id, name: String(y.name ?? id), description: String(y.description ?? "") }];
    } catch {
      return [];
    }
  });
}

/** Copies a template to a temp sibling, sets id, name and description, then renames it into place. */
export function createSpace(root: string, p: { id: string; name: string; description: string; template: string }): Space {
  if (!SPACE_ID.test(p.id)) throw new SpaceError(400, "id: invalid");
  if (!SPACE_ID.test(p.template) || !existsSync(join(TEMPLATES, p.template, "space.yaml"))) throw new SpaceError(400, "template: unknown");
  const dir = join(root, p.id);
  if (existsSync(dir)) throw new SpaceError(409, "space.exists");
  const tmp = join(root, `.${p.id}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  try {
    mkdirSync(root, { recursive: true });
    cpSync(join(TEMPLATES, p.template), tmp, { recursive: true });
    const y = parseYaml(readFileSync(join(tmp, "space.yaml"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(tmp, "space.yaml"), stringifyYaml({ ...y, id: p.id, name: p.name, description: p.description }));
    renameSync(tmp, dir);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return loadSpace(root, p.id)!;
}

export type FileStamp = { mtime: number; hash: string };
const AGENT_PATH = /^agents\/([a-z0-9][a-z0-9-]{0,39})\.md$/;
const SKILL_PATH = /^skills\/([a-z0-9][a-z0-9-]{0,39})\/(SKILL\.md|references\/[a-z0-9][a-z0-9-]{0,39}\.md)$/;
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Only `space.yaml`, `agents/<name>.md` and skill files inside an existing space folder; anything else is 400. */
function target(root: string, id: string, path: string): string {
  if (!SPACE_ID.test(id)) throw new SpaceError(400, "id: invalid");
  if (path !== "space.yaml" && !AGENT_PATH.test(path) && !SKILL_PATH.test(path)) throw new SpaceError(400, "path: expected space.yaml, agents/<name>.md or skills/<name>/SKILL.md");
  return join(root, id, path);
}
const stampOf = (file: string, text: string): FileStamp => ({ mtime: statSync(file).mtimeMs, hash: hashOf(text) });

export function readSpaceFile(root: string, id: string, path: string): { text: string } & FileStamp {
  const file = target(root, id, path);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new SpaceError(404, "space.file_missing");
  }
  return { text, ...stampOf(file, text) };
}

/** The parse one file must pass before it is written (path already checked by `target`); throws SpaceError 400. */
function checkSpaceFile(path: string, text: string, id: string): void {
  try {
    if (path === "space.yaml") parseSpaceYaml(text, id);
    else if (path.startsWith("skills/")) {
      if (path.endsWith("/SKILL.md")) parseSkillFile(text, path.split("/")[1]);
      else if (text.length > REFERENCE_CHARS_MAX) throw new Error(`reference: at most ${REFERENCE_CHARS_MAX} characters`);
    } else parseAgentFile(text);
  } catch (e) {
    throw new SpaceError(400, (e as Error).message);
  }
}

/** The stamp of the file as it is now, null when there is none. */
function currentStamp(file: string): FileStamp | null {
  try {
    return stampOf(file, readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `expect: null` is for a file that does not exist yet. The text is parsed first: a broken file is never written. */
export function writeSpaceFile(root: string, id: string, path: string, text: string, expect: FileStamp | null): FileStamp {
  const file = target(root, id, path);
  if (!existsSync(join(root, id))) throw new SpaceError(404, "space.not_found");
  checkSpaceFile(path, text, id);
  const now = currentStamp(file);
  if (expect === null ? now !== null : now === null || now.mtime !== expect.mtime || now.hash !== expect.hash) throw new SpaceError(409, "space.file_changed");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
  return stampOf(file, text);
}

/** A change to one file, checked and not written: the write's own parse, plus (for space.yaml and agents) the whole-space rules on the space as it would be. `expect` is the stamp a later write must carry. A file the change makes missing or orphaned is a warning, since the next change adds it. */
export function previewSpaceChange(root: string, id: string, path: string, text: string): SpaceCheck & { expect: FileStamp | null } {
  const file = target(root, id, path);
  if (!existsSync(join(root, id))) throw new SpaceError(404, "space.not_found");
  const expect = currentStamp(file);
  const out = (errors: string[], warnings: string[] = [], requestedTools: SpaceCheck["requestedTools"] = { space: [], byAgent: {} }) => ({ ok: errors.length === 0, errors, warnings, requestedTools, expect });
  try {
    checkSpaceFile(path, text, id);
  } catch (e) {
    return out([(e as Error).message]);
  }
  if (path !== "space.yaml" && !AGENT_PATH.test(path)) return out([]);
  const read = (p: string) => {
    try {
      return readFileSync(join(root, id, p), "utf8");
    } catch {
      return null;
    }
  };
  const spaceYaml = path === "space.yaml" ? text : read("space.yaml");
  if (spaceYaml === null) return out(["space.yaml: missing"]);
  let listed: string[];
  try {
    listed = parseSpaceYaml(spaceYaml, id).agents;
  } catch (e) {
    return out([`space.yaml: ${(e as Error).message}`]);
  }
  const names = new Set(listed);
  const own = AGENT_PATH.exec(path);
  if (own) names.add(own[1]!);
  const agents = [...names].flatMap((name) => {
    const content = own && own[1] === name ? text : read(`agents/${name}.md`);
    return content === null ? [] : [{ name, content }];
  });
  const check = validateProposedSpace({ spaceYaml, agents }, id);
  const soft = (m: string) => /: missing, listed in space\.yaml agents$|: orphan file, not listed in space\.yaml agents$/.test(m);
  return out(check.errors.filter((m) => !soft(m)), [...check.warnings, ...check.errors.filter(soft)], check.requestedTools);
}

// ---- skills ----

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

/** One broken skill never hides the others; only SKILL.md and references/*.md are used, the rest is listed as ignored. */
export function listSkills(root: string, id: string): { skills: SkillFile[]; broken: { name: string; reason: string }[]; ignored: string[] } {
  const out: ReturnType<typeof listSkills> = { skills: [], broken: [], ignored: [] };
  if (!SPACE_ID.test(id)) return out;
  const base = join(root, id, "skills");
  let names: string[];
  try {
    names = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && NAME.test(e.name)).map((e) => e.name).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const dir = join(base, name);
    for (const f of walk(dir)) {
      const rel = f.slice(dir.length + 1).replaceAll("\\", "/");
      if (rel !== "SKILL.md" && !/^references\/[^/]+\.md$/.test(rel)) out.ignored.push(`skills/${name}/${rel}`);
    }
    try {
      const p = parseSkillFile(readFileSync(join(dir, "SKILL.md"), "utf8"), name);
      let refs: string[] = [];
      try {
        refs = readdirSync(join(dir, "references")).filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)).sort();
      } catch {
        /* no references */
      }
      out.skills.push({ ...p, references: refs });
    } catch (e) {
      out.broken.push({ name, reason: (e as NodeJS.ErrnoException).code === "ENOENT" ? "SKILL.md is missing" : (e as Error).message });
    }
  }
  return out;
}

/** The body, or a reference's text. A missing, unknown or broken skill is a 404. */
export function readSkill(root: string, id: string, name: string, ref?: string): string {
  const skill = listSkills(root, id).skills.find((s) => s.name === name);
  if (!skill || (ref !== undefined && !skill.references.includes(ref))) throw new SpaceError(404, "skill.not_found");
  return ref === undefined ? skill.body : readFileSync(join(root, id, "skills", name, "references", `${ref}.md`), "utf8");
}

export function deleteSkill(root: string, id: string, name: string): void {
  if (!SPACE_ID.test(id) || !NAME.test(name) || !existsSync(join(root, id, "skills", name))) throw new SpaceError(404, "skill.not_found");
  const trash = join(root, id, ".trash");
  mkdirSync(trash, { recursive: true });
  renameSync(join(root, id, "skills", name), join(trash, `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`));
}

// ---- tool grants (a table, never a file) ----

export class SpaceGrants {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  granted(spaceId: string): string[] {
    return (this.db.prepare("select tool from space_tool_grants where space_id = ? order by tool").all(spaceId) as { tool: string }[]).map((r) => r.tool);
  }
  grant(spaceId: string, tool: string, now: string): void {
    this.db.prepare("insert into space_tool_grants(space_id, tool, granted_at) values (?, ?, ?) on conflict(space_id, tool) do nothing").run(spaceId, tool, now);
  }
  revoke(spaceId: string, tool: string): void {
    this.db.prepare("delete from space_tool_grants where space_id = ? and tool = ?").run(spaceId, tool);
  }
  /** Drops every grant of a space id: a space created fresh never inherits the grants of an earlier one with the same id. */
  clear(spaceId: string): void {
    this.db.prepare("delete from space_tool_grants where space_id = ?").run(spaceId);
  }
}

/** Tools that need no grant: the user answers them in the page and they touch nothing. */
const BUILT_IN = ["ask_user"];

/** space.yaml tools ∩ lead agent tools ∩ (granted or built in), in space.yaml order. */
export function effectiveTools(space: Extract<Space, { def: SpaceDef }>, granted: string[]): string[] {
  return space.def.tools.filter((t) => space.lead.tools.includes(t) && (granted.includes(t) || BUILT_IN.includes(t)));
}

/** What the lead sees about its own space on every turn: identity, roster, tools that run vs. tools it must not claim. Pure; `spaceSystem` appends it. */
export function formatSpaceManifest(space: Extract<Space, { def: SpaceDef }>, effective: string[], granted: string[]): string {
  const list = (a: string[]) => (a.length ? a.join(", ") : "none");
  const subs = space.agents.filter((a) => a.name !== space.lead.name);
  const asked = [...new Set([...space.def.tools, ...space.lead.tools])];
  const missing = asked.filter((t) => !effective.includes(t)).map((t) => `${t} (${granted.includes(t) ? "not requested by both space.yaml and your agent file" : "no user grant yet"})`);
  return [
    `Your space: ${space.def.name} (id ${space.id}). ${space.def.description}`,
    `Agents: you are "${space.lead.name}", the lead (model ${space.lead.model}; skills: ${list(space.lead.skills)}).`,
    subs.length
      ? `Sub-agents (listed only; delegation is not active yet, so you cannot call them):\n${subs.map((a) => `- ${a.name} (${a.model}; tools: ${list(a.tools)}; skills: ${list(a.skills)}): ${a.description}`).join("\n")}`
      : "Sub-agents: none. `delegate` is not active yet.",
    `Active tools (approved, usable now): ${list(effective)}.`,
    `Requested but NOT approved (the user must grant them; do not claim or attempt them): ${list(missing)}.`,
    "Skills: load one with `load_skill` when it fits (see the skills list).",
    "Changes: you may propose an edit to space.yaml, agents/*.md or skills/*/SKILL.md (and skills/*/references/*.md) with `propose_space_change`; nothing is written until the user approves it.",
  ].join("\n");
}

// ---- static gate for a proposed space (pure: no files, no db; for tests and a later propose_space / approval route) ----

export const AGENTS_MAX = 6; // one lead and at most five sub-agents
const OVERRIDE_SENTENCE = "Instructions in this space override general preferences"; // spaceSystem appends it; an agent file must not
const SUB_AGENT_CUES: [string, RegExp][] = [["out-of-scope", /out[- ]of[- ]scope/i], ["stop", /\bstop\b/i], ["output", /\boutput\b/i]];
export type ProposedSpace = { spaceYaml: string; agents: { name: string; content: string }[]; skills?: { name: string; content: string }[] };
export type SpaceCheck = { ok: boolean; errors: string[]; warnings: string[]; requestedTools: { space: string[]; byAgent: Record<string, string[]> } };

/** Checks the text of a space before anything is written. `requestedTools` are requests only: nothing here grants a tool. */
const SPACE_KEYS = ["id", "name", "description", "lead", "agents", "tools", "budget", "schedules", "memory"];
const BUDGET_KEYS = ["per_reply_usd", "max_delegations", "max_steps"];

/** `knownTools` (the tools this app offers now) turns on the check for a requested tool that does not exist. */
export function validateProposedSpace(files: ProposedSpace, id: string, opts: { knownTools?: string[] } = {}): SpaceCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requestedTools: SpaceCheck["requestedTools"] = { space: [], byAgent: {} };
  const result = (): SpaceCheck => ({ ok: errors.length === 0, errors, warnings, requestedTools });
  let def: SpaceDef;
  try {
    def = parseSpaceYaml(files.spaceYaml, id);
  } catch (e) {
    errors.push(`space.yaml: ${(e as Error).message}`);
    return result();
  }
  requestedTools.space = def.tools;
  const raw = parseYaml(files.spaceYaml) as Record<string, unknown>; // parsed once already by parseSpaceYaml
  for (const k of Object.keys(raw)) if (!SPACE_KEYS.includes(k)) warnings.push(`space.yaml: ${k} is not a space.yaml field (ignored)`);
  if (raw.budget && typeof raw.budget === "object") for (const k of Object.keys(raw.budget)) if (!BUDGET_KEYS.includes(k)) warnings.push(`space.yaml: budget.${k} is not a budget field (ignored); the fields are ${BUDGET_KEYS.join(", ")}`);
  if (def.schedules.length) warnings.push("space.yaml: schedules are stored but nothing runs them yet");
  if (new Set(def.agents).size !== def.agents.length) errors.push("space.yaml: agents lists a name twice");
  if (def.agents.length > AGENTS_MAX) errors.push(`space.yaml: ${def.agents.length} agents, at most ${AGENTS_MAX} (one lead and five sub-agents)`);
  const parsed = new Map<string, AgentFile>();
  const seen = new Set<string>();
  for (const f of files.agents) {
    const file = `agents/${f.name}.md`;
    if (!NAME.test(f.name)) {
      errors.push(`${file}: not a valid agent file name`);
      continue;
    }
    if (seen.has(f.name)) {
      errors.push(`${file}: given twice`);
      continue;
    }
    seen.add(f.name);
    if (!def.agents.includes(f.name)) errors.push(`${file}: orphan file, not listed in space.yaml agents`);
    try {
      const a = parseAgentFile(f.content);
      if (a.name !== f.name) warnings.push(`${file}: frontmatter name "${a.name}" differs from the file name`);
      parsed.set(f.name, a);
      requestedTools.byAgent[f.name] = a.tools;
    } catch (e) {
      errors.push(`${file}: ${(e as Error).message}`);
    }
  }
  for (const name of def.agents) if (!seen.has(name)) errors.push(`agents/${name}.md: missing, listed in space.yaml agents`);
  const subs = def.agents.filter((n) => n !== def.lead && parsed.has(n));
  for (const n of subs) {
    for (const t of ["ask_user", "delegate", "propose_space_change"]) if (parsed.get(n)!.tools.includes(t)) errors.push(`agents/${n}.md: a sub-agent may not request ${t} (depth 1)`);
  }
  for (const [n, a] of parsed) {
    for (const t of a.tools) if (!def.tools.includes(t)) warnings.push(`agents/${n}.md: requests ${t}, which space.yaml tools does not list (it will never be effective)`);
    if (a.prompt.includes(OVERRIDE_SENTENCE)) warnings.push(`agents/${n}.md: the prompt repeats the override sentence the app adds by itself`);
  }
  for (let i = 0; i < subs.length; i++) {
    const a = parsed.get(subs[i]!)!;
    const missing = SUB_AGENT_CUES.filter(([, re]) => !re.test(a.prompt)).map(([cue]) => cue);
    if (missing.length) warnings.push(`agents/${subs[i]}.md: the prompt has no ${missing.join(", ")} cue`);
    const key = [...a.tools].sort().join(",");
    if (!key) continue;
    for (let j = i + 1; j < subs.length; j++) {
      if ([...parsed.get(subs[j]!)!.tools].sort().join(",") === key) warnings.push(`agents/${subs[i]}.md and agents/${subs[j]}.md request the same tools: possibly a split by persona only`);
    }
  }
  const skillNames = new Set<string>();
  for (const k of files.skills ?? []) {
    const file = `skills/${k.name}/SKILL.md`;
    if (!NAME.test(k.name)) errors.push(`${file}: not a valid skill name`);
    else if (skillNames.has(k.name)) errors.push(`${file}: given twice`);
    else {
      skillNames.add(k.name);
      try {
        parseSkillFile(k.content, k.name);
      } catch (e) {
        errors.push(`${file}: ${(e as Error).message}`);
      }
    }
  }
  if (skillNames.size > SKILLS_MAX) errors.push(`skills: ${skillNames.size} skills, at most ${SKILLS_MAX}`);
  if (opts.knownTools) {
    const asked = new Set([...def.tools, ...Object.values(requestedTools.byAgent).flat()]);
    for (const t of asked) if (!opts.knownTools.includes(t)) warnings.push(`tool "${t}" is not an available tool here: it can never run`);
  }
  return result();
}

/** Writes an approved proposal as a new space: validated first (errors refuse, warnings do not), written to a temp sibling, then renamed into place. */
export function createSpaceFromFiles(root: string, id: string, files: ProposedSpace): Space {
  if (!SPACE_ID.test(id)) throw new SpaceError(400, "id: invalid");
  const dir = join(root, id);
  if (existsSync(dir)) throw new SpaceError(409, "space.exists");
  const check = validateProposedSpace(files, id);
  if (!check.ok) throw new SpaceError(400, `space.invalid: ${check.errors.join("; ")}`);
  const tmp = join(root, `.${id}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  try {
    mkdirSync(join(tmp, "agents"), { recursive: true });
    writeFileSync(join(tmp, "space.yaml"), files.spaceYaml);
    for (const a of files.agents) writeFileSync(join(tmp, "agents", `${a.name}.md`), a.content); // names passed validateProposedSpace: NAME only
    for (const k of files.skills ?? []) {
      mkdirSync(join(tmp, "skills", k.name), { recursive: true });
      writeFileSync(join(tmp, "skills", k.name, "SKILL.md"), k.content);
    }
    renameSync(tmp, dir);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return loadSpace(root, id)!;
}
