import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { Config } from "./config.ts";

export const SPACE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const spaceProject = (id: string) => `space:${id}`;
export const isSpaceProject = (p: string | null) => p !== null && p.startsWith("space:");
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
  schedules: z.array(z.unknown()).default([]),
});

const why = (e: z.ZodError) => e.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");

export function parseAgentFile(text: string): AgentFile {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("no frontmatter: the file must start with a --- block");
  let fm: unknown;
  try {
    fm = parseYaml(m[1]);
  } catch (e) {
    throw new Error(`frontmatter is not valid YAML: ${(e as Error).message}`);
  }
  const r = AgentSchema.safeParse(fm ?? {});
  if (!r.success) throw new Error(why(r.error));
  const { name, description, model, tools, skills, max_turns } = r.data;
  return { name, description, model, tools, skills, max_turns, prompt: m[2] };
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

export const LIBRARY = resolve(import.meta.dirname, "..", "spaces-library");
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
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Only `space.yaml` and `agents/<name>.md` inside an existing space folder; anything else is 400. */
function target(root: string, id: string, path: string): string {
  if (!SPACE_ID.test(id)) throw new SpaceError(400, "id: invalid");
  if (path !== "space.yaml" && !AGENT_PATH.test(path)) throw new SpaceError(400, "path: expected space.yaml or agents/<name>.md");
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

/** `expect: null` is for a file that does not exist yet. The text is parsed first: a broken file is never written. */
export function writeSpaceFile(root: string, id: string, path: string, text: string, expect: FileStamp | null): FileStamp {
  const file = target(root, id, path);
  if (!existsSync(join(root, id))) throw new SpaceError(404, "space.not_found");
  try {
    if (path === "space.yaml") parseSpaceYaml(text, id);
    else parseAgentFile(text);
  } catch (e) {
    throw new SpaceError(400, (e as Error).message);
  }
  let now: FileStamp | null = null;
  try {
    now = stampOf(file, readFileSync(file, "utf8"));
  } catch {
    /* no such file */
  }
  if (expect === null ? now !== null : now === null || now.mtime !== expect.mtime || now.hash !== expect.hash) throw new SpaceError(409, "space.file_changed");
  mkdirSync(join(root, id, "agents"), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
  return stampOf(file, text);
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
}

/** space.yaml tools ∩ lead agent tools ∩ granted, in space.yaml order. */
export function effectiveTools(space: Extract<Space, { def: SpaceDef }>, granted: string[]): string[] {
  return space.def.tools.filter((t) => space.lead.tools.includes(t) && granted.includes(t));
}
