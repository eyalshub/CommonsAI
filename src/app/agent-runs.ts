import type { DatabaseSync } from "node:sqlite";

/** One event of a coding-agent run, as the adapter numbers it (spec §5); fields beyond seq and type depend on the type. */
export type AgentEvent = { seq: number; type: string; [k: string]: unknown };

/** The coding-agent runs of app chats and their events (schema 18). Text is masked before it is stored. */
export class AgentRunStore {
  private readonly db: DatabaseSync;
  private readonly mask: (t: string) => string;
  constructor(db: DatabaseSync, mask: (t: string) => string) {
    this.db = db;
    this.mask = mask;
  }

  begin(r: { id: string; chatId: string; agent: string; project: string; model: string }): void {
    this.db.prepare("insert into agent_runs(id, chat_id, agent, project, model, status, started_at) values (?, ?, ?, ?, ?, 'running', ?)")
      .run(r.id, r.chatId, r.agent, r.project, r.model, new Date().toISOString());
  }

  /** False when this seq is already stored: a re-attached stream repeats nothing. */
  event(runId: string, e: AgentEvent): boolean {
    const r = this.db.prepare("insert or ignore into agent_events(run_id, seq, type, data_json) values (?, ?, ?, ?)").run(runId, e.seq, e.type, this.mask(JSON.stringify(e)));
    if (r.changes === 0) return false;
    if (e.type === "started" && typeof e.branch === "string") this.db.prepare("update agent_runs set branch = ? where id = ?").run(e.branch, runId);
    return true;
  }

  finish(runId: string, done: AgentEvent): void {
    const files = this.db.prepare("select data_json from agent_events where run_id = ? and type = 'changed' order by seq desc limit 1").get(runId) as { data_json: string } | undefined;
    const n = (v: unknown) => (typeof v === "number" ? v : null);
    const outcome = String(done.outcome ?? "error");
    this.db.prepare(`update agent_runs set status = ?, finished_at = ?, duration_ms = ?, turns = ?, usage_json = ?, cost_usd = ?, files_changed = ?, summary = ?
      where id = ? and status = 'running'`).run(
      outcome === "success" ? "done" : ["error", "stopped", "timeout", "lost"].includes(outcome) ? outcome : "error",
      new Date().toISOString(), n(done.duration_ms), n(done.turns), done.usage ? JSON.stringify(done.usage) : null, n(done.cost_usd),
      files ? (JSON.parse(files.data_json).files ?? []).length : 0, typeof done.summary === "string" ? this.mask(done.summary) : null, runId,
    );
  }

  lastSeq(runId: string): number {
    return (this.db.prepare("select coalesce(max(seq), 0) as s from agent_events where run_id = ?").get(runId) as { s: number }).s;
  }

  events(chatId: string): AgentEvent[] {
    return (this.db.prepare("select e.data_json from agent_events e join agent_runs r on r.id = e.run_id where r.chat_id = ? order by r.started_at, e.seq").all(chatId) as { data_json: string }[])
      .map((r) => JSON.parse(r.data_json) as AgentEvent);
  }

  /** The chat's finished runs, oldest first, each with its events: what a reopened chat replays to show the run's state line and steps. */
  runs(chatId: string): { id: string; status: string; started_at: string; finished_at: string; events: AgentEvent[] }[] {
    const rows = this.db.prepare("select id, status, started_at, finished_at from agent_runs where chat_id = ? and finished_at is not null order by started_at").all(chatId) as { id: string; status: string; started_at: string; finished_at: string }[];
    const ev = this.db.prepare("select data_json from agent_events where run_id = ? order by seq");
    return rows.map((r) => ({ ...r, events: (ev.all(r.id) as { data_json: string }[]).map((e) => JSON.parse(e.data_json) as AgentEvent) }));
  }

  open(): { id: string; chatId: string }[] {
    return (this.db.prepare("select id, chat_id from agent_runs where status = 'running' order by started_at").all() as { id: string; chat_id: string }[]).map((r) => ({ id: r.id, chatId: r.chat_id }));
  }
}
