import type { Config } from "../core/config.ts";
import { isSpaceProject, UNASSIGNED } from "./store.ts";

/** The `project` values of `config.clients`: a profile's default project, which memory reads as no project. */
export const profileDefaults = (config: Config): string[] => Object.values(config.clients).flatMap((p) => (p.project ? [p.project] : []));

/** The project memory reads and writes under: null (the user level) for a profile default, the project otherwise. */
export const memoryProject = (project: string | null, defaults: string[]): string | null => (project !== null && defaults.includes(project) ? null : project);

/** Why a person may not file a memory under this name, or null when they may. */
export function projectNameError(name: string, defaults: string[]): string | null {
  if (!name.trim()) return "an empty name";
  if (isSpaceProject(name)) return "a space: name belongs to a space";
  if (defaults.includes(name)) return `${name} is a profile default, which memory reads as no project`;
  return name === UNASSIGNED ? `${UNASSIGNED} is reserved for memories with no project yet` : null;
}
