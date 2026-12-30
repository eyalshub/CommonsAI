import { DatabaseSync } from "node:sqlite";

/** Why admission refused a candidate (Stage 2 spec §6): the deterministic rules, then the judge's; the memories.reject_reason check is built from this list. */
export const REJECT_REASONS = ["ungrounded", "wrong_subject", "too_vague", "duplicate", "world_fact", "task_state", "one_off", "needs_project", "unsafe", "other"] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

// Column names are a contract with later milestones: they add tables, never rename.
const SCHEMA = `
create table if not exists conversations(
  id text primary key, session_id text, conversation_key text not null, client text not null, client_version text,
  project text, bound_model text, bound_at text, first_at text not null, last_at text not null,
  request_count integer not null default 0, turn_count integer not null default 0,
  reflected_through integer not null default 0, reflecting_since text, last_failure text);
create table if not exists requests(
  id text primary key, conversation_id text not null references conversations(id), seq integer not null,
  at text not null, endpoint text not null, origin text not null default 'client', purpose text,
  requested_model text not null, served_model text not null, served_provider text not null, stream integer not null,
  request_json text, response_json text, delta_json text,
  usage_input integer, usage_output integer, cache_read integer, cache_write integer, cost_usd real,
  first_byte_ms integer, duration_ms integer not null, stop_reason text, turn_id text, switched_from text,
  compare_group text, error_json text, unique(conversation_id, seq));
create table if not exists turns(
  id text primary key, conversation_id text not null references conversations(id), idx integer not null,
  started_seq integer not null, ended_seq integer, prompt_text text, status text not null check (status in ('open','completed','abandoned')));
create table if not exists tool_calls(
  request_id text not null references requests(id), tool_use_id text not null, name text not null, arguments_json text,
  result_request_id text references requests(id), result_text text, primary key(request_id, tool_use_id));
create table if not exists memories(
  id text primary key,
  kind text not null check (kind in ('fact','preference','procedure','contact')),
  project text,
  title text not null, content text not null,
  state text not null default 'active' check (state in ('active','scheduled','superseded')),
  valid_from text not null, superseded_by text references memories(id),
  confidence integer not null check (confidence between 0 and 100),
  source_conversation_id text, recorded_by text, embedding blob,
  created_at text not null, updated_at text not null, last_reviewed_at text);
create index if not exists memories_project_state on memories(project, state);
create virtual table if not exists memories_fts using fts5(title, content, content='memories', content_rowid='rowid');
create trigger if not exists memories_ai after insert on memories begin
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
create trigger if not exists memories_ad after delete on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
end;
create trigger if not exists memories_au after update of title, content on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
create table if not exists memory_audit(
  id text primary key, memory_id text not null, action text not null, reason text,
  before_json text, after_json text, at text not null);
create table if not exists context_blocks(
  conversation_id text not null references conversations(id), turn_key text not null,
  block text not null, item_ids text not null, created_at text not null,
  primary key (conversation_id, turn_key));
create table if not exists reflection_runs(
  id text primary key, conversation_id text not null references conversations(id), at text not null,
  from_turn integer not null, to_turn integer not null, turns integer not null,
  memories_returned integer not null, saved integer not null, unchanged integer not null, failed integer not null,
  parse_ok integer not null, attempts integer not null,
  failure text check (failure in ('parse','save','call')),
  model text not null, usage_input integer, usage_output integer, ms integer not null);
create index if not exists reflection_runs_conv on reflection_runs(conversation_id, from_turn);
create table if not exists memory_saves(
  source_conversation_id text not null, idempotency_key text not null,
  memory_id text not null, outcome text not null, at text not null,
  primary key (source_conversation_id, idempotency_key));
`;

export const SCHEMA_VERSION = 20; // 20 = chats.project (memory scopes); 19 = reject_reason needs_project; 18 = agent_runs + agent_events (coding agent bridge, C6); 17 = reject_reason unsafe; 16 = chat_files (Documents Stage 1); 15 = request_meta.outbound_masked, pii_json, tool_result_secrets, pii_skipped (Outbound hardening Stage A); 14 = memories: rejected state, kinds identity/project/constraint, quote, reject_reason; memory_audit_meta source direct; reflection_runs.rejected; 13 = chats.space_id + space_tool_grants (Agent Spaces); 12 = request_meta.switch_reason + the request_gaps view; 8 = Jev router; 9 = Commons App chat store; 10 = chat_runs, the @read run record; 11 = chat_tasks (Guardrails' tables were cut 2026-12-13 and take the next free number if they return; user 2026-12-14)

