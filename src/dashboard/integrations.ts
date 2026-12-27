import { priceRequests, type PricedRow } from "../models/cost.ts";
import { createMounts } from "../tools/mcp-client/mount.ts";
import type { DashboardDeps } from "./http.ts";
import type { Window } from "../measure/queries.ts";
import { DASHBOARD_CONVERSATION, DASHBOARD_PURPOSE, PRICED_COLUMNS, PRICED_JOINS, SNAPSHOT_ONLY, spentTodayAll } from "../models/spend.ts";

type Row = PricedRow & { served_provider: string | null; profile: string | null; chat_profile: string | null; ok: number | null };
type CallJson = { server: string; ok: boolean; error?: string };

/** An outside server's error text with no URL (its host only), token or token variable name in it. */
function scrub(text: string, tokenEnv: string | undefined): string {
  let out = text.replace(/https?:\/\/[^\s"'<>]+/g, (u) => {
    try {
      return new URL(u).host;
    } catch {
      return "[url]";
    }
  });
  for (const secret of tokenEnv ? [process.env[tokenEnv], tokenEnv] : []) if (secret) out = out.split(secret).join("[token]");
  return out;
}

/**
 * `GET integrations`: the outside MCP servers and the agent profiles. Main thread only (http.ts MAIN_THREAD): the mount state is in
 * memory there, and the reader worker has none.
 * shortcut: its SQL therefore runs on serve's event loop; move the reads to the reader if dashboard.slow_query shows this route.
 */
export function integrations(deps: DashboardDeps, w: Window) {
  const { db, config } = deps;
  const cfg = config.tools.mcp_upstream ?? { enabled: false, servers: {} };
  // without a mounted /tools the configured servers are still listed, as never probed
  const state = deps.tools?.upstream.state() ?? createMounts(cfg).state();

  const calls = (db.prepare("select json from events where code = 'tools.mcp-upstream' and at >= ? and at < ? order by at").all(w.fromIso, w.toIso) as { json: string }[]).map((r) => JSON.parse(r.json) as CallJson);
  const servers = state.map((s) => {
    const mine = calls.filter((c) => c.server === s.name);
    const env = cfg.servers[s.name]?.token_env;
    const lastError = mine.filter((c) => c.error).at(-1)?.error;
    return {
      name: s.name, host: s.host, status: s.status, error: s.error ? scrub(s.error, env) : null, tools: s.tools.map((t) => t.name), def_chars: s.defChars, clients: s.clients,
      calls: mine.length, errors: mine.filter((c) => !c.ok).length, last_error: lastError ? scrub(lastError, env) : null,
    };
  });

  const names = Object.entries(config.clients).filter(([, p]) => p.mode === "agent").map(([name]) => name);
  const rows = names.length
    ? (db
        .prepare(
          `select ${PRICED_COLUMNS}, r.served_provider, m.profile, c.profile as chat_profile, m.ok from requests r ${PRICED_JOINS}
           left join conversation_meta c on c.conversation_id = r.conversation_id
           where r.at >= ? and r.at < ? and coalesce(r.purpose, '') not like '${DASHBOARD_PURPOSE}%' and r.conversation_id != ?`,
        )
        .all(w.fromIso, w.toIso, DASHBOARD_CONVERSATION) as Row[])
    : [];
  // whose money, as the client spend guard counts it (spentTodayAll): the row's profile, and Commons's own calls in chats it started
  const owner = (r: Row) => r.profile ?? (r.origin === "commons" ? r.chat_profile : null);
  const lastSeen = db.prepare("select r.at from requests r join request_meta m on m.request_id = r.id where m.profile = ? and r.origin != 'commons' order by r.at desc limit 1");
  const agents = names.map((name) => {
    const profile = config.clients[name]!;
    const spent = rows.filter((r) => owner(r) === name && r.endpoint !== "count_tokens"); // filtered, the priced lines align with rows
    const made = spent.filter((r) => r.origin !== "commons");
    const priced = priceRequests(spent, SNAPSHOT_ONLY);
    const served = config.providers[name] ? rows.filter((r) => r.served_provider === name && r.endpoint !== "count_tokens") : null;
    return {
      name,
      last_at: (lastSeen.get(name) as { at: string } | undefined)?.at ?? null,
      requests: made.length,
      errors: made.filter((r) => r.ok === 0).length,
      cost_usd: priced.agent + priced.side + priced.overhead,
      unknown_cost: priced.lines.filter((l) => l.unknown).length,
      today_usd: spentTodayAll(db, config.timezone, new Date(), deps.catalog, name),
      daily_usd: profile.limits?.daily_usd ?? null,
      rpm: profile.limits?.rpm ?? null,
      as_provider: served ? { requests: served.length, errors: served.filter((r) => r.ok === 0).length } : null,
    };
  });

  return { enabled: cfg.enabled, servers, agents };
}
