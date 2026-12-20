import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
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