// M6 spec §9.1, exactly as written there; the legacy run owns every row written before M6 (runs.ts LEGACY_RUN)
const MIGRATION_1 = `
create table if not exists engine_runs(id text primary key, kind text not null check (kind in ('serve','cli')), command text,
  started_at text not null, version text not null, git_sha text, config_hash text not null, price_json text not null);
create table if not exists events(id text primary key, at text not null, run_id text not null references engine_runs(id),
  kind text not null, code text, owner text, retry text, message text,
  conversation_id text, request_id text, ref_id text, json text);
create table if not exists request_meta(request_id text primary key references requests(id), run_id text not null,
  ok integer not null, profile text, identity_source text, route_source text, provider_kind text not null,
  translated integer not null default 0, parse_fault text, dropped_fields text, lost_race integer not null default 0,
  commons_ms integer, identity_ms integer, route_ms integer, context_ms integer, embed_ms integer,
  redactions integer, ui_memory integer not null default 0, reflection_run_id text);
create table if not exists conversation_meta(conversation_id text primary key references conversations(id),
  profile text, first_text_hash text,
  project_source text not null check (project_source in ('header','cwd','profile','none','unknown')));
create table if not exists memory_audit_meta(audit_id text primary key references memory_audit(id),
  source text not null check (source in ('cli','dashboard','correction','reflection','maintenance')));
create table if not exists context_items(request_id text not null references requests(id), memory_id text not null,
  rank integer not null, score real not null, cosine real, keyword real,
  injected integer not null, primary key (request_id, memory_id));
create table if not exists save_decisions(id text primary key, at text not null, run_id text not null, source text not null,
  reflection_run_id text, memory_id text, outcome text, relationship text,
  judge text, judge_ms integer, candidates integer, best_json text, error_code text);
create table if not exists reflection_run_meta(reflection_run_id text primary key references reflection_runs(id),
  prompt_hash text not null, raw_reply_path text);
create table if not exists annotations(id text primary key, target_kind text not null
    check (target_kind in ('request','turn','conversation','memory','reflection_run')),
  target_id text not null,
  label text not null check (label in ('bad_answer','wrong_memory_injected','missed_memory','memory_wrong',
    'memory_should_not_exist','slow','too_expensive','wrong_model','good_example','other')),
  ref_id text, note text, compare_group text,
  status text not null default 'open' check (status in ('open','resolved','wont_fix')),
  resolution text, created_at text not null, resolved_at text);
create table if not exists eval_runs(id text primary key, at text not null, run_id text not null, source text not null, cases integer not null,
  passed integer not null);
create table if not exists eval_results(eval_run_id text not null, annotation_id text not null, passed integer, detail_json text,
  primary key (eval_run_id, annotation_id));
create index if not exists requests_metrics on requests(origin, purpose, endpoint, stream, at, conversation_id, served_model,
  switched_from, usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms);
create index if not exists events_kind_at on events(kind, at);
create index if not exists events_code_at on events(code, at);
create index if not exists context_items_memory on context_items(memory_id);
create index if not exists save_decisions_memory on save_decisions(memory_id, at);
create index if not exists memory_audit_memory_at on memory_audit(memory_id, at);
create index if not exists annotations_target on annotations(target_kind, target_id);
insert or ignore into engine_runs(id, kind, command, started_at, version, git_sha, config_hash, price_json)
  values ('run_legacy', 'cli', 'legacy', strftime('%Y-%m-%dT%H:%M:%fZ'), 'pre-M6', null, '', '{}');
insert or ignore into request_meta(request_id, run_id, ok, provider_kind)
  select id, 'run_legacy', error_json is null, 'unknown' from requests;
insert or ignore into conversation_meta(conversation_id, project_source) select id, 'unknown' from conversations;
`;

