import type { Config } from "../core/config.ts";

/** The `project` values of `config.clients`: a profile's default project, which memory reads as no project. */
export const profileDefaults = (config: Config): string[] => Object.values(config.clients).flatMap((p) => (p.project ? [p.project] : []));

/** The project memory reads and writes under: null (the user level) for a profile default, the project otherwise. */
export const memoryProject = (project: string | null, defaults: string[]): string | null => (project !== null && defaults.includes(project) ? null : project);
