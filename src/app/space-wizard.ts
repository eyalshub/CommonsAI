import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { LIBRARY, parseAgentFile, validateProposedSpace, type ProposedSpace, type SpaceCheck } from "./spaces.ts";

export type Proposal = { summary: string; assumptions: string[]; files: { space_yaml: string; agents: { name: string; content: string }[] }; check: SpaceCheck; model: string; cost_usd: number | null; calls: number };
export type Ask = (system: string, user: string) => Promise<{ text: string; model: string; costUsd: number | null; stopReason?: string | null }>;

export class WizardError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** The architect's prompt, read from the template on every call: editing architect.md changes the wizard. */
export const architectPrompt = (): string => parseAgentFile(readFileSync(join(LIBRARY, "templates", "space-architect", "agents", "architect.md"), "utf8")).prompt;

const addendum = (knownTools?: string[]) => `
## This run

This is a single call: nobody answers questions, so \`ask_user\` is not available. List every open point under \`assumptions\` and go on.
Reply with one JSON object only, no text around it, with exactly these fields:
{ "summary": string, "assumptions": string[], "space_yaml": string (the whole space.yaml), "agents": [{ "name": string, "content": string (the whole agents/<name>.md) }] }
The summary holds the goal, why this many agents, the trigger of each sub-agent and the requested permissions. The space id is the one in the user's message.
${
  knownTools
    ? `Request only tools from this list, spelled exactly: ${knownTools.join(", ")}. There is no tool that reads or writes files, lists folders or runs code: a space cannot keep files, so do not design around them; keep what must last in the reply or ask the user to keep it.\n`
    : ""
}The budget fields are per_reply_usd, max_delegations, max_steps and no others. Leave schedules empty: nothing runs them yet.`;

const ProposalSchema = z.object({
  summary: z.string().default(""),
  assumptions: z.array(z.string()).default([]),
  space_yaml: z.string(),
  agents: z.array(z.object({ name: z.string(), content: z.string() })),
});

/** The model's reply as a proposal: a bare object, a fenced block, or an object inside prose. Throws a readable reason. */
export function parseProposal(text: string): z.infer<typeof ProposalSchema> {
  const t = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(t)?.[1]?.trim();
  const braces = t.indexOf("{") >= 0 && t.lastIndexOf("}") > t.indexOf("{") ? t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1) : undefined;
  let raw: unknown;
  let found = false;
  for (const c of [t, fenced, braces]) {
    if (c === undefined) continue;
    try {
      raw = JSON.parse(c);
      found = true;
      break;
    } catch {
      /* try the next shape */
    }
  }
  if (!found) throw new Error("no JSON object found");
  const r = ProposalSchema.safeParse(raw);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".") || "reply"}: ${i.message}`).join("; "));
  return r.data;
}

/** The requested id always wins: the model's `id:` line is rewritten. A yaml that does not parse is left for validateProposedSpace to report. */
/** Models copy a colon from the user's description into `description: Review shop-api: ...` unquoted, which YAML refuses (live demo 2026-12-31): quote such a top-level one-line value. */
const quoteColons = (yaml: string) => yaml.replace(/^(name|description): (?!["'|>])(.*: .*)$/gm, (_, key: string, value: string) => `${key}: ${JSON.stringify(value)}`);

function withId(spaceYaml: string, id: string): string {
  for (const text of [spaceYaml, quoteColons(spaceYaml)]) {
    try {
      const y = parseYaml(text);
      return y && typeof y === "object" && !Array.isArray(y) ? stringifyYaml({ ...(y as object), id }) : spaceYaml;
    } catch {
      // not YAML as written: try once with the colons quoted
    }
  }
  return spaceYaml;
}

/** One call to the architect, one retry on an unreadable reply; the proposal is checked, never repaired, never written. */
export async function proposeSpace(ask: Ask, req: { description: string; id: string }, opts: { prompt?: string; knownTools?: string[] } = {}): Promise<Proposal> {
  const system = `${(opts.prompt ?? architectPrompt()).trim()}\n${addendum(opts.knownTools)}`;
  const user = `Space id: ${req.id}\n\nDescription:\n${req.description}`;
  let model = "";
  let cost: number | null = null;
  let calls = 0;
  let failure = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await ask(system, attempt === 0 ? user : `${user}\n\nYour last reply was not valid: ${failure}. Reply with the JSON object only.`);
    calls++;
    model = r.model;
    if (r.costUsd !== null) cost = (cost ?? 0) + r.costUsd;
    if (r.stopReason === "max_tokens" || r.stopReason === "length") throw new WizardError(502, "wizard.truncated"); // a retry would hit the same limit: no second paid call
    try {
      const p = parseProposal(r.text);
      const files: ProposedSpace = { spaceYaml: withId(p.space_yaml, req.id), agents: p.agents };
      return { summary: p.summary, assumptions: p.assumptions, files: { space_yaml: files.spaceYaml, agents: files.agents }, check: validateProposedSpace(files, req.id, opts.knownTools ? { knownTools: opts.knownTools } : {}), model, cost_usd: cost, calls };
    } catch (e) {
      failure = (e as Error).message;
    }
  }
  throw new WizardError(502, "wizard.unparseable");
}