// Stage 3a review: the context status as a column (metrics never read delta_json), and covering indexes so dashboard lists and metrics
// never walk a row's body overflow pages: one by time (windows), one by conversation (per-conversation figures, timelines)
const MIGRATION_2 = `
alter table request_meta add column context_status text;
update request_meta set context_status = (select json_extract(r.delta_json, '$.context.status') from requests r where r.id = request_meta.request_id);
create index if not exists requests_window on requests(at, origin, purpose, endpoint, conversation_id, seq, id, served_model, served_provider, stream,
  usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, switched_from);
create index if not exists requests_conversation on requests(conversation_id, seq, id, at, endpoint, origin, purpose, requested_model, served_model,
  served_provider, stream, usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, stop_reason, turn_id, switched_from, compare_group);
create index if not exists turns_start on turns(conversation_id, started_seq);
create index if not exists request_meta_reflection on request_meta(reflection_run_id) where reflection_run_id is not null;
`;

// Stage 3b: the annotation label check gains memory_baseline (spec change b09f47c). SQLite cannot alter a check, so the table is rebuilt:
// same columns in the same order, rows copied, its index recreated
const MIGRATION_3 = `
drop table if exists annotations_v3;
create table annotations_v3(id text primary key, target_kind text not null
    check (target_kind in ('request','turn','conversation','memory','reflection_run')),
  target_id text not null,
  label text not null check (label in ('bad_answer','wrong_memory_injected','missed_memory','memory_wrong',
    'memory_should_not_exist','slow','too_expensive','wrong_model','good_example','memory_baseline','other')),
  ref_id text, note text, compare_group text,
  status text not null default 'open' check (status in ('open','resolved','wont_fix')),
  resolution text, created_at text not null, resolved_at text);
insert into annotations_v3 select * from annotations;
drop table annotations;
alter table annotations_v3 rename to annotations;
create index if not exists annotations_target on annotations(target_kind, target_id);
`;

// M10.6 §3: request shape and full tool-result columns (NULL on older rows), and the annotation label check gains benchmark (rebuilt as in MIGRATION_3)
const MIGRATION_4 = `
alter table request_meta add column tools_offered integer;
alter table request_meta add column tools_bytes integer;
alter table request_meta add column system_bytes integer;
alter table request_meta add column tools_names text;
alter table tool_calls add column result_chars integer;
alter table tool_calls add column result_error integer check (result_error in (0, 1));
drop table if exists annotations_v4;
create table annotations_v4(id text primary key, target_kind text not null
    check (target_kind in ('request','turn','conversation','memory','reflection_run')),
  target_id text not null,
  label text not null check (label in ('bad_answer','wrong_memory_injected','missed_memory','memory_wrong',
    'memory_should_not_exist','slow','too_expensive','wrong_model','good_example','memory_baseline','benchmark','other')),
  ref_id text, note text, compare_group text,
  status text not null default 'open' check (status in ('open','resolved','wont_fix')),
  resolution text, created_at text not null, resolved_at text);
insert into annotations_v4 select * from annotations;
drop table annotations;
alter table annotations_v4 rename to annotations;
create index if not exists annotations_target on annotations(target_kind, target_id);
`;

// Stage 3c: the dashboard's scans that are not by request time, bounded (conversation_splits, stale_open_turns, the baseline pool, compare groups,
// a conversation's or a request's events, first_message_collisions). Indexes only,
// so no schema version: created on every open when missing (a first open of a large database builds them once)
const DASHBOARD_INDEXES = `
create index if not exists conversations_first_at on conversations(first_at);
create index if not exists conversations_last_at on conversations(last_at);
create index if not exists turns_open on turns(conversation_id, started_seq) where status = 'open';
create index if not exists context_items_injected on context_items(request_id) where injected = 1;
create index if not exists requests_compare on requests(compare_group, at, id, conversation_id, seq, endpoint, origin, purpose, requested_model, served_model,
  served_provider, stream, usage_input, usage_output, cache_read, cache_write, cost_usd, first_byte_ms, duration_ms, stop_reason, turn_id, switched_from)
  where compare_group is not null;
create index if not exists events_conversation on events(conversation_id, at);
create index if not exists events_request on events(request_id);
create index if not exists conversation_meta_first_text on conversation_meta(profile, first_text_hash);
`;

// M11 §6.4 + Amendment A: one row per smart-routing bind or upgrade of a commons-auto chat; no message text, only the reason
const MIGRATION_5 = `
create table if not exists route_decisions (
  id text primary key,
  conversation_id text not null references conversations(id),
  at text not null,
  tier text not null check (tier in ('fast','balanced','code','deep')),
  model text not null,
  decided_by text not null check (decided_by in ('model','rules','cap','upgrade','signal')),
  reason text not null,
  confidence real,
  classifier_request_id text
);
create index if not exists route_decisions_conv on route_decisions(conversation_id, at);
create index if not exists route_decisions_at on route_decisions(at);
`;

// Routing ladder §6.2–§6.4: nullable ladder fields on a decision (M11 rows stay valid), one row per outcome grading, reflection's missing-outcome count
const MIGRATION_6 = `
alter table route_decisions add column family text;
alter table route_decisions add column score integer;
alter table route_decisions add column rung integer;
alter table route_decisions add column pool text;
alter table route_decisions add column pick text check (pick in ('random','only','stepped_up'));
alter table route_decisions add column classifier_model text;
alter table route_decisions add column classifier_prompt text;
alter table reflection_runs add column outcome_missing integer;
create table if not exists route_outcomes (
  id text primary key,
  conversation_id text not null references conversations(id),
  decision_id text references route_decisions(id),
  at text not null,
  source text not null check (source in ('reflection','judge','person')),
  model_graded text not null,
  task text not null check (task in ('done','partial','failed','unclear')),
  label_ok integer check (label_ok in (0,1)),
  note text,
  grader_model text,
  reflection_run_id text,
  cost_usd real
);
create index if not exists route_outcomes_conv on route_outcomes(conversation_id, at);
`;

// Memory Stage 1 §3: a turn is its user message, (turn_key, user_index); rows before 7 keep null and never match a new pair
const MIGRATION_7 = `
alter table turns add column turn_key text;
alter table turns add column user_index integer;
`;


// Jev router §8: one row per Jev call (no message text) and four nullable decision columns. Schema 8 (2026-11-29).
const MIGRATION_JEV = `
create table if not exists route_judgments (
  id text primary key,
  conversation_id text not null references conversations(id),
  at text not null,
  kind text not null check (kind in ('first','turn')),
  model text,
  prompt text not null,
  ok integer not null check (ok in (0,1)),
  error text,
  ms integer not null,
  input_tokens integer,
  cost_usd real,
  family text,
  family_p text,
  p text,
  score real,
  confidence real,
  opener real,
  cheap_fails real,
  new_task real,
  rung integer,
  bound_rung integer,
  acted text not null check (acted in ('bind','provisional','rebind','upgrade','shadow_down','none','failed'))
);
create index if not exists route_judgments_conv on route_judgments(conversation_id, at);
create index if not exists route_judgments_at on route_judgments(at);
alter table route_decisions add column judgment_id text;
alter table route_decisions add column provisional integer;
alter table route_decisions add column weighting text check (weighting in ('uniform','price'));
alter table route_decisions add column borrowed integer;
`;

/** Commons App Stage 2 (G3): chats and their message tree; text parts are stored masked (D1), deleted chats are soft-deleted. */
const MIGRATION_CHATS = `
create table if not exists chats(id text primary key, conversation_id text not null, title text, created_at text not null,
  updated_at text not null, deleted_at text, last_model text);
create index if not exists chats_updated on chats(updated_at);
create table if not exists chat_messages(id text primary key, chat_id text not null references chats(id), parent_id text references chat_messages(id),
  role text not null check (role in ('user','assistant')), parts_json text not null, redact_count integer not null default 0,
  request_id text, model text, status text not null check (status in ('done','stopped','error')), created_at text not null);
create index if not exists chat_messages_chat on chat_messages(chat_id, created_at);
`;

/** Commons App Stage 3 (§10a): one row per @read run of the agent, so a reply that ends after the tab closed is still shown. */
const MIGRATION_RUNS = `
create table if not exists chat_runs(id text primary key, chat_id text not null references chats(id), parent_id text, request_id text,
  status text not null check (status in ('running','done','failed')), started_at text not null, finished_at text, error text);
create index if not exists chat_runs_chat on chat_runs(chat_id, started_at);
`;

/** Coding agent bridge (schema 18): one row per coding-agent run (a task sent from an app chat to an adapter), and its numbered events. */
const MIGRATION_AGENT_RUNS = `
create table if not exists agent_runs(id text primary key, chat_id text not null references chats(id), agent text not null, project text not null,
  model text not null, branch text, status text not null check (status in ('running','done','error','stopped','timeout','lost')),
  started_at text not null, finished_at text, duration_ms integer, turns integer, usage_json text, cost_usd real, files_changed integer, summary text);
create index if not exists agent_runs_chat on agent_runs(chat_id, started_at);
create table if not exists agent_events(run_id text not null references agent_runs(id), seq integer not null, type text not null,
  data_json text not null, primary key (run_id, seq));
`;

/** Commons App parity 1 (Task 5): the tasks a chat's model keeps with create_tasks and update_task. */
const MIGRATION_TASKS = `
create table if not exists chat_tasks(id text primary key, chat_id text not null references chats(id), title text not null,
  status text not null check (status in ('open','done')), created_at text not null, updated_at text not null);
create index if not exists chat_tasks_chat on chat_tasks(chat_id, created_at);
`;

/**
 * Wave 0: why a request's switched_from is set (record.ts SwitchReason; NULL when switched_from is NULL; no check, so Wave 1's cache_cold and downgrade need no migration), and
 * request_gaps, read-only: gap_ms = the previous request's end (at + duration_ms) to this one's at, in the same conversation by seq (NULL on its first).
 */
const MIGRATION_SWITCH = `
alter table request_meta add column switch_reason text;
create view if not exists request_gaps as
select id as request_id, conversation_id, seq, at, origin, served_model, usage_input, cache_read, cache_write,
  cast(round((julianday(at) - julianday(lag(at) over w)) * 86400000 - lag(duration_ms) over w) as integer) as gap_ms
from requests window w as (partition by conversation_id order by seq);
`;

/** Agent Spaces Stage 1: a chat's space (set on insert only) and the tools the user approved per space; never from files. */
const MIGRATION_SPACES = `
alter table chats add column space_id text;
create table if not exists space_tool_grants(space_id text not null, tool text not null, granted_at text not null, primary key(space_id, tool));
`;

/** Memory scopes: the project a chat outside a space was given, null for none; the newest turn that names one sets it. */
const MIGRATION_CHAT_PROJECT = `
alter table chats add column project text;
`;

/** Documents Stage 1: the text of a file attached in a chat, extracted and masked once; read only through its own chat. */
const MIGRATION_FILES = `
create table if not exists chat_files(id text primary key, chat_id text not null, name text not null, kind text not null,
  bytes integer not null, chars integer not null, pages integer, sha256 text not null, text text not null, created_at text not null);
create index if not exists chat_files_chat on chat_files(chat_id);
`;

/** The memories table rebuilt with today's checks (SQLite cannot alter one): rowids kept for the FTS index, its triggers and index made again. `extra`: columns the older table has beyond schema 13's. */
const rebuildMemories = (extra = "") => `
drop table if exists memories_new;
create table memories_new(
  id text primary key,
  kind text not null check (kind in ('fact','preference','procedure','contact','identity','project','constraint')),
  project text,
  title text not null, content text not null,
  state text not null default 'active' check (state in ('active','scheduled','superseded','rejected')),
  valid_from text not null, superseded_by text references memories(id),
  confidence integer not null check (confidence between 0 and 100),
  source_conversation_id text, recorded_by text, embedding blob,
  created_at text not null, updated_at text not null, last_reviewed_at text,
  quote text, reject_reason text check (reject_reason in (${REJECT_REASONS.map((r) => `'${r}'`).join(",")})));
insert into memories_new(rowid, id, kind, project, title, content, state, valid_from, superseded_by, confidence, source_conversation_id, recorded_by, embedding, created_at, updated_at, last_reviewed_at${extra})
  select rowid, id, kind, project, title, content, state, valid_from, superseded_by, confidence, source_conversation_id, recorded_by, embedding, created_at, updated_at, last_reviewed_at${extra} from memories;
drop table memories;
alter table memories_new rename to memories;
create index if not exists memories_project_state on memories(project, state);
create trigger if not exists memories_ai after insert on memories begin
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
create trigger if not exists memories_ad after delete on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
end;
create trigger if not exists memories_au after update of title, content on memories begin
  insert into memories_fts(memories_fts, rowid, title, content) values ('delete', old.rowid, old.title, old.content);
  insert into memories_fts(rowid, title, content) values (new.rowid, new.title, new.content);
end;
insert into memories_fts(memories_fts) values ('rebuild');
`;

/**
 * Memory Stage 2 (admission): memories gains the kinds identity/project/constraint, the state rejected, and quote + reject_reason; memory_audit_meta.source gains direct;
 * reflection_runs.rejected. SQLite cannot alter a check, so both tables are rebuilt as in MIGRATION_3, memories with its rowid (the FTS index keys on it), its three
 * triggers and index recreated, and the FTS index rebuilt. migrateTo runs it with foreign keys off (SQLite's rebuild procedure): dropping the old parent would otherwise fail the superseded_by self-reference.
 */
const MIGRATION_ADMISSION = `${rebuildMemories()}drop table if exists memory_audit_meta_v14;
create table memory_audit_meta_v14(audit_id text primary key references memory_audit(id),
  source text not null check (source in ('cli','dashboard','correction','reflection','maintenance','direct')));
insert into memory_audit_meta_v14 select audit_id, source from memory_audit_meta;
drop table memory_audit_meta;
alter table memory_audit_meta_v14 rename to memory_audit_meta;
alter table reflection_runs add column rejected integer not null default 0;
`;

/** memories.reject_reason gains `unsafe`. */
const MIGRATION_UNSAFE = rebuildMemories(", quote, reject_reason");

/** memories.reject_reason gains `needs_project`. */
const MIGRATION_NEEDS_PROJECT = rebuildMemories(", quote, reject_reason");

/** Outbound hardening Stage A: what the outbound sensors saw on one request (NULL on older rows and when the sensor is off). pii_json = kinds and counts only, never a value. */
const MIGRATION_OUTBOUND = `
alter table request_meta add column outbound_masked integer;
alter table request_meta add column pii_json text;
alter table request_meta add column tool_result_secrets integer;
alter table request_meta add column pii_skipped integer;
`;

const MIGRATIONS = [MIGRATION_1, MIGRATION_2, MIGRATION_3, MIGRATION_4, MIGRATION_5, MIGRATION_6, MIGRATION_7, MIGRATION_JEV, MIGRATION_CHATS, MIGRATION_RUNS, MIGRATION_TASKS, MIGRATION_SWITCH, MIGRATION_SPACES, MIGRATION_ADMISSION, MIGRATION_OUTBOUND, MIGRATION_FILES, MIGRATION_UNSAFE, MIGRATION_AGENT_RUNS, MIGRATION_NEEDS_PROJECT, MIGRATION_CHAT_PROJECT];

/**
 * The base schema and the migrations up to `version`, each once: the version is re-read under the write lock, so a second process opening the file skips it.
 * Exported so a test can build an older file (`migrateTo(db, 3)`).
 */
export function migrateTo(db: DatabaseSync, version: number): void {
  db.exec(SCHEMA);
  db.exec("create table if not exists schema_version(version integer primary key, applied_at text not null)");
  const current = () => (db.prepare("select coalesce(max(version), 0) as v from schema_version").get() as { v: number }).v;
  if (current() >= version) return;
  db.exec("pragma foreign_keys = off"); // a table rebuild (MIGRATION_ADMISSION) drops a parent; the pragma is a no-op inside a transaction
  try {
    db.exec("begin immediate");
    for (let v = current() + 1; v <= version; v++) {
      db.exec(MIGRATIONS[v - 1]!);
      db.prepare("insert into schema_version(version, applied_at) values (?, ?)").run(v, new Date().toISOString());
    }
    db.exec("commit");
  } catch (e) {
    if (db.isTransaction) db.exec("rollback"); // not when begin itself failed (a busy file)
    throw e;
  } finally {
    db.exec("pragma foreign_keys = on");
  }
}

/** Opens (or creates) the SQLite file, its schema and the migrations up to SCHEMA_VERSION. ":memory:" works. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("pragma busy_timeout = 5000"); // a concurrent writer (serve, cost, the cli) waits instead of failing at once
  if (path !== ":memory:") db.exec("pragma journal_mode = wal"); // dashboard reads do not wait for the worker's writes (§11.2)
  migrateTo(db, SCHEMA_VERSION);
  db.exec(DASHBOARD_INDEXES);
  return db;
}
