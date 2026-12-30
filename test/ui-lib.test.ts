import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { dayBuckets, dayRange, localDay, localMidnight, metricText, money, when } from "../ui/lib/format.js";
import { readState, route, writeState } from "../ui/lib/url.js";
import { nextTheme, THEMES } from "../ui/lib/theme.js";
import { EN, getLang, setLang, t } from "../ui/lib/i18n.js";
import { HE } from "../ui/lib/i18n-he.js";
import { nextLang } from "../ui/lib/lang.js";
import { agentsTable, integrationsView, serverStatus } from "../ui/pages/integrations.js";
import { GROUPS, PAGE_ICONS, PAGE_TITLES, badgeMap, groupTabs, railModel } from "../ui/lib/nav.js";
import { Rail } from "../ui/components/rail.js";
import { Header } from "../ui/components/header.js";
import { dateLine, trendChip, trendTone } from "../ui/lib/signal.js";
import { table } from "../ui/lib/view.js";
import { ICON_NAMES, icon } from "../ui/lib/icons.js";
import { bar, hbar, hero, line, niceMax, scale, sparkline, stackedBar } from "../ui/lib/chart.js";
import { textOf, walk } from "./helpers/vnodes.ts";
import { newSpaceIdOf, ProposalCard, proposalIdOf, toolCards } from "../ui/pages/chat.js";
import { DIFF_CELLS_MAX, diffHunks, lineDiff } from "../ui/lib/chat/diff.js";
import { DOC_EXTENSIONS, docAccept, docChip, isDocFile, refusalText } from "../ui/lib/chat/doc.js";
import { createBody, defaultWizardModel, grantRows, modelChoices, proposalModel, skillNameOf, skillRows, skillTemplate, slugOf, spaceListModel } from "../ui/pages/spaces.js";
import { parseSkillFile } from "../src/app/spaces.ts";

describe("format", () => {
  test("money: null unknown, 0.0012345 → $0.001235, 1.5 → $1.50", () => {
    expect(money(null)).toBe("unknown");
    expect(money(undefined)).toBe("unknown");
    expect(money(0.0012345)).toBe("$0.001235");
    expect(money(1.5)).toBe("$1.50");
    expect(money(0)).toBe("$0.00");
    expect(money(0.009999)).toBe("$0.009999");
    expect(money(1234.5)).toBe("$1,234.50");
  });

  test("local days and midnights in Asia/Jerusalem across midnight and the DST change", () => {
    expect(localDay("2026-10-24T21:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-25"); // 00:30 local, +3
    expect(localDay("2026-10-24T20:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-24");
    // Israel leaves summer time on 2026-10-25 at 02:00: midnight is +3 that day, +2 the next
    expect(localMidnight("2026-10-25", "Asia/Jerusalem")).toBe("2026-10-24T21:00:00.000Z");
    expect(localMidnight("2026-10-26", "Asia/Jerusalem")).toBe("2026-10-25T22:00:00.000Z");
    expect(localMidnight("2026-03-01", "UTC")).toBe("2026-03-01T00:00:00.000Z");
    expect(when("2026-10-24T21:30:00.000Z", "Asia/Jerusalem")).toBe("2026-10-25 00:30");
    expect(when(null, "UTC")).toBe("—");
  });

  test("dayBuckets: rows by local day, gaps filled, in order", () => {
    const rows = [{ at: "2026-10-24T21:30:00.000Z", n: 1 }, { at: "2026-10-22T10:00:00.000Z", n: 2 }, { at: "2026-10-24T20:59:00.000Z", n: 3 }];
    expect(dayBuckets(rows, "Asia/Jerusalem")).toEqual([
      { day: "2026-10-22", rows: [rows[1]] },
      { day: "2026-10-23", rows: [] },
      { day: "2026-10-24", rows: [rows[2]] },
      { day: "2026-10-25", rows: [rows[0]] },
    ]);
    expect(dayBuckets([], "UTC")).toEqual([]);
    expect(dayRange("2026-10-30", "2026-11-02")).toEqual(["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
  });

  test("metric values by unit, n/a with its reason", () => {
    expect(metricText("agent_spend_usd", { value: 0.5 })).toBe("$0.50");
    expect(metricText("error_rate", { value: 0.0123 })).toBe("1.2%");
    expect(metricText("commons_added_ms_p95", { value: 12.4 })).toBe("12 ms");
    expect(metricText("unknown_cost_rows", { value: 3 })).toBe("3");
    expect(metricText("cache_breaks", { value: null, reason: "no agent rows" })).toBe("n/a: no agent rows");
  });
});

describe("url state", () => {
  test("url state round trip for every list filter", () => {
    const lists = {
      conversations: { client: "librechat", profile: "openwebui", project: "a b&c", model: "claude-sonnet-4-5", from: "2026-10-01", to: "2026-10-25", has_error: "1", has_flag: "0", min_cost: "0.5", q: "שלום % _", cursor: "MjAyNnx4" },
      memories: { project: "personal", state: "active", kind: "fact", source: "dashboard", q: "x=y", cursor: "abc" },
      annotations: { status: "open", label: "missed_memory", target_kind: "request" },
      overview: { range: "30d" },
    };
    for (const state of Object.values(lists)) expect(readState(writeState(state))).toEqual(state);
    expect(writeState({ a: "", b: undefined, c: null, d: "1" })).toBe("?d=1");
    expect(writeState({})).toBe("");
    expect(readState("?a=&b=2")).toEqual({ b: "2" });
  });

  test("route: page, id and state from the hash", () => {
    expect(route("")).toEqual({ page: "chat", id: null, state: {} });
    expect(route("#/conversations?client=librechat")).toEqual({ page: "conversations", id: null, state: { client: "librechat" } });
    expect(route("#/conversations/cv%2F1?cursor=x")).toEqual({ page: "conversations", id: "cv/1", state: { cursor: "x" } });
  });
});

describe("charts", () => {
  test("chart scales and table models for each chart kind", () => {
    const y = scale([0, 10], [100, 0]);
    expect(y(0)).toBe(100);
    expect(y(5)).toBe(50);
    expect(scale([0, 0], [100, 0])(0)).toBe(100); // a flat domain does not divide by zero

    const data = { title: "Spend", labels: ["d1", "d2", "d3"], series: [{ name: "agent", values: [1, null, 4] }, { name: "side", values: [1, 2, 0] }], format: money };
    const rows = (t: any) => walk(t).filter((n) => n.type === "tr");
    const shapes = (svg: any, type: string) => walk(svg).filter((n) => n.type === type);

    const b = bar({ ...data, series: [data.series[0]!] });
    const barsOf = (svg: any) => walk(svg).filter((n) => String(n.props?.class ?? "").startsWith("bar "));
    const bars = barsOf(b.svg);
    expect(bars).toHaveLength(3);
    expect(bars[1]!.props["data-h"]).toBe(0); // unknown draws nothing, its table cell says so
    expect(bars[2]!.props["data-h"]).toBeCloseTo(bars[0]!.props["data-h"] * 4);
    expect(rows(b.table)).toHaveLength(4); // header + one per label
    expect(textOf(rows(b.table)[2])).toBe("d2unknown");

    const s = stackedBar(data);
    const stacked = barsOf(s.svg);
    expect(stacked).toHaveLength(6);
    expect(textOf(rows(s.table)[0])).toBe("agentside");
    expect(textOf(rows(s.table)[3])).toBe("d3$4.00$0.00");
    // d3's stack: agent 4 then side 0 on top of it; the tallest stack (4) reaches the top of the plot
    const top = Math.min(...stacked.map((r: any) => r.props.y2));
    expect(top).toBeLessThanOrEqual(1); // the top segment ends at the plot's top, less its 1px trim
    expect(stacked.find((r: any) => r.props.y2 === top)!.props["data-h"]).toBeGreaterThan(0);
    // a 2px surface gap: the second segment starts 1px above where the first one ends
    const d1 = stacked.filter((r: any) => r.props.x1 === stacked[0]!.props.x1);
    expect(d1[1]!.props.y1).toBe(d1[0]!.props.y2 - 2);

    const l = line(data);
    const paths = shapes(l.svg, "path");
    expect(paths).toHaveLength(2);
    expect(paths[0]!.props.d.match(/M/g)).toHaveLength(2); // a null breaks the line in two
    expect(rows(l.table)).toHaveLength(4);

    const sp = sparkline({ title: "Daily", labels: ["a", "b"], series: [{ name: "total", values: [1, 2] }] });
    expect(shapes(sp.svg, "path")).toHaveLength(1);
    expect(textOf(rows(sp.table)[2])).toBe("b2");
  });

  test("bar plots: round axis tops, four gridlines, a reference line, one hover card per column, day labels as day.month; horizontal bars mark the largest", () => {
    expect([niceMax(0.86), niceMax(3, true), niceMax(1, true), niceMax(0), niceMax(130)]).toEqual([1, 4, 4, 1, 200]);
    const s = stackedBar({ title: "Spend", labels: ["2026-12-29", "2026-12-30"], series: [{ name: "agent", values: [0.4, 0.2] }, { name: "side", values: [0.1, 0] }], format: money, ref: { value: 0.9, label: "warn" } });
    const nodes = walk(s.plot);
    const cls = (c: string) => nodes.filter((n) => String(n.props?.class ?? "").split(" ").includes(c));
    expect(cls("grid")).toHaveLength(4);
    expect(walk(s.svg).filter((n) => n.props?.class === "ref")).toHaveLength(1);
    expect(cls("col")).toHaveLength(2);
    expect(textOf(cls("tip")[0])).toBe("$0.502026-12-29agent$0.40side$0.10warn $0.90"); // the value leads, then the label, each series and the reference line
    expect(String(cls("plot")[0]!.props.class)).toBe("plot w4"); // two columns: bars up to 24px
    expect(textOf(cls("x-axis")[0])).toBe("29.1230.12");
    expect(textOf(cls("y-axis")[0])).toBe("$1.00$0.75$0.50$0.25$0.00"); // the warn line at 0.9 lifts the top to 1

    const h = hbar({ title: "p95", labels: ["a", "b"], series: [{ name: "p95", values: [100, 400] }] });
    const fills = walk(h.plot).filter((n) => String(n.props?.class ?? "").startsWith("fill"));
    expect(fills.map((n: any) => [n.props.class, n.props.width])).toEqual([["fill", 25], ["fill lead", 100]]);

    const tag = (now: number, before?: number) => textOf(walk(hero("Spend", "$1", now, before)).find((n) => String(n.props?.class ?? "").startsWith("delta")) ?? "");
    expect(tag(0.82, 1)).toBe("−18% vs the period before");
    expect(tag(1.2, 1)).toBe("+20% vs the period before");
    expect(tag(1, 0)).toBe(""); // no period before (or $0): no tag
  });
});

describe("ui files", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? (n === "vendor" ? [] : files(p)) : [p];
    });

  test("every ui script is type-checked (// @ts-check)", () => {
    const scripts = files("ui").filter((f) => f.endsWith(".js"));
    expect(scripts.length).toBeGreaterThan(5);
    for (const f of scripts) expect(readFileSync(f, "utf8").startsWith("// @ts-check"), f).toBe(true);
  });
});

// ---- Task 18: page models ----------------------------------------------------------------------------------

import { metricTiles, profileTable, spendToday } from "../ui/pages/overview.js";
import { inboxSections } from "../ui/pages/inbox.js";
import { conversationTable, toQuery } from "../ui/pages/conversations.js";
import { mergePages, requestView, routeDecisionsModel } from "../ui/pages/conversation.js";
import { spendText } from "../ui/lib/format.js";

const zero = { requests: 0, turns: 0, cost: { agent: 0, side: 0, overhead: 0, unknown_rows: 0 }, context: { ok: 0, cached: 0, empty: 0, timeout: 0, error: 0, skipped: 0 }, open_flags: 0 };

describe("page models", () => {
  test("Overview spend today: muted under warn, bad over it, and over the limit the allow-more form (M10.5 §2.4)", () => {
    const t = { day: "2026-11-15", spent: 0.5, warn_usd: 1, hard_usd: 3, allowed_usd: 0, limit_usd: 3 };
    expect(textOf(spendToday(t))).toBe("Spent today (2026-11-15, every request): $0.50 · warn $1.00 · limit $3.00");
    expect(walk(spendToday(t)).some((n) => n.type === "form")).toBe(false);
    expect(textOf(spendToday({ ...t, spent: 1.5 }))).toContain("over the warning level");
    const over = spendToday({ ...t, spent: 5.5, allowed_usd: 2, limit_usd: 5 });
    expect(textOf(over)).toContain("limit $5.00 ($2.00 allowed today) · new requests are refused");
    expect(walk(over).some((n) => n.type === "form")).toBe(true);
    expect(textOf(spendToday({ ...t, warn_usd: null, hard_usd: null, limit_usd: null }))).toBe("Spent today (2026-11-15, every request): $0.50 · no limit");
  });

  test("spend: known cost with unknown rows beside it, never an unknown shown as $0", () => {
    expect(spendText(1.5, 0)).toBe("$1.50");
    expect(spendText(1.5, 2)).toBe("$1.50 + 2 unknown");
    expect(spendText(0, 3)).toBe("unknown (3 rows)");
    expect(spendText(0, 0)).toBe("$0.00");
    expect(spendText(null, 0)).toBe("unknown");
  });

  test("Overview compares librechat, openwebui and agent side by side (D1), empty columns included, other profiles after them", () => {
    const t = profileTable({
      agent: { ...zero, requests: 10, turns: 4, cost: { agent: 1, side: 0.25, overhead: 0.004, unknown_rows: 1 }, context: { ...zero.context, ok: 3, timeout: 1 }, open_flags: 2 },
      commons: { ...zero, requests: 0, cost: { agent: 0, side: 0, overhead: 0.5, unknown_rows: 0 } },
      librechat: { ...zero, requests: 3, turns: 2, context: { ...zero.context, cached: 2 } },
    });
    expect(t.columns).toEqual(["", "librechat", "openwebui", "agent", "commons"]);
    const row = (label: string) => t.rows.find((r: any) => r.cells[0] === label)!.cells.slice(1).map((c: any) => (typeof c === "object" ? c.text : c));
    expect(row("Requests")).toEqual(["3", "0", "10", "0"]);
    expect(row("Turns")).toEqual(["2", "0", "4", "0"]);
    expect(row("Cost")).toEqual(["$0.00", "$0.00", "$1.25 + 1 unknown", "$0.50"]);
    expect(row("Context ok")).toEqual(["0", "0", "3 (75.0%)", "0"]);
    expect(row("Context cached")).toEqual(["2 (100.0%)", "0", "0", "0"]);
    expect(row("Context timeout")).toEqual(["0", "0", "1 (25.0%)", "0"]);
    expect(row("Open flags")).toEqual(["0", "0", "2", "0"]);
    expect(t.rows.map((r: any) => r.cells[0])).toEqual(["Requests", "Turns", "Cost", "Context ok", "Context cached", "Context empty", "Context timeout", "Context error", "Context skipped", "Context budget", "Open flags"]);
  });

  test("metric tiles: value by unit, warning named in text, n/a with its reason", () => {
    const tiles = metricTiles({ agent_spend_usd: { value: 2 }, error_rate: { value: 0.02, warn: true }, cache_breaks: { value: null, reason: "no agent rows", warn: false } });
    expect(tiles).toEqual([
      { name: "agent_spend_usd", label: "agent spend usd", text: "$2.00", warn: false, na: false },
      { name: "error_rate", label: "error rate", text: "2.0%", warn: true, na: false },
      { name: "cache_breaks", label: "cache breaks", text: "n/a: no agent rows", warn: false, na: true },
    ]);
  });

  test("conversation filters become the API query: local days as instants in the browser's zone, the rest as given", () => {
    expect(toQuery({ client: "other", from: "2026-10-25", to: "2026-10-25", has_error: "1", min_cost: "0.1", q: "x", cursor: "c" }, "Asia/Jerusalem")).toEqual({
      client: "other", from: "2026-10-24T21:00:00.000Z", to: "2026-10-25T22:00:00.000Z", has_error: "1", min_cost: "0.1", q: "x", cursor: "c", limit: 50,
    });
    expect(toQuery({}, "UTC")).toEqual({ limit: 50 });
  });

  test("conversation rows: link, project source, cost never $0 when unknown, side calls named", () => {
    const t = conversationTable(
      [
        { id: "cv_1", client: "claude_code", profile: null, project: "alpha", project_source: "header", bound_model: null, first_at: "2026-10-24T21:30:00.000Z", last_at: "2026-10-25T08:00:00.000Z", turns: 2, requests: 5, errors: 1, flags: 0, cost: 0, cost_unknown_rows: 2, side: false },
        { id: "cv_side", client: "other", profile: "librechat", project: null, project_source: null, bound_model: "m", first_at: null, last_at: null, turns: 0, requests: 1, errors: 0, flags: 1, cost: 0.002, cost_unknown_rows: 0, side: true },
      ],
      "Asia/Jerusalem",
    );
    expect(t.columns).toEqual(["Conversation", "Client", "Profile", "Project", "Bound model", "First", "Last", "Turns", "Requests", "Cost", "Errors", "Flags"]);
    expect(t.rows[0]!.href).toBe("#/conversations/cv_1");
    const text = (r: any) => r.cells.map((c: any) => (c && typeof c === "object" ? c.text : c ?? "—"));
    expect(text(t.rows[0])).toEqual(["cv_1", "claude_code", "agent", "alpha (header)", "—", "2026-10-25 00:30", "2026-10-25 10:00", "2", "5", "unknown (2 rows)", "1", "0"]);
    expect(text(t.rows[1]).slice(0, 4)).toEqual(["cv_side (side calls)", "other", "librechat", "—"]);
    expect(text(t.rows[1])[9]).toBe("$0.002");
  });

  test("inbox sections: every §7.1 item and the memory_baseline sample, each saying what fills it when empty", () => {
    const inbox = {
      week: "2026-W43", unassigned: [], open_annotations: [], new_error_codes: [], ui_memory: [], parked: [], threshold_breaches: [], conversation_splits: [],
      baseline_sample: [{ request_id: "rq_1", conversation_id: "cv_1", at: "2026-10-20T10:00:00.000Z", memory_ids: ["mem_1", "mem_2"] }],
    };
    const s = inboxSections(inbox, "UTC");
    expect(s.map((x: any) => x.key)).toEqual(["unassigned", "open_annotations", "new_error_codes", "threshold_breaches", "ui_memory", "parked", "conversation_splits", "baseline_sample"]);
    for (const x of s.slice(0, 7)) {
      expect(x.table.rows).toHaveLength(0);
      expect(x.table.empty.length).toBeGreaterThan(20);
    }
    const sample = s[7]!;
    expect(sample.title).toContain("2026-W43");
    expect(sample.table.rows[0]!.href).toBe("#/conversations/cv_1");
    expect(sample.table.rows[0]!.cells.map((c: any) => (c && typeof c === "object" ? c.text : c))).toEqual(["rq_1", "cv_1", "2026-10-20 10:00", "mem_1, mem_2"]);
  });

  test("timeline pages merge: a turn split across pages is one turn, later lists appended, next from the last page", () => {
    const p1 = { conversation: { id: "cv" }, turns: [{ id: "t1", idx: 1, requests: [{ id: "a" }] }], unturned: [{ id: "s1" }], tool_calls: [{ tool_use_id: "x" }], next: "n1", reflection_runs: [1], events: [1] };
    const p2 = { conversation: { id: "cv" }, turns: [{ id: "t1", idx: 1, requests: [{ id: "b" }] }, { id: "t2", idx: 2, requests: [{ id: "c" }] }], unturned: [], tool_calls: [{ tool_use_id: "y" }], next: null, reflection_runs: [1], events: [1] };
    const m = mergePages([p1, p2]);
    expect(m.turns.map((t: any) => [t.id, t.requests.map((r: any) => r.id)])).toEqual([["t1", ["a", "b"]], ["t2", ["c"]]]);
    expect(m.unturned).toEqual([{ id: "s1" }]);
    expect(m.tool_calls.map((t: any) => t.tool_use_id)).toEqual(["x", "y"]);
    expect(m.next).toBeNull();
    expect(m.events).toEqual([1]);
  });

  test("a request offers Add to benchmark, or Remove from benchmark when it is marked", () => {
    const r = { id: "rq_1", seq: 1, at: "2026-11-01T10:00:00.000Z", origin: "client", ok: true, served_model: "m", benchmark: null };
    expect(textOf(requestView(r, "UTC"))).toContain("Add to benchmark");
    expect(textOf(requestView(r, "UTC"))).not.toContain("Remove from benchmark");
    const marked = textOf(requestView({ ...r, benchmark: "an_1" }, "UTC"));
    expect(marked).toContain("Remove from benchmark");
    expect(marked).not.toContain("Add to benchmark");
    expect(textOf(requestView({ ...r, hidden: "arm" }, "UTC"))).not.toContain("benchmark"); // a hidden arm has no actions
  });

  test("timeline pages merge keeps the route decisions of the last page", () => {
    const page = (route_decisions: unknown[]) => ({ conversation: { id: "cv" }, turns: [], unturned: [], tool_calls: [], next: null, reflection_runs: [], events: [], route_decisions });
    expect(mergePages([page([{ model: "a" }]), page([{ model: "a" }])]).route_decisions).toEqual([{ model: "a" }]);
  });

  test("route decisions table: one row per decision with the ladder rung, confidence and reason; empty says what fills it", () => {
    const t = routeDecisionsModel(
      [
        { at: "2026-11-01T10:00:00.000Z", tier: "fast", model: "m-fast", decided_by: "model", reason: "classifier", confidence: 0.9, family: "chat", rung: 2 },
        { at: "2026-11-02T10:00:00.000Z", tier: "deep", model: "m-deep", decided_by: "rules", reason: "long message", confidence: null, family: null, rung: null },
      ],
      "UTC",
    );
    expect(t.columns).toEqual(["At", "Tier", "Family · rung", "Model", "Decided by", "Confidence", "Reason"]);
    expect(t.rows).toHaveLength(2);
    expect(t.rows[0]!.cells).toContain("chat · 2");
    expect(t.rows[1]!.cells).toContain("long message");
    expect(routeDecisionsModel([], "UTC").empty.length).toBeGreaterThan(20);
  });});

// ---- review round 1: edges --------------------------------------------------------------------------------

describe("edges", () => {
  test("money edges: negatives keep their sign, -0 is $0.00, NaN and infinities are unknown", () => {
    expect(money(-1.5)).toBe("-$1.50");
    expect(money(-0.004)).toBe("-$0.004");
    expect(money(-0)).toBe("$0.00");
    expect(money(NaN)).toBe("unknown");
    expect(money(Infinity)).toBe("unknown");
    expect(money(-Infinity)).toBe("unknown");
    for (const v of [-0, -0.0000001, 0.0000001, -0.004, Infinity]) {
      expect(money(v)).not.toBe("-$0.00");
      expect(money(v)).not.toContain("∞");
    }
  });

  test("chart edges: empty data, one point, negative bars, values beyond zero stay inside the viewBox", () => {
    const rows = (t: any) => walk(t).filter((n) => n.type === "tr");
    const shapes = (svg: any, type: string) => walk(svg).filter((n) => n.type === type);
    const nums = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

    for (const kind of [line, bar, stackedBar, sparkline]) {
      const empty = kind({ title: "Empty", labels: [], series: [] });
      expect(walk(empty.svg)[0]!.type).toBe("svg");
      expect(rows(empty.table)).toHaveLength(1); // the header only
    }

    const one = line({ title: "One", labels: ["d1"], series: [{ name: "a", values: [3] }] });
    const d = shapes(one.svg, "path")[0]!.props.d;
    expect(d).toMatch(/^M[\d.]+ [\d.]+ h0$/); // a zero-length segment, drawn as a dot by the round cap (style.css)

    const neg = bar({ title: "Neg", labels: ["a", "b"], series: [{ name: "v", values: [-2, 4] }] });
    const rects = walk(neg.svg).filter((n) => String(n.props?.class ?? "").startsWith("bar "));
    expect(rects[0]!.props["data-h"]).toBe(0); // bars show values ≥ 0; the table keeps the real one
    expect(textOf(rows(neg.table)[1])).toBe("a-2");
    for (const r of rects) for (const y of [r.props.y1, r.props.y2]) expect(y).toBeGreaterThanOrEqual(0), expect(y).toBeLessThanOrEqual(160);

    const wide = line({ title: "Wide", labels: ["a", "b", "c"], series: [{ name: "v", values: [-5, 10, Infinity] }] });
    const [, h] = [600, 160];
    const ys = nums(shapes(wide.svg, "path")[0]!.props.d).filter((_, i) => i % 2 === 1);
    expect(ys.length).toBe(2); // Infinity is no value
    for (const y of ys) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(h);
    }
  });
});

// ---- stage 5: Memory pages --------------------------------------------------------------------------------

import { memoryQuery, memoryTable, previewTable } from "../ui/pages/memories.js";
import { Act, actionRequest, actionsFor, auditDiff, chainTable, confirmText, decisionTable, ESTIMATE_URL_MAX, estimateQueryLength, estimateText, onEscape, oneLine, retrievalTable } from "../ui/pages/memory.js";

const cells = (r: any) => r.cells.map((c: any) => (c && typeof c === "object" ? c.text : c));

describe("memory pages", () => {
  test("the estimate's body is measured as get() sends it: URLSearchParams encodes ( and ) that encodeURIComponent leaves", () => {
    const body = { q: "(".repeat(6_000) };
    expect(encodeURIComponent(JSON.stringify(body)).length).toBeLessThan(ESTIMATE_URL_MAX); // the old measure let it through
    expect(estimateQueryLength(body)).toBe(new URLSearchParams({ body: JSON.stringify(body) }).toString().length);
    expect(estimateQueryLength(body)).toBeGreaterThan(ESTIMATE_URL_MAX); // 6,000 × %28
  });

  test("memory filters become the API query: scope global or _unassigned wins over a project, the rest as given", () => {
    expect(memoryQuery({ project: "alpha", state: "active", kind: "fact", source: "reflection", q: "rsync", cursor: "c1" })).toEqual({ project: "alpha", state: "active", kind: "fact", source: "reflection", q: "rsync", cursor: "c1", limit: 50 });
    expect(memoryQuery({ scope: "global", project: "alpha" })).toEqual({ global: 1, limit: 50 });
    expect(memoryQuery({ scope: "unassigned" })).toEqual({ unassigned: 1, limit: 50 });
    expect(memoryQuery({})).toEqual({ limit: 50 });
  });

  test("memory rows: link, global and _unassigned named, scheduled with its date, no confidence, source unknown before M6, updated", () => {
    const t = memoryTable(
      [
        { id: "m1", kind: "fact", project: null, title: "Deploy", content: "rsync", state: "active", valid_from: "2026-10-01", confidence: 60, source: "cli", updated_at: "2026-10-25T10:00:00.000Z" },
        { id: "m2", kind: "preference", project: "_unassigned", title: "Editor", content: "helix", state: "scheduled", valid_from: "2099-01-01", confidence: 55, source: null, updated_at: "2026-10-24T10:00:00.000Z" },
      ],
      "UTC",
    );
    expect(t.columns).toEqual(["Memory", "Content", "Kind", "Project", "State", "Source", "Updated"]);
    expect(t.rows[0]!.href).toBe("#/memories/m1");
    expect(cells(t.rows[0])).toEqual(["Deploy", "rsync", "fact", "global", "active", "cli", "2026-10-25 10:00"]);
    expect(cells(t.rows[1])).toEqual(["Editor", "helix", "preference", "_unassigned (no project yet)", "scheduled (from 2099-01-01)", "unknown (before M6)", "2026-10-24 10:00"]);
    expect(memoryTable([], "UTC").empty).toMatch(/commons memory add|reflection/);
  });

  test("preview rows: injected or below the floor, scores, each linked to its memory", () => {
    const t = previewTable([
      { id: "m1", title: "Deploy", project: null, state: "active", valid_from: "2026-10-01", score: 0.81234, cosine: 0.7, keyword: 1, injected: true },
      { id: "m2", title: "Editor", project: "alpha", state: "scheduled", valid_from: "2099-01-01", score: 0.2, cosine: 0.1, keyword: 0, injected: false },
    ]);
    expect(t.rows[0]!.href).toBe("#/memories/m1");
    expect(cells(t.rows[0])).toEqual(["1", "Deploy", "global", "0.812", "0.700", "1", "injected"]);
    expect(cells(t.rows[1])).toEqual(["2", "Editor (from 2099-01-01)", "alpha", "0.200", "0.100", "0", "below the floor"]);
    expect(previewTable([]).empty).toMatch(/nothing would be injected/i);
  });

  test("audit diff: an insert shows every field added, a supersede only what changed, the vector summarised, a remove every field gone", () => {
    const before = { id: "m1", kind: "fact", title: "Editor", content: "uses vim", confidence: 60, embedding: [0.1, 0.2], updated_at: "a" };
    const after = { ...before, content: "uses helix", confidence: 55, embedding: [0.3, 0.4], updated_at: "b" };
    expect(auditDiff(before, after)).toEqual([
      { field: "content", before: "uses vim", after: "uses helix" },
      { field: "confidence", before: "60", after: "55" },
      { field: "embedding", before: "vector of 2 numbers", after: "vector of 2 numbers (changed)" },
      { field: "updated_at", before: "a", after: "b" },
    ]);
    expect(auditDiff(null, { id: "m1", title: "t", embedding: null })).toEqual([
      { field: "id", before: "—", after: "m1" }, { field: "title", before: "—", after: "t" }, { field: "embedding", before: "—", after: "none" },
    ]);
    expect(auditDiff({ id: "m1", project: null }, null)).toEqual([{ field: "id", before: "m1", after: "—" }, { field: "project", before: "global", after: "—" }]);
    expect(auditDiff({ a: { x: 1 } }, { a: { x: 1 } })).toEqual([]);
  });

  test("chain rows: the live value, older superseded values and scheduled ones, each linked", () => {
    const live = { id: "m1", state: "active", superseded_by: null };
    const chain = [
      { id: "m2", state: "superseded", superseded_by: "m1", title: "Editor", content: "uses vim", valid_from: "2026-01-01", updated_at: "2026-10-20T10:00:00.000Z" },
      { id: "m3", state: "scheduled", superseded_by: "m1", title: "Editor", content: "uses zed", valid_from: "2099-01-01", updated_at: "2026-10-21T10:00:00.000Z" },
    ];
    const t = chainTable(chain, live, "UTC");
    expect(t.rows.map((r: any) => r.href)).toEqual(["#/memories/m2", "#/memories/m3"]);
    expect(cells(t.rows[0])).toEqual(["m2", "older value (superseded)", "Editor", "uses vim", "2026-01-01", "2026-10-20 10:00"]);
    expect(cells(t.rows[1])[1]).toBe("scheduled from 2099-01-01");
    const old = chainTable([{ id: "m1", state: "active", superseded_by: null, title: "Editor", content: "uses helix", valid_from: "2026-10-25", updated_at: "2026-10-25T10:00:00.000Z" }], { id: "m2", state: "superseded", superseded_by: "m1" }, "UTC");
    expect(cells(old.rows[0])[1]).toBe("live value");
  });

  test("decision and retrieval rows: outcome, relationship, judge, judge_ms; injections and below-floor candidates linked to their conversation", () => {
    const d = decisionTable([{ id: "sd1", at: "2026-10-25T10:00:00.000Z", source: "reflection", reflection_run_id: "rr1", outcome: "superseded", relationship: "conflict", judge: "conflict", judge_ms: 412, candidates: 3, error_code: null }], "UTC");
    expect(d.columns).toEqual(["At", "Source", "Outcome", "Relationship", "Judge", "Judge time", "Candidates", "Reflection run", "Error"]);
    expect(cells(d.rows[0])).toEqual(["2026-10-25 10:00", "reflection", "superseded", "conflict", "conflict", "412 ms", "3", "rr1", "—"]);
    const r = retrievalTable([{ request_id: "rq1", conversation_id: "cv1", turn_id: "t1", at: "2026-10-25T10:00:00.000Z", rank: 1, score: 0.5, cosine: 0.4, keyword: 1 }], "UTC", "none");
    expect(r.rows[0]!.href).toBe("#/conversations/cv1");
    expect(cells(r.rows[0])).toEqual(["2026-10-25 10:00", "cv1", "t1", "rq1", "1", "0.500", "0.400", "1"]);
  });

  test("actions by state: active can be corrected, moved, deleted, flagged; superseded restored; scheduled deleted; deleted undeleted", () => {
    const of = (memory: any, deleted = false) => actionsFor({ memory, deleted, audit: [] });
    expect(of({ id: "m1", state: "active" })).toEqual(["correct", "move", "delete", "flag"]);
    expect(of({ id: "m1", state: "superseded" })).toEqual(["restore", "delete", "flag"]);
    expect(of({ id: "m1", state: "scheduled" })).toEqual(["delete", "flag"]);
    expect(of({ id: "m1", state: "rejected" })).toEqual(["admit", "delete", "flag"]);
    expect(actionRequest("admit", "m/1", {})).toEqual({ path: "memories/m%2F1/admit", body: {} });
    expect(actionRequest("admit", "m1", { project: "WordJam" })).toEqual({ path: "memories/m1/admit", body: { project: "WordJam" } });
    expect(actionRequest("admit", "m1", { project: "", global: true })).toEqual({ path: "memories/m1/admit", body: { project: null } }); // a row under a profile default, to the user level
    expect(confirmText("admit", { memory: { reject_reason: "world_fact" } })).toContain("world_fact");
    expect(actionsFor({ memory: null, deleted: true, audit: [{ action: "insert" }, { action: "remove" }] })).toEqual(["undelete", "flag"]);
    expect(actionsFor({ memory: null, deleted: true, audit: [{ action: "remove" }, { action: "expire" }] })).toEqual(["flag"]); // expired: gone for good
  });

  test("confirmation text says what happens, which models it may call and, for delete, how to undo", () => {
    const memory = { id: "m1", state: "active", project: "personal", title: "Editor", content: "uses vim", superseded_by: null };
    const chain = [{ id: "m2", state: "superseded", superseded_by: "m1" }];
    const add = confirmText("add", { input: { kind: "fact", title: "Deploy", content: "rsync to deploy@host", project: "alpha" } });
    expect(add).toContain("alpha");
    expect(add).toMatch(/embedding model.*judge up to 3 times/);
    expect(confirmText("add", { input: { kind: "fact", title: "t", content: "c", global: true } })).toMatch(/global/);

    const correct = confirmText("correct", { memory, chain, input: { content: "uses helix" } });
    expect(correct).toMatch(/supersede/i);
    expect(correct).toMatch(/restor/i); // the old value stays restorable
    expect(correct).toMatch(/embedding model once/);
    expect(correct).not.toMatch(/judge/);
    expect(confirmText("correct", { memory, chain, input: { content: "uses zed", valid_from: "2099-01-01" } })).toMatch(/schedul.*2099-01-01/i);

    const move = confirmText("move", { memory, chain, input: { global: true } });
    expect(move).toMatch(/from personal to global/);
    expect(move).toMatch(/every project/);
    expect(move).toMatch(/1 older or scheduled value/);
    expect(move).toMatch(/no model call/i);
    expect(confirmText("move", { memory, chain: [], input: { project: "alpha" } })).toMatch(/from personal to alpha/);

    const del = confirmText("delete", { memory, chain });
    expect(del).toMatch(/2 rows/);
    expect(del).toMatch(/undo/i);
    expect(del).toContain("commons memory restore m1");
    expect(del).toMatch(/Undelete on this page/);
    expect(del).toMatch(/no model call/i);

    expect(confirmText("restore", { memory: { ...memory, id: "m2", state: "superseded", superseded_by: "m1" }, chain })).toMatch(/m1.*superseded row/);
    expect(confirmText("undelete", { memory: null, chain: [], id: "m1" })).toMatch(/back.*as (it|they) w/);
    expect(confirmText("flag", { memory, chain, input: { label: "memory_wrong" } })).toMatch(/memory_wrong.*Inbox/);
    const preview = confirmText("preview", { input: { q: "which editor", project: "alpha" } });
    expect(preview).toMatch(/project alpha/);
    expect(preview).toMatch(/nothing is saved/i);
  });

  test("estimate text: the server's dollars per call and in total, unknown never $0, the refusal when over the cap, today's spend against the cap", () => {
    const judge = { call: "judge", model: "claude-haiku-4-5", input_tokens: 1334, output_tokens: 1024, usd: 0.006454 };
    const embedding = { call: "embedding", model: "embed-x", input_tokens: 9, output_tokens: 0, usd: 0.001 };
    const priced = estimateText({ parts: [judge, judge, judge, embedding], total_usd: 0.020362, spent_today: 0.05, cap: 1, refusal: null });
    expect(priced).toBe(
      "Estimated cost: at most $0.02 (input at 3 characters a token, the whole output budget). Calls: 3 × judge on claude-haiku-4-5 (1,334 in / 1,024 out tokens each, $0.006454 each); embedding on embed-x (9 in tokens, $0.001). Dashboard actions spent $0.05 today of the $1.00 daily cap (dashboard.daily_spend_cap_usd).",
    );
    const unpriced = estimateText({ parts: [{ ...judge, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: "no price for claude-haiku-4-5: a dashboard action needs a priced model to stay under dashboard.daily_spend_cap_usd" });
    expect(unpriced).toMatch(/^It will be refused before any call: no price for claude-haiku-4-5/);
    expect(unpriced).toMatch(/no price\)/);
    expect(unpriced).not.toMatch(/\$0\.00 \(/);
    expect(estimateText({ parts: [{ ...judge, usd: null }], total_usd: null, spent_today: 0, cap: 1, refusal: null })).toMatch(/at most unknown/);
    expect(estimateText({ parts: [], total_usd: 0, spent_today: 0, cap: 1, refusal: null })).toMatch(/^No model call/);
    expect(estimateText({ parts: [embedding], total_usd: 0.001, spent_today: 0.9995, cap: 1, refusal: "dashboard.daily_spend_cap_usd: $0.9995 spent today of $1; this action needs about $0.0010" })).toMatch(/^It will be refused before any call: dashboard\.daily_spend_cap_usd/);
  });

  test("Correct pre-fills one line (a browser input drops line breaks), and Escape cancels a dialog", () => {
    expect(oneLine("  uses vim\r\n  and tmux \n\nalways ")).toBe("uses vim and tmux always");
    const act = new Act({ action: "correct", id: "m1", memory: { id: "m1", state: "active", content: "a\nb", title: "t" }, chain: [], onDone: () => {} });
    act.state = { ...act.state, step: "form" };
    const content = walk(act.render()).find((n) => n.type === "input" && n.props.name === "content")!;
    expect(content.props.value).toBe("a b");
    expect(textOf(act.render())).toContain("line breaks become spaces");
    let cancelled = 0;
    const esc = onEscape(() => cancelled++);
    esc({ key: "Enter", preventDefault() {} } as any);
    esc({ key: "Escape", preventDefault() {} } as any);
    expect(cancelled).toBe(1);
  });

  test("action requests: each action's route and body, as the page sends them", () => {
    expect(actionRequest("add", null, { kind: "fact", title: "t", content: "c", project: "alpha", valid_from: "" })).toEqual({ path: "memories", body: { kind: "fact", title: "t", content: "c", project: "alpha" } });
    expect(actionRequest("add", null, { kind: "fact", title: "t", content: "c", global: true, project: "x" })).toEqual({ path: "memories", body: { kind: "fact", title: "t", content: "c", global: true } });
    expect(actionRequest("correct", "m/1", { content: "c", title: "", valid_from: "2099-01-01" })).toEqual({ path: "memories/m%2F1/correct", body: { content: "c", valid_from: "2099-01-01" } });
    expect(actionRequest("benchmark_add", "rq_1", { note: "web research" })).toEqual({ path: "annotations", body: { target_kind: "request", target_id: "rq_1", label: "benchmark", note: "web research" } });
    expect(actionRequest("benchmark_review", null, { model: "strong" })).toEqual({ path: "benchmark/review", body: { model: "strong" } });
    expect(actionRequest("benchmark_review", null, {})).toEqual({ path: "benchmark/review", body: {} });
    expect(SPENDING.has("benchmark_review")).toBe(true);
    expect(confirmText("benchmark_review", { id: null, input: {}, kind: "" })).toContain("measure.review_model");
    expect(actionRequest("benchmark_add", "rq_1", {})).toEqual({ path: "annotations", body: { target_kind: "request", target_id: "rq_1", label: "benchmark" } });
    expect(actionRequest("benchmark_remove", "an_1", {})).toEqual({ path: "annotations/an_1/resolve", body: { status: "wont_fix" } });
    expect(confirmText("benchmark_add", { id: "rq_1", input: { note: "web research" }, kind: "request" })).toContain("benchmark");
    expect(confirmText("benchmark_remove", { id: "an_1", input: {}, kind: "request" })).toContain("wont_fix");
    expect(actionRequest("move", "m1", { project: "beta" })).toEqual({ path: "memories/m1/move", body: { project: "beta" } });
    expect(actionRequest("move", "m1", { global: true })).toEqual({ path: "memories/m1/move", body: { global: true } });
    expect(actionRequest("delete", "m1", {})).toEqual({ path: "memories/m1/delete", body: {} });
    expect(actionRequest("restore", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("undelete", "m1", {})).toEqual({ path: "memories/m1/restore", body: {} });
    expect(actionRequest("flag", "m1", { label: "memory_wrong", note: "" })).toEqual({ path: "annotations", body: { target_kind: "memory", target_id: "m1", label: "memory_wrong" } });
  });
});

import { vi } from "vitest";
import { FLAG_LABELS, SPENDING } from "../ui/pages/memory.js";
import { maintenanceTable, outcomeOf as runOutcome, parkedTable, runDecisionTable, runQuery, runTable } from "../ui/pages/reflection.js";
import { costSeries, costTable, priceTable, unknownTable } from "../ui/pages/cost.js";
import { aliasTable, bindingTable, catalogTable, compareTable, fallbackTable, groupTable, statsTable } from "../ui/pages/models.js";
import { errorTable, sampleTable, trendSeries } from "../ui/pages/errors.js";
import { annotationQuery, annotationTable, armTable, baselineModel, candidatesModel, evalMatrix, evalRunTable, exportHref, outcomeOf, targetHref } from "../ui/pages/annotations.js";
import { clientTable, engineRunTable, providerTable, storageFacts, tableSizes } from "../ui/pages/settings.js";

describe("stage 6 pages", () => {
  const T = "2026-10-25T10:00:00.000Z";

  test("benchmark candidates table: one row per conversation linking to it, the reasons with their numbers, marked and the model review beside them; empty says what fills it", () => {
    const m = candidatesModel([
      { conversation_id: "cv_a", score: 1.4567, reasons: [{ code: "cost_per_turn", value: 5 }, { code: "searches", value: 0.123456 }], marked: true, review: { problematic: true, kind: "code", reason: "loops on a failing test", model: "m", at: T } },
      { conversation_id: "cv_b", score: 0.5, reasons: [{ code: "abandoned", value: 1 }], marked: false },
    ]);
    expect(m.columns).toEqual(["Conversation", "Score", "Why", "In the set", "Model review"]);
    expect(m.rows.map((r: any) => r.href)).toEqual(["#/conversations/cv_a", "#/conversations/cv_b"]);
    expect(m.rows[0]!.cells).toEqual(["cv_a", { text: "1.46", cls: "num" }, "cost_per_turn 5, searches 0.12", "yes", "problematic (code): loops on a failing test"]);
    expect(m.rows[1]!.cells.slice(3)).toEqual(["—", "—"]);
    expect(candidatesModel([]).empty.length).toBeGreaterThan(40);
  });

  test("stage 6 actions: each POST as the pages build it, the spending ones priced by GET estimate, flags by target kind", () => {
    expect(actionRequest("run", "cv1", {})).toEqual({ path: "reflection/run", body: { conversation_id: "cv1" } });
    expect(actionRequest("run", null, { conversation_id: "cv2" })).toEqual({ path: "reflection/run", body: { conversation_id: "cv2" } });
    expect(actionRequest("dry_run", "cv1", { from_turn: "2", to_turn: "" })).toEqual({ path: "reflection/dry-run", body: { conversation_id: "cv1", from_turn: 2 } });
    expect(actionRequest("compare", "rq1", { models: "claude-haiku-4-5, gpt-5-codex  x", body: "forwarded", annotation_id: "" })).toEqual({ path: "compare", body: { request_id: "rq1", models: ["claude-haiku-4-5", "gpt-5-codex", "x"], body: "forwarded" } });
    expect(actionRequest("compare", null, { request_id: "rq2", models: "m", annotation_id: "an_1" }).body).toEqual({ request_id: "rq2", models: ["m"], body: "client", annotation_id: "an_1" });
    expect(actionRequest("eval", "an_1", {})).toEqual({ path: "eval", body: { annotation_ids: ["an_1"] } });
    expect(actionRequest("eval", null, { status: "resolved" })).toEqual({ path: "eval", body: { status: "resolved" } });
    expect(actionRequest("resolve", "an_1", { status: "wont_fix", resolution: "" })).toEqual({ path: "annotations/an_1/resolve", body: { status: "wont_fix" } });
    expect(actionRequest("flag", "rq1", { label: "missed_memory", ref_id: "mem_1", note: "should have come" }, "request")).toEqual({
      path: "annotations", body: { target_kind: "request", target_id: "rq1", label: "missed_memory", ref_id: "mem_1", note: "should have come" },
    });
    expect(actionRequest("flag", "m1", { label: "memory_wrong" }).body.target_kind).toBe("memory");
    for (const a of ["run", "dry_run", "compare", "eval"]) expect(SPENDING.has(a)).toBe(true);
    expect(FLAG_LABELS.request).toContain("memory_baseline");
    expect(Object.keys(FLAG_LABELS).sort()).toEqual(["conversation", "memory", "reflection_run", "request", "turn"]);
    // each says what happens and which models it may call; dry-run saves nothing
    expect(confirmText("run", { id: "cv1", input: {} })).toMatch(/cv1.*reflection model.*judge.*maintenance/);
    expect(confirmText("dry_run", { id: "cv1", input: { from_turn: "2", to_turn: "4" } })).toMatch(/turns 2 to 4 of conversation cv1.*saves nothing/);
    expect(confirmText("compare", { id: "rq1", input: { models: "a, b", body: "forwarded", annotation_id: "an_1" } })).toMatch(/rebuilt forwarded body.*rq1 to a, b.*flag an_1/);
    expect(confirmText("eval", { id: null, input: { status: "open" } })).toMatch(/every open flag.*memory_baseline by two calls/);
    expect(confirmText("flag", { id: "rq1", kind: "reflection_run", input: { label: "other" } })).toMatch(/on this reflection run/);
    expect(confirmText("resolve", { id: "an_1", input: { status: "resolved", resolution: "fixed" } })).toMatch(/Undo/);
  });

  test("a late estimate reply never lands on a cancelled and reopened dialog: only the latest ask's reply is shown", async () => {
    const replies: ((v: unknown) => void)[] = [];
    vi.stubGlobal("fetch", () => new Promise((ok) => replies.push(ok)));
    try {
      const act = new Act({ action: "compare", id: "rq1", onDone: () => {} });
      act.setState = ((p: any) => Object.assign(act.state, typeof p === "function" ? p(act.state) : p)) as never;
      const answer = (est: unknown) => ({ ok: true, json: async () => est });
      const settle = () => new Promise((r) => setTimeout(r, 0));
      act.check({ models: "a" });
      act.close();
      act.check({ models: "b" });
      expect(replies).toHaveLength(2);
      replies[0]!(answer({ parts: [], total_usd: 1, spent_today: 0, cap: 1, refusal: null, which: "a" }));
      await settle();
      expect(act.state.est).toBeNull();
      replies[1]!(answer({ parts: [], total_usd: 2, spent_today: 0, cap: 1, refusal: null, which: "b" }));
      await settle();
      expect(act.state.est.which).toBe("b");
      // cancelled with nothing reopened: the reply is dropped too
      act.close();
      act.check({ models: "c" });
      act.close();
      replies[2]!(answer({ which: "c" }));
      await settle();
      expect(act.state.est).toBeNull();
      // a body whose encoding would pass Node's 16 KiB header limit (a bare 431) is refused in the page, before any request
      act.check({ models: "א".repeat(2500) }); // 2,500 Hebrew letters: 15,000 encoded characters
      await settle();
      expect(replies).toHaveLength(3);
      expect(act.state.estError.message).toMatch(/too long to send/);
      act.check({ models: "a".repeat(2500) });
      expect(replies).toHaveLength(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("reflection models: runs with outcome (failure, partial, ok), usage and links; parked; maintenance; a run's decisions", () => {
    const run = { id: "ref1", conversation_id: "cv1", at: T, from_turn: 1, to_turn: 3, memories_returned: 3, saved: 1, unchanged: 1, failed: 1, failure: null, partial: true, model: "claude-haiku-4-5", usage_input: 1000, usage_output: null, ms: 2000, prompt_hash: "abc" };
    const runs = [run, { ...run, id: "ref2", failure: "parse", partial: false }, { ...run, id: "ref3", failed: 0, partial: false }];
    const t = runTable(runs, "UTC");
    expect(t.rows[0]!.href).toBe("#/reflection/ref1");
    expect(cells(t.rows[0])).toEqual(["2026-10-25 10:00", "cv1", "1–3", "3", "1", "1", "1", "partial", "claude-haiku-4-5", "1,000 / —", "2,000 ms", "abc"]);
    expect(runs.map(runOutcome)).toEqual(["partial", "parse", "ok"]);
    expect(t.rows.map((r) => r.cls)).toEqual(["warn", "warn", undefined]);
    expect(t.rows[0]!.cells[1]).toEqual({ text: "cv1", href: "#/conversations/cv1" });
    expect(runQuery({ failure: "parse", cursor: "c" })).toEqual({ failure: "parse", cursor: "c", limit: 50 });
    expect(cells(parkedTable([{ id: "cv9", project: null, last_failure: "save", reflected_through: 4, last_at: T }], "UTC").rows[0])).toEqual(["cv9", "—", "save", "4", "2026-10-25 10:00"]);
    const m = maintenanceTable([{ id: "e1", at: T, code: "maintenance.failed", ref_id: "mem1", message: "locked", json: null }], "UTC");
    expect(m.rows[0]!.cls).toBe("warn");
    expect(m.rows[0]!.cells[2]).toEqual({ text: "mem1", href: "#/memories/mem1" });
    expect(parkedTable([], "UTC").empty).toMatch(/Run now/);
    const d = runDecisionTable([{ id: "sd1", at: T, memory_id: "mem1", outcome: "created", relationship: "distinct", judge: "distinct", judge_ms: 30, candidates: 2, best_json: null, error_code: null }], "UTC");
    expect(cells(d.rows[0])).toEqual(["2026-10-25 10:00", "mem1", "created", "distinct", "distinct", "30 ms", "2", "—", "—"]);
  });

  test("cost models: groups with the total beside unknown rows (never $0), unknown rows with the reason, prices per engine run, the chart's series", () => {
    const groups = [{ key: "claude-haiku-4-5", agent: 0.5, side: 0, overhead: 0.0012345, unknown_rows: 0, total: 0.5012345, reported: 0.5, priced: 0.0012345 }, { key: "mystery", agent: 0, side: 0, overhead: 0, unknown_rows: 3, total: 0, reported: 0, priced: 0 }];
    const t = costTable(groups, "model");
    expect(t.columns).toEqual(["Model", "Agent (known)", "Side (known)", "Overhead (known)", "Total", "Reported", "Priced", "Unknown rows", "Tokens in", "Tokens out", "$ / 1M tokens", "Success"]);
    const more = costTable([{ ...groups[0], input_tokens: 1200, output_tokens: 30, usd_per_mtok: 3.5 }], "model", [{ family: "code", model: "claude-haiku-4-5", success: 0.8, graded: 12 }, { family: "deep", model: "claude-haiku-4-5", success: null, graded: 1 }]);
    expect(cells(more.rows[0]).slice(8)).toEqual(["1,200", "30", "$3.50", "code 80% (12)"]);
    expect(cells(t.rows[1]).slice(8)).toEqual(["0", "0", "—", "—"]);
    expect(costTable(groups, "day").columns).toHaveLength(8);
    expect(cells(t.rows[0]).slice(0, 8)).toEqual(["claude-haiku-4-5", "$0.50", "$0.00", "$0.001235", "$0.50", "$0.50", "$0.001235", "0"]);
    expect(cells(t.rows[1])[4]).toBe("unknown (3 rows)");
    const u = unknownTable([{ request_id: "rq1", conversation_id: "cv1", at: T, model: "mystery", reason: "no_price" }, { request_id: "rq2", conversation_id: "cv1", at: T, model: "m", reason: "null_usage" }], "UTC");
    expect(u.rows.map((r) => cells(r)[3])).toEqual(["no price for the model", "usage not reported"]);
    expect(u.rows[0]!.href).toBe("#/conversations/cv1");
    const p = priceTable([{ id: "run_a", version: "0.1.0", started_at: T, prices: { "claude-haiku-4-5": { in: 1, out: 5, cache_read: 0.1 } } }], "UTC");
    expect(cells(p.rows[0])).toEqual(["run_a", "0.1.0", "2026-10-25 10:00", "claude-haiku-4-5", "$1", "$5", "$0.1", "—"]);
    const day = costSeries({ group: "day", range: { from: "2026-10-23", to: "2026-10-25" }, groups: [{ key: "2026-10-24", agent: 1, side: 2, overhead: 3 }] });
    expect(day).toEqual({ labels: ["2026-10-23", "2026-10-24", "2026-10-25"], series: [{ name: "agent", values: [0, 1, 0] }, { name: "side", values: [0, 2, 0] }, { name: "overhead", values: [0, 3, 0] }] });
    expect(costSeries({ group: "model", range: { from: "x", to: "x" }, groups }).labels).toEqual(["claude-haiku-4-5", "mystery"]);
  });

  test("models models: catalog with prices and aliases, aliases, bindings, latency per model and provider, compare groups side by side", () => {
    const aliases = { sonnet: { model: "claude-sonnet-4-5" }, fast: { pick: "fast" } };
    const c = catalogTable([{ name: "claude-sonnet-4-5", provider: "anthropic", kind: "anthropic", tier: "code", price: { in: 3, out: 15, cache_read: 0.3, cache_write: 3.75 } }, { name: "local", provider: "ollama", kind: null, tier: "code", price: null }], aliases);
    expect(cells(c.rows[0])).toEqual(["claude-sonnet-4-5", "anthropic", "anthropic", "code", "$3", "$15", "$0.3", "$3.75", "sonnet"]);
    expect(cells(c.rows[1]).slice(2)).toEqual(["—", "code", "—", "—", "—", "—", "—"]);
    expect(aliasTable(aliases).rows.map(cells)).toEqual([["sonnet", "claude-sonnet-4-5"], ["fast", "the fast tier's pick"]]);
    const bound = bindingTable([{ conversation_id: "cv1", bound_model: "m", bound_at: T, expires_at: "2026-10-26T10:00:00.000Z" }, { conversation_id: "cv2", bound_model: "m", bound_at: "2026-10-01T10:00:00.000Z", expires_at: "2026-10-02T10:00:00.000Z" }], "UTC", Date.parse(T));
    expect(bound.columns).toEqual(["Conversation", "Bound model", "Bound at", "Expires"]);
    expect(bound.rows[0]!.href).toBe("#/conversations/cv1");
    expect(bound.rows.map((r) => [cells(r)[3], r.cls])).toEqual([["2026-10-26 10:00", undefined], ["expired 2026-10-02 10:00", "muted"]]);
    const s = statsTable([{ model: "m", provider: "p", requests: 10, errors: 1, error_rate: 0.1, switches: 2, translated: 3, native: 7, ttfb_ms_p50: 100, ttfb_ms_p95: null, duration_ms_p95: 900 }]);
    expect(cells(s.rows[0])).toEqual(["m", "p", "10", "1", "10.0%", "2", "7", "3", "100 ms", "—", "900 ms"]);
    expect(s.rows[0]!.cls).toBe("warn");
    expect(groupTable([{ id: "cmp_1", requests: 2, first_at: T }], "UTC").rows[0]!.href).toBe("#/models/cmp_1");
    const side = compareTable([
      { id: "rq1", requested_model: "a", served_model: "a", served_provider: "p", ok: true, usage_input: 10, usage_output: 5, cache_read: null, cache_write: null, cost: null, cost_unknown_reason: "no_price", first_byte_ms: 50, duration_ms: 90, stop_reason: "end_turn" },
      { id: "rq2", requested_model: "b", served_model: "b", served_provider: "q", ok: false, error: { code: "upstream.http_529" }, cost: 0.02, duration_ms: 10 },
    ]);
    expect(side.columns).toEqual(["", "a", "b"]);
    expect(side.rows.find((r) => r.key === "Cost")!.cells).toEqual(["Cost", "unknown (no price)", "$0.02"]);
    expect(side.rows.find((r) => r.key === "Outcome")!.cells).toEqual(["Outcome", "ok", "upstream.http_529"]);
  });

  test("models page: the fallbacks render as text cells (an event json with <script> renders escaped)", () => {
    const t = fallbackTable([{ model: "<script>alert(1)</script>", count: 3, lastReason: "cooldown", lastAt: "2026-10-25T10:00:00.000Z" }], "UTC");
    expect(t.columns).toEqual(["Model", "Fallbacks", "Last reason", "Last at"]);
    expect(cells(t.rows[0])).toEqual(["<script>alert(1)</script>", "3", "cooldown", "2026-10-25 10:00"]);
    expect(t.rows[0]!.cells.every((c: any) => typeof c === "string" || typeof c.text === "string")).toBe(true); // text cells only: the table escapes them
    expect(fallbackTable([], "UTC").empty).toMatch(/fallback/i);
  });

  test("errors models: groups by code, owner and retry with first and last seen and the per-day counts; the trend's six largest; samples", () => {
    const range = { from: "2026-10-23", to: "2026-10-25" };
    const g = { code: "upstream.http_529", kind: "error", owner: "provider", retry: "unknown", count: 3, first_seen: "2026-09-01T00:00:00.000Z", last_at: T, by_day: { "2026-10-23": 1, "2026-10-25": 2 }, samples: [{ at: T, conversation_id: "cv1", request_id: "rq1", message: "overloaded" }] };
    const t = errorTable([g], range, "UTC");
    expect(cells(t.rows[0])).toEqual(["upstream.http_529", "error", "provider", "unknown", "3", "2026-09-01 00:00", "2026-10-25 10:00", "1 · 0 · 2"]);
    const groups = Array.from({ length: 8 }, (_, i) => ({ ...g, code: `c${i}` }));
    const trend = trendSeries(groups, range);
    expect(trend.series).toHaveLength(6);
    expect(trend.series[0]).toEqual({ name: "c0 (provider)", values: [1, 0, 2] });
    expect(sampleTable(g.samples, "UTC").rows[0]!.href).toBe("#/conversations/cv1");
  });

  test("annotation models: filters, target links, export link, rows; outcomes never pass an unknown; the matrix per case per engine version", () => {
    expect(annotationQuery({ status: "open", label: "slow", cursor: "c" })).toEqual({ status: "open", label: "slow", target_kind: undefined, cursor: "c", limit: 50 });
    expect([targetHref("memory", "m1"), targetHref("conversation", "cv1"), targetHref("reflection_run", "ref1"), targetHref("request", "rq1")]).toEqual(["#/memories/m1", "#/conversations/cv1", "#/reflection/ref1", undefined]);
    expect(exportHref({ status: "open", label: "missed_memory", target_kind: "request" })).toBe("/_commons/api/v1/annotations/export.jsonl?status=open&label=missed_memory");
    expect(exportHref({})).toBe("/_commons/api/v1/annotations/export.jsonl");
    const a = { id: "an_1", target_kind: "memory", target_id: "m1", label: "memory_wrong", ref_id: null, note: "wrong date", status: "open", compare_group: "cmp_1", resolution: null, created_at: T };
    const t = annotationTable([a], "UTC");
    expect(t.rows[0]!.href).toBe("#/annotations/an_1");
    expect(cells(t.rows[0])).toEqual(["2026-10-25 10:00", "an_1", "memory m1", "memory_wrong", "—", "wrong date", "open", "cmp_1", "—"]);
    expect(t.rows[0]!.cells[7]).toEqual({ text: "cmp_1", href: "#/models/cmp_1" });
    // §7.2: a target or expected memory that is gone reads as deleted, still linked to its page (which offers undelete)
    const gone = annotationTable([{ ...a, ref_id: "m2", target_deleted: 1, ref_deleted: 1 }], "UTC").rows[0]!;
    expect([gone.cells[2], gone.cells[4]]).toEqual([{ text: "memory m1 (deleted)", href: "#/memories/m1" }, { text: "m2 (deleted)", href: "#/memories/m2" }]);

    expect(outcomeOf({ label: "missed_memory", passed: 1, detail: {} }).short).toBe("passed");
    expect(outcomeOf({ label: "missed_memory", passed: 0, detail: {} }).short).toBe("failed");
    expect(outcomeOf({ label: "good_example", passed: null, detail: { na: true, reason: "good_example is not evaluated" } })).toEqual({ short: "n/a", why: "good_example is not evaluated" });
    expect(outcomeOf({ label: "slow", passed: null, detail: { models: ["m"] } }).short).toBe("pending");
    expect(outcomeOf({ label: "memory_baseline", passed: null, detail: { a: {}, b: {} } }).short).toBe("pending");
    expect(outcomeOf({ label: "memory_baseline", passed: null, detail: { verdict: "same", order: ["with", "without"] } }).short).toBe("same");
    expect(outcomeOf({ label: "memory_wrong", passed: null, detail: { reason: "the judge was silent" } })).toEqual({ short: "inconclusive", why: "the judge was silent" });

    const runs = [
      { run: { id: "ev_2", at: "2026-10-25T12:00:00.000Z", version: "0.2.0" }, results: [{ annotation_id: "an_1", label: "missed_memory", passed: 1, detail: {} }] },
      { run: { id: "ev_1", at: T, version: "0.1.0" }, results: [{ annotation_id: "an_1", label: "missed_memory", passed: 0, detail: {} }, { annotation_id: "an_2", label: "slow", passed: null, detail: {} }] },
    ];
    const m = evalMatrix(runs, "UTC");
    expect(m.columns).toEqual(["Flag", "Label", "0.2.0 · 2026-10-25 12:00", "0.1.0 · 2026-10-25 10:00"]);
    expect(m.rows.map(cells)).toEqual([["an_1", "missed_memory", "passed", "failed"], ["an_2", "slow", "—", "pending"]]);
    expect(evalRunTable([{ id: "ev_1", at: T, version: null, source: "cli", cases: 2, passed: 1 }], "UTC").rows[0]!.href).toBe("#/annotations/ev_1");
  });

  test("memory_baseline: blind before the verdict (A and B only), then each slot's arm with tokens, cost and duration", () => {
    const blind = baselineModel({ label: "memory_baseline", model: "m", a: { answer: "first", error: null }, b: { answer: "second", error: null } });
    expect(blind).toEqual({ blind: true, model: "m", answers: [{ slot: "A", answer: "first", error: null }, { slot: "B", answer: "second", error: null }] });
    const arm = (n: number) => ({ request_id: `rq${n}`, usage_input: n * 100, usage_output: n, cache_read: 0, cache_write: null, cost: n === 1 ? null : 0.002, ms: n * 10, error: null });
    const shown = baselineModel({ label: "memory_baseline", model: "m", order: ["without", "with"], a: { answer: "first" }, b: { answer: "second" }, with_memory: arm(2), without_memory: arm(1), memory_ids: ["mem1"], verdict: "b", note: "B knew the shell style" });
    expect(shown.blind).toBe(false);
    expect(shown.answers.map((x: any) => [x.slot, x.arm, x.answer, x.usage_input])).toEqual([["A", "without memory", "first", 100], ["B", "with memory", "second", 200]]);
    expect(shown).toMatchObject({ verdict: "B better", note: "B knew the shell style", memory_ids: ["mem1"] });
    expect(armTable(shown.answers).rows.map(cells)).toEqual([["A", "without memory", "100", "1", "0 / —", "unknown", "10 ms", "—"], ["B", "with memory", "200", "2", "0 / —", "$0.002", "20 ms", "—"]]);
  });

  test("settings models: key and token presence only, engine runs, table sizes measured or not, the growth projection against storage_warn_gb", () => {
    expect(providerTable({ anthropic: { kind: "anthropic", url: null, key: true }, openai: { kind: "openai", url: "http://x", key: false } }).rows.map((r) => [cells(r), r.cls])).toEqual([
      [["anthropic", "anthropic", "default", "present"], undefined], [["openai", "openai", "http://x", "absent"], "warn"],
    ]);
    expect(cells(clientTable({ librechat: { mode: "chat", project: "personal", side_models: ["a", "b"], session_header: null, token: true } }).rows[0])).toEqual(["librechat", "chat", "personal", "a, b", "—", "present"]);
    expect(cells(engineRunTable([{ id: "run_a", kind: "serve", command: "serve", started_at: T, version: "0.1.0", git_sha: null, config_hash: "h1" }], "UTC").rows[0])).toEqual(["2026-10-25 10:00", "run_a", "serve", "serve", "0.1.0", "—", "h1"]);
    expect(tableSizes([{ name: "requests", rows: 10, bytes: null }, { name: "events", rows: 2, bytes: 4096 }]).rows.map(cells)).toEqual([["requests", "10", "not measured"], ["events", "2", "4.1 KB"]]);
    const s = { db_bytes: 1e9, trajectories_bytes: 0, requests_per_day_30d: 12.34, bytes_per_day: 5e8, projected_bytes_30d: 16e9, warn: false };
    expect(storageFacts(s, 10).at(-1)).toEqual(["Warning at (storage_warn_gb)", "10 GB · the projection passes it"]);
    expect(storageFacts({ ...s, warn: true }, 10).at(-1)![1]).toBe("10 GB · over it now");
    expect(storageFacts({ ...s, projected_bytes_30d: 1e9 }, 10).at(-1)![1]).toBe("10 GB");
  });
});

// ---- M10.6 Stage 4: Tools and Compare pages ----------------------------------------------------------------

import { perToolTable, toolsView } from "../ui/pages/tools.js";
import { compareView } from "../ui/pages/compare.js";
import { questionTile } from "../ui/pages/overview.js";
import { DIRECTION as UI_DIRECTION, VOLUME as UI_VOLUME } from "../ui/lib/direction.js";
import { DIRECTION, VOLUME_METRICS } from "../src/measure/baseline.ts";

describe("M10.6 pages", () => {
  test("toolsView: the per-tool table, offered and never called, oversized results linked to their conversation, ≈ on the definitions' share", () => {
    const d = {
      offered_mean: 12.5, def_share: 0.234,
      per_tool: [{ name: "search_web", calls: 4, result_chars_p95: 41000, error_rate: 0.25, oversized: 1 }, { name: "read_file", calls: 1, result_chars_p95: null, error_rate: null, oversized: 0 }],
      unused: ["run_shell"],
      oversized: [{ conversation_id: "cv1", request_id: "rq2", name: "search_web", chars: 41000 }],
    };
    const tree = toolsView(d, "UTC");
    const text = textOf(tree);
    expect(text).toContain("≈ 23.4%");
    expect(text).toContain("12.5");
    expect(text).toContain("run_shell");
    expect(perToolTable(d.per_tool).rows.map((r) => [cells(r), r.cls])).toEqual([[["search_web", "4", "41,000", "25.0%", "1"], "warn"], [["read_file", "1", "—", "—", "0"], undefined]]);
    expect(walk(tree).filter((n) => n.type === "a").map((n) => n.props.href)).toEqual(["#/conversations/cv1"]);
    const none = textOf(toolsView({ offered_mean: null, def_share: null, per_tool: [], unused: [], oversized: [] }, "UTC"));
    expect(none).toMatch(/No tool call in this range/);
    expect(none).toMatch(/Every offered tool was called/);
    expect(none).not.toContain("≈");
  });

  test("compareView: better / worse / same / changed / n/a per metric, as diffBaselines", () => {
    const file = (label: string, m: Record<string, number | null>) => ({ label, metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === null ? { value: null, reason: "none" } : { value: v }])) });
    const a = file("before", { cost_per_turn_usd_p50: 0.02, cache_read_share: 0.7, agent_input_tokens_p50: 5000, tool_def_share: null, model_spend_share: 0.5, error_rate: 0.01 });
    const b = file("after", { cost_per_turn_usd_p50: 0.01, cache_read_share: 0.5, agent_input_tokens_p50: 5040, tool_def_share: 0.4, model_spend_share: 0.9, error_rate: 0.02 });
    const t = compareView(a, b);
    expect(t.columns).toEqual(["Metric", "before", "after", "Change", "Verdict"]);
    const verdicts = Object.fromEntries(t.rows.map((r) => [r.key, cells(r)[4]]));
    expect(verdicts).toEqual({ cost_per_turn_usd_p50: "better", agent_input_tokens_p50: "same", model_spend_share: "changed", error_rate: "worse", cache_read_share: "worse", tool_def_share: "n/a" });
    const cost = t.rows.find((r) => r.key === "cost_per_turn_usd_p50")!;
    expect(cells(cost)).toEqual(["cost per turn usd p50", "$0.02", "$0.01", "-$0.01", "better"]);
    expect(t.rows.find((r) => r.key === "error_rate")!.cls).toBe("warn");
  });

  test("the UI direction table equals DIRECTION in src/measure/baseline.ts", () => {
    expect(UI_DIRECTION).toEqual(DIRECTION);
    expect([...UI_VOLUME].sort()).toEqual([...VOLUME_METRICS].sort());
  });

  test("compareView: a volume metric across ranges of different length is not comparable, as diffBaselines; files without a range compare as before", () => {
    const file = (label: string, from: string, to: string, m: Record<string, number>) => ({ label, range: { from, to }, metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { value: v }])) });
    const t = compareView(file("a", "2026-11-10", "2026-11-16", { agent_spend_usd: 1, cost_per_turn_usd_p50: 0.01 }), file("b", "2026-11-11", "2026-12-10", { agent_spend_usd: 19, cost_per_turn_usd_p50: 0.02 }));
    expect(Object.fromEntries(t.rows.map((r) => [r.key, cells(r)[4]]))).toEqual({ cost_per_turn_usd_p50: "worse", agent_spend_usd: "not comparable" });
    expect(t.rows.find((r) => r.key === "agent_spend_usd")!.cls).toBeUndefined();
  });

  test("Overview cost per question tile: p50 with p95 beside it; n/a with its reason", () => {
    expect(questionTile({ cost_per_turn_usd_p50: { value: 0.012 }, cost_per_turn_usd_p95: { value: 0.3 } })).toMatchObject({ label: "cost per question (median)", text: "$0.01 · p95 $0.30", na: false });
    expect(questionTile({ cost_per_turn_usd_p50: { value: null, reason: "no turns started in range" }, cost_per_turn_usd_p95: { value: null } }).text).toBe("n/a: no turns started in range");
  });

  test("Inbox lists oversized_tool_results and searches_per_turn_p95 breaches like the others", () => {
    const empty = { unassigned: [], open_annotations: [], new_error_codes: [], ui_memory: [], parked: [], conversation_splits: [], baseline_sample: [], week: "2026-W47" };
    const sec = inboxSections({ ...empty, threshold_breaches: [{ name: "oversized_tool_results", value: 2, warn: true }, { name: "searches_per_turn_p95", value: 6, warn: true }] }, "UTC").find((x) => x.key === "threshold_breaches")!;
    expect(sec.table.rows.map(cells)).toEqual([["oversized tool results", "2"], ["searches per turn p95", "6"]]);
  });
});

describe("design system", () => {
  const uiDir = join(import.meta.dirname, "..", "ui");
  const cssFiles = [join(uiDir, "style.css"), ...readdirSync(join(uiDir, "css")).filter((f) => f.endsWith(".css")).map((f) => join(uiDir, "css", f))];

  test("every ui css file uses logical properties", () => {
    const bad = /\b(margin|padding|border)-(left|right)\b|(^|[\s;{])(left|right)\s*:|text-align:\s*(left|right)|float:\s*(left|right)/m;
    for (const f of cssFiles) expect(readFileSync(f, "utf8"), f).not.toMatch(bad);
  });

  test("theme cycles system → light → dark → system; unknown → system", () => {
    expect(THEMES).toEqual(["system", "light", "dark"]);
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
    expect(nextTheme("purple")).toBe("system");
  });

  test("tokens define every colour in both schemes", () => {
    const css = readFileSync(join(uiDir, "css", "tokens.css"), "utf8");
    const names = (block: string) => new Set(block.match(/--c-[\w-]+(?=\s*:)/g));
    const light = css.match(/:root\s*\{([^}]*)\}/)![1]!;
    const dark = css.match(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/)![1]!;
    const media = css.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/)![1]!;
    expect(names(light).size).toBeGreaterThan(10);
    for (const n of names(light)) {
      expect(names(dark).has(n), `dark ${n}`).toBe(true);
      expect(names(media).has(n), `media ${n}`).toBe(true);
    }
  });
});

describe("string table", () => {
  test("t fills placeholders and returns a missing key as itself", () => {
    expect(t("app.notFoundBody", { page: "x" })).toBe('No page "x". Pick one on the left.');
    expect(t("no.such.key")).toBe("no.such.key");
    expect(t("theme.button", { theme: "Dark" })).toBe("Theme: Dark");
  });

  test("the Hebrew table has every EN key, no other, and the only {placeholders} that EN has (a plural form may drop {n})", () => {
    expect(Object.keys(HE).sort()).toEqual(Object.keys(EN).sort());
    const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const k of Object.keys(EN)) for (const h of holes(HE[k]!)) expect(holes(EN[k]!), k).toContain(h);
    for (const k of Object.keys(HE)) expect(HE[k]!.trim(), k).not.toBe("");
  });

  test("t answers in the set language, falls back to English for a key Hebrew lacks, and the default is English", () => {
    expect(getLang()).toBe("en");
    expect(nextLang("en")).toBe("he");
    expect(nextLang("he")).toBe("en");
    try {
      setLang("he");
      expect(t("common.apply")).toBe(HE["common.apply"]);
      expect(t("memory.yesDo", { action: "x" })).toBe("כן, x");
      expect(t("no.such.key")).toBe("no.such.key");
    } finally {
      setLang("en");
    }
    expect(t("common.apply")).toBe("Apply");
  });

  test("every t() key used in ui/ exists in EN", () => {
    const walkJs = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return n === "vendor" ? [] : statSync(p).isDirectory() ? walkJs(p) : p.endsWith(".js") ? [p] : [];
    });
    const keys = new Set<string>();
    for (const f of walkJs(join(import.meta.dirname, "..", "ui"))) for (const m of readFileSync(f, "utf8").matchAll(/\bt\(\s*["'`]([^"'`]+)["'`]/g)) keys.add(m[1]!);
    expect(keys.size).toBeGreaterThan(5);
    for (const k of keys) expect(EN[k], k).toBeDefined();
    for (const k of [...GROUPS.map((g) => g.label), ...Object.values(PAGE_TITLES)]) expect(EN[k], k).toBeDefined();
  });

  test("pages carry no inline heading, table column or empty-state text (it goes through t())", () => {
    const dir = join(import.meta.dirname, "..", "ui", "pages");
    const inline = /<(?:h[1-4]|th|label|button|summary)[^>]*>[A-Z][A-Za-z ,.()/&'…?:-]*<|\bempty:\s*"|\bempty\("|columns: \[[^\]]*"[A-Z]/;
    const found: string[] = [];
    for (const n of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      readFileSync(join(dir, n), "utf8").split("\n").forEach((line, i) => inline.test(line) && found.push(`${n}:${i + 1} ${line.trim().slice(0, 90)}`));
    }
    expect(found).toEqual([]);
  });
});

describe("rail", () => {
  const ALL = ["chat", "overview", "inbox", "conversations", "memories", "reflection", "cost", "routing", "models", "errors", "tools", "integrations", "compare", "annotations", "settings", "spaces"];
  const noop = () => {};
  const railProps = { expanded: false, open: false, themeLabel: "Theme: System", onPalette: noop, onTheme: noop, onLabels: noop };

  test("the 8 groups reach each of the 16 pages once, Ask first, Spaces second and Settings last", () => {
    const pages = GROUPS.flatMap((g) => g.pages);
    expect(GROUPS.length).toBe(8);
    expect(GROUPS[1]!.pages).toEqual(["spaces"]);
    expect(new Set(pages).size).toBe(pages.length);
    expect([...pages].sort()).toEqual([...ALL].sort());
    expect(Object.keys(PAGE_TITLES).sort()).toEqual([...ALL].sort());
    expect(GROUPS[0]!.pages).toEqual(["chat"]);
    expect(GROUPS.at(-1)!.id).toBe("settings");
    for (const g of GROUPS) expect(ICON_NAMES, g.icon).toContain(g.icon);
  });

  test("every page has its own icon, drawn differently from every other page and from the group icons it is not the face of", () => {
    expect(Object.keys(PAGE_ICONS).sort()).toEqual(Object.keys(PAGE_TITLES).sort());
    const shape = (n: string) => (icon(n) as any).props.children.props.d as string;
    const shapes = Object.values(PAGE_ICONS).map(shape);
    for (const n of Object.values(PAGE_ICONS)) expect(ICON_NAMES, n).toContain(n);
    expect(new Set(shapes).size).toBe(shapes.length);
    for (const g of GROUPS) if (g.pages.length === 1) expect(g.icon, g.id).toBe(PAGE_ICONS[g.pages[0]!]);
    expect(groupTabs("errors").items.every((i) => i.icon === PAGE_ICONS[i.key])).toBe(true);
  });

  test("railModel: the current page marks its group, which links to its first page", () => {
    const m = railModel("annotations");
    expect(m.filter((i) => i.current).map((i) => i.id)).toEqual(["quality"]);
    expect(m.find((i) => i.id === "quality")!.href).toBe("#/errors");
    expect(m.find((i) => i.id === "traffic")).toMatchObject({ label: "Traffic & routing", href: "#/conversations", badge: null, aria: "Traffic & routing" });
  });

  test("groupTabs lists sibling pages only for a group with several pages", () => {
    expect(groupTabs("routing").items.map((i) => [i.key, i.current])).toEqual([["conversations", false], ["routing", true], ["models", false], ["tools", false], ["integrations", false]]);
    expect(groupTabs("routing").label).toBe("Traffic & routing");
    expect(groupTabs("cost").items).toEqual([]);
    expect(groupTabs("chat").items).toEqual([]);
    expect(groupTabs("nope").items).toEqual([]);
  });

  test("badgeMap: inbox items are accent on Overview, errors bad on Quality, sensor alerts warn on Memory; zero or a failed fetch shows none", () => {
    expect(badgeMap({ inbox: 4, errors_7d: 3 }, 1)).toEqual({
      overview: { count: 4, tone: "accent", kind: "review" }, quality: { count: 3, tone: "bad", kind: "errors" }, memory: { count: 1, tone: "warn", kind: "alerts" },
    });
    expect(badgeMap({ inbox: 0, errors_7d: 0 }, 0)).toEqual({});
    expect(badgeMap(null, 0)).toEqual({}); // GET badges failed: no badge, no error
    expect(badgeMap(null, 2)).toEqual({ memory: { count: 2, tone: "warn", kind: "alerts" } });
  });

  test("a badge's meaning is in the collapsed tooltip as well as the aria-label", () => {
    const nodes = walk(Rail({ ...railProps, items: railModel("cost", badgeMap({ inbox: 0, errors_7d: 3 }, 0)) }));
    const quality = nodes.find((n) => n.props.href === "#/errors")!;
    expect(quality.props["aria-label"]).toBe("Quality, 3 errors");
    expect(textOf(walk(quality).find((n) => n.props.class === "tooltip rail-tip"))).toBe("Quality, 3 errors");
    expect(walk(quality).find((n) => n.props.class === "rail-badge bad")).toBeDefined();
    expect(nodes.filter((n) => String(n.props.class ?? "").startsWith("rail-badge")).length).toBe(1);
  });

  test("a badge is said in the item's name; a zero count shows nothing", () => {
    const m = railModel("overview", { quality: { count: 3, tone: "bad", kind: "errors" }, overview: { count: 0, tone: "accent", kind: "review" } });
    expect(m.find((i) => i.id === "quality")).toMatchObject({ aria: "Quality, 3 errors", badge: { count: 3, tone: "bad" } });
    expect(m.find((i) => i.id === "overview")).toMatchObject({ aria: "Overview", badge: null });
  });

  test("collapsed, every rail control shows its name as a .tooltip on hover and keyboard focus", () => {
    const nodes = walk(Rail({ ...railProps, items: railModel("cost") }));
    const controls = nodes.filter((n) => String(n.props.class ?? "").split(" ").includes("rail-item"));
    expect(controls.length).toBe(11); // 7 groups, search, theme, labels, Settings
    for (const c of controls) {
      const tip = walk(c).find((n) => String(n.props.class ?? "").includes("tooltip"));
      expect(tip, String(c.props["aria-label"])).toBeDefined();
      expect(tip!.props.class).toBe("tooltip rail-tip");
      expect(textOf(tip).length).toBeGreaterThan(0);
    }
    const css = readFileSync(join(import.meta.dirname, "..", "ui", "style.css"), "utf8");
    expect(css).toMatch(/\.rail-item:hover \.rail-tip,\s*\.rail-item:focus-visible \.rail-tip\s*\{[^}]*visibility: visible/);
  });

  test("expanded or as the drawer, the names are short labels; the full name stays in aria-label and the tooltip", () => {
    for (const p of [{ expanded: true, open: false }, { expanded: false, open: true }]) {
      const nodes = walk(Rail({ ...railProps, ...p, items: railModel("cost") }));
      expect(nodes.some((n) => String(n.props.class ?? "").includes("tooltip"))).toBe(false);
      const labels = nodes.filter((n) => n.props.class === "rail-label").map((n) => textOf(n));
      expect(labels).toEqual(["Ask", "Spaces", "Overview", "Memory", "Traffic", "Cost", "Quality", "Search", "Theme", p.expanded ? "Hide labels" : "Show labels", "Settings"]);
      const traffic = nodes.find((n) => n.props.href === "#/conversations")!;
      expect(traffic.props["aria-label"]).toBe("Traffic & routing");
      expect(nodes.find((n) => n.props["aria-label"] === "Theme: System")).toBeDefined();
    }
    const tips = walk(Rail({ ...railProps, items: railModel("cost") })).filter((n) => n.props.class === "tooltip rail-tip").map((n) => textOf(n));
    expect(tips).toContain("Traffic & routing");
    expect(tips).toContain("Theme: System");
  });

  test("the rail holds no chat history, New chat or alert (they live on the Chat page)", () => {
    for (const p of [{ expanded: true, open: false }, { expanded: false, open: true }, { expanded: false, open: false }]) {
      const nodes = walk(Rail({ ...railProps, ...p, items: railModel("chat") }));
      expect(nodes.some((n) => ["history", "new-chat"].some((c) => String(n.props.class ?? "").split(" ").includes(c)))).toBe(false);
      expect(nodes.some((n) => n.props.role === "alert" || String(n.props.class ?? "").split(" ").includes("error"))).toBe(false);
    }
  });

  test("the logo slot: an <img alt=\"\"> of brand/logo.svg and a hidden Commons label", () => {
    const nodes = walk(Rail({ ...railProps, items: railModel("cost") }));
    const img = nodes.find((n) => n.type === "img")!;
    expect(img.props).toMatchObject({ src: "brand/logo.svg", alt: "" });
    expect(nodes.some((n) => n.props.class === "sr-only" && textOf(n) === "Commons")).toBe(true);
    const svg = readFileSync(join(import.meta.dirname, "..", "ui", "brand", "logo.svg"), "utf8");
    expect(svg).toContain("currentColor");
    expect(svg).not.toMatch(/<script|\bon\w+=/i);
  });

  test("the rail and its transition: logical sides only, transition off under reduced motion", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "ui", "style.css"), "utf8");
    expect(css).toMatch(/#app \{[^}]*transition: grid-template-columns/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ #app, \.rail-tip \{ transition: none; \}/);
    expect(css).toMatch(/\.rail \{[^}]*border-inline-end/);
  });
});

describe("chat history on the Chat page", () => {
  test("sideOpenAfter: crossing into 64rem or wider opens the column; going narrow keeps the reader's toggle", () => {
    expect(sideOpenAfter(true, false)).toBe(true);
    expect(sideOpenAfter(true, true)).toBe(true);
    expect(sideOpenAfter(false, true)).toBe(true);
    expect(sideOpenAfter(false, false)).toBe(false);
  });

  test("the narrow summary is a 44px control in the normal text size and colour, labelled Chats", () => {
    const nodes = walk(html`<${Chat} id=${null} state=${{}} tz="UTC" />`);
    expect(textOf(nodes.find((n) => n.props.class === "chat-side-sum"))).toBe("Chats");
    const css = readFileSync(join(import.meta.dirname, "..", "ui", "style.css"), "utf8");
    const rule = css.match(/\.chat-side-sum \{([^}]*)\}/)![1]!;
    expect(rule).toMatch(/min-block-size: 44px/);
    expect(rule).toMatch(/font-size: var\(--fs-4\)/);
    expect(rule).toMatch(/color: var\(--c-fg\)/);
  });

  test("the Chat page holds New chat above the chat history, in a side column", () => {
    const nodes = walk(html`<${Chat} id=${null} state=${{}} tz="UTC" />`);
    const side = nodes.find((n) => String(n.props.class ?? "").split(" ").includes("chat-side"))!;
    expect(side).toBeDefined();
    const inSide = walk(side);
    const newChat = inSide.findIndex((n) => String(n.props.class ?? "").split(" ").includes("new-chat"));
    const hist = inSide.findIndex((n) => n.props.class === "history");
    expect(newChat).toBeGreaterThanOrEqual(0);
    expect(inSide[newChat]!.props.href).toBe("#/chat?new=1");
    expect(hist).toBeGreaterThan(newChat);
    expect(nodes.findIndex((n) => n.props.class === "chat")).toBeGreaterThan(nodes.indexOf(side)); // the thread comes after the column
  });
});

describe("trend chip", () => {
  test("trendTone: the arrow shows the move, the tone whether it helps (DIRECTION)", () => {
    expect(trendTone("cost_per_turn_usd_p50", -0.01)).toEqual({ arrow: "↓", tone: "good" }); // lower is better, went down
    expect(trendTone("cost_per_turn_usd_p50", 0.01)).toEqual({ arrow: "↑", tone: "bad" });
    expect(trendTone("cache_read_share", 0.1)).toEqual({ arrow: "↑", tone: "good" }); // higher is better, went up
    expect(trendTone("cache_read_share", -0.1)).toEqual({ arrow: "↓", tone: "bad" });
  });

  test("trendTone: a metric with no better direction is neutral, whatever the move", () => {
    expect(trendTone("model_spend_share", 0.4)).toEqual({ arrow: "↑", tone: "neutral" });
    expect(trendTone("not_in_direction", -2)).toEqual({ arrow: "↓", tone: "neutral" });
  });

  test("trendTone: a zero or unknown delta gives no chip", () => {
    for (const d of [0, null, undefined, NaN, Infinity]) expect(trendTone("error_rate", d as any)).toBeNull();
  });

  test("trendChip: words carry the meaning (percent, direction, verdict); no base means no percent", () => {
    expect(trendChip("cost_per_turn_usd_p50", 0.02, 0.0164)).toEqual({ arrow: "↓", tone: "good", text: "18.0% lower, better" });
    expect(trendChip("error_rate", 0.01, 0.02)).toEqual({ arrow: "↑", tone: "bad", text: "100.0% higher, worse" });
    expect(trendChip("model_spend_share", 0.5, 0.9)).toEqual({ arrow: "↑", tone: "neutral", text: "80.0% higher, changed" });
    expect(trendChip("error_rate", 0, 0.02)).toEqual({ arrow: "↑", tone: "bad", text: "higher, worse" });
    expect(trendChip("error_rate", 0.02, 0.02)).toBeNull();
    expect(trendChip("error_rate", null, 0.02)).toBeNull();
  });

  test("Compare: better, worse and changed rows carry a chip in the Verdict column; same, n/a and not comparable do not", () => {
    const file = (label: string, m: Record<string, number | null>) => ({ label, metrics: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { value: v }])) });
    const t = compareView(file("a", { cost_per_turn_usd_p50: 0.02, error_rate: 0.01, model_spend_share: 0.5, agent_input_tokens_p50: 5000 }), file("b", { cost_per_turn_usd_p50: 0.01, error_rate: 0.02, model_spend_share: 0.9, agent_input_tokens_p50: 5040 }));
    const chip = (k: string) => (t.rows.find((r) => r.key === k)!.cells[4] as any).chip ?? null;
    expect(chip("cost_per_turn_usd_p50")).toEqual({ arrow: "↓", tone: "good", text: "50.0% lower, better" });
    expect(chip("error_rate")).toMatchObject({ tone: "bad" });
    expect(chip("model_spend_share")).toMatchObject({ tone: "neutral" });
    expect(chip("agent_input_tokens_p50")).toBeNull(); // "same" (under 1%): no chip
    const td = walk(table(t)).filter((n) => n.type === "td");
    const chips = td.flatMap((n) => walk(n)).filter((n) => String(n.props.class ?? "").startsWith("trend "));
    expect(chips.map((n) => n.props.class).sort()).toEqual(["trend bad", "trend good", "trend neutral"]);
    expect(chips.length).toBe(3);
    for (const c of chips) {
      const arrow = walk(c).find((n) => n.props["aria-hidden"] === "true")!;
      expect(["↑", "↓"]).toContain(textOf(arrow));
      expect(textOf(c)).toMatch(/(lower|higher), (better|worse|changed)$/);
    }
    const css = readFileSync(join(import.meta.dirname, "..", "ui", "css", "components.css"), "utf8");
    for (const tone of ["good", "bad", "warn", "neutral"]) expect(css, tone).toMatch(new RegExp(`\\.trend\\.${tone} \\{`));
  });
});

describe("signal header", () => {
  test("dateLine shows the day in the browser's time zone and names the zone", () => {
    const at = new Date("2026-12-17T23:30:00Z");
    expect(dateLine(at, "Asia/Jerusalem")).toMatch(/18 December 2026 · Asia\/Jerusalem$/);
    expect(dateLine(at, "UTC")).toMatch(/17 December 2026 · UTC$/);
  });

  test("the header's button opens the palette", () => {
    let opened = 0;
    const btn = walk(Header({ tz: "UTC", now: new Date(0), onPalette: () => opened++ })).find((n) => n.type === "button")!;
    expect(textOf(btn)).toContain("Ask Commons or jump to…");
    btn.props.onClick();
    expect(opened).toBe(1);
  });
});

import { paletteItems } from "../ui/lib/palette.js";

describe("palette", () => {
  const pages = ["chat", "overview", "inbox", "conversations", "memories", "reflection", "cost", "routing", "models", "errors", "tools", "compare", "annotations", "settings"].map((key) => ({ key, label: t(PAGE_TITLES[key]!) }));
  const sources = { pages, models: ["commons-auto", "gpt-x"] };

  test("paletteItems: empty query lists New chat then the pages", () => {
    const items = paletteItems("", sources);
    expect(items[0]).toMatchObject({ label: "New chat", href: "#/chat?new=1" });
    expect(items.slice(1).map((i) => i.href)).toEqual(pages.map((p) => `#/${p.key}`));
  });

  test("paletteItems: prefix matches come before substring matches", () => {
    const labels = paletteItems("co", { pages, models: ["my-config"] }).map((i) => i.label);
    expect(labels.slice(0, 3)).toEqual(["Conversations", "Cost", "Compare"]);
    expect(labels).toContain("my-config");
    expect(labels.indexOf("my-config")).toBeGreaterThan(2);
    expect(paletteItems("set", sources)[0]!.label).toBe("Settings");
  });

  test("model items carry action model:<name>", () => {
    expect(paletteItems("gpt", sources)).toEqual([expect.objectContaining({ label: "gpt-x", action: "model:gpt-x" })]);
  });

  test("at most 20 items", () => {
    const models = Array.from({ length: 50 }, (_, i) => `m${i}`);
    expect(paletteItems("m", { pages, models }).length).toBe(20);
  });
});

import { parseBlock, renderMarkdown, SAFE_SCHEMES, splitBlocks } from "../ui/lib/chat/markdown.js";

describe("markdown", () => {
  const txt = (text: string) => ({ type: "text", text });
  const para = (text: string) => ({ type: "paragraph", inline: [txt(text)] });

  test("ATX headings 1–6", () => {
    for (let level = 1; level <= 6; level++) expect(parseBlock(`${"#".repeat(level)} Title`)).toEqual({ type: "heading", level, inline: [txt("Title")] });
  });

  test("paragraph with **b**, *i* and `c`", () => {
    expect(parseBlock("a **b** *i* `c`")).toEqual({ type: "paragraph", inline: [txt("a "), { type: "strong", children: [txt("b")] }, txt(" "), { type: "em", children: [txt("i")] }, txt(" "), { type: "code", text: "c" }] });
  });

  test("- [x] done → a checked task item", () => {
    expect(parseBlock("- [x] done")).toEqual({ type: "list", ordered: false, start: 1, items: [{ task: true, checked: true, blocks: [para("done")] }] });
  });

  test("1. a / 2. b → ordered list starting at 1", () => {
    expect(parseBlock("1. a\n2. b")).toEqual({ type: "list", ordered: true, start: 1, items: [{ task: null, checked: false, blocks: [para("a")] }, { task: null, checked: false, blocks: [para("b")] }] });
  });

  test("a list nested two levels by indentation", () => {
    expect(parseBlock("- a\n  - b\n    - c")).toEqual({ type: "list", ordered: false, start: 1, items: [{ task: null, checked: false, blocks: [para("a"),
      { type: "list", ordered: false, start: 1, items: [{ task: null, checked: false, blocks: [para("b"),
        { type: "list", ordered: false, start: 1, items: [{ task: null, checked: false, blocks: [para("c")] }] }] }] }] }] });
  });

  test("> q → quote", () => {
    expect(parseBlock("> q")).toEqual({ type: "quote", blocks: [para("q")] });
  });

  test("table with :---: → align center", () => {
    expect(parseBlock("| a |\n|:---:|\n| 1 |")).toEqual({ type: "table", align: ["center"], head: [[txt("a")]], rows: [[[txt("1")]]] });
  });

  test("--- → hr", () => {
    expect(parseBlock("---")).toEqual({ type: "hr" });
  });

  test("```ts fence → code with lang ts", () => {
    expect(parseBlock("```ts\nlet x = 1\n```")).toEqual({ type: "code", lang: "ts", text: "let x = 1", open: false });
  });

  test("streaming: an unclosed fence runs to the end, a closed one keeps its blank lines", () => {
    const blocks = splitBlocks("a\n\n```js\nx");
    expect(blocks).toEqual(["a", "```js\nx"]);
    expect(parseBlock(blocks[1]!)).toEqual({ type: "code", lang: "js", text: "x", open: true });
    expect(splitBlocks("```\na\n\nb\n```\n\nc")).toEqual(["```\na\n\nb\n```", "c"]);
  });

  test("streaming: a half link is text", () => {
    expect(parseBlock("[a](htt")).toEqual(para("[a](htt"));
  });

  test("streaming: **x is text", () => {
    expect(parseBlock("**x")).toEqual(para("**x"));
  });

  test("streaming: a half table (header only) is a paragraph", () => {
    expect(parseBlock("| a | b |").type).toBe("paragraph");
  });

  test("raw HTML and images stay text", () => {
    expect(parseBlock("<b>x</b>")).toEqual(para("<b>x</b>"));
    expect(parseBlock("![alt](https://x.test/a.png)")).toEqual(para("![alt](https://x.test/a.png)"));
  });

  test("SAFE_SCHEMES", () => {
    expect(SAFE_SCHEMES).toEqual(["http:", "https:", "mailto:"]);
  });

  test("crafted 20k-character lines parse in linear time (each under 200 ms)", () => {
    const sp = " ".repeat(20_000);
    const shapes = {
      heading: `# a${sp}x`,
      delim: `a|b\n${sp}x`,
      trailing: `a${sp}x\n`,
      codeSpan: `\` ${"a".repeat(20_000)}\``,
      fenceClose: `\`\`\`\n${"`".repeat(10_000)}${" ".repeat(10_000)}x`,
    };
    for (const [name, src] of Object.entries(shapes)) {
      const t0 = performance.now();
      splitBlocks(src);
      renderMarkdown(src);
      expect(performance.now() - t0, name).toBeLessThan(200);
    }
  });

  test("renderMarkdown with a shared cache parses the unchanged first block once", () => {
    let misses = 0;
    class Counting extends Map<string, any> {
      override get(k: string) {
        const v = super.get(k);
        if (v === undefined) misses++;
        return v;
      }
    }
    const cache = new Counting();
    const first = renderMarkdown("# a\n\nb", cache);
    expect(misses).toBe(2);
    const second = renderMarkdown("# a\n\nb c", cache);
    expect(misses).toBe(3);
    expect(second[0]).toBe(first[0]);
    expect([...cache.keys()]).toEqual(["# a", "b c"]);
  });
});

import { readEvents } from "../ui/lib/chat/sse.js";
import { emptyReply, failReply, reduceReply, stopReply } from "../ui/lib/chat/reducer.js";
import { postStream } from "../ui/lib/api.js";

const deepFreeze = (o: any): any => { if (o && typeof o === "object") { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
const enc = new TextEncoder();
const streamOf = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); } });
const collect = async (s: ReadableStream<Uint8Array>) => { const out = []; for await (const e of readEvents(s)) out.push(e); return out; };

describe("chat stream", () => {
  const frame = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const delta = (d: any) => ({ choices: [{ delta: d }] });
  const wire = (nl: string) =>
    [`: keep-alive\n\n`, `event: commons.route\ndata: {"model":"m"}\n\n`, frame(delta({ content: "שלום" })), `data: line1\ndata: line2\n\n`, `data: [DONE]\n\n`].join("").replace(/\n/g, nl);
  test.each(["\n", "\r\n"])("readEvents is the same at every split (%j)", async (nl) => {
    const bytes = enc.encode(wire(nl));
    const whole = await collect(streamOf([bytes]));
    expect(whole.map((e) => e.event)).toEqual(["commons.route", undefined, undefined, undefined]);
    expect(whole[1].data).toContain("שלום");
    expect(whole[2].data).toBe("line1\nline2");
    for (let i = 1; i < bytes.length; i++) expect(await collect(streamOf([bytes.slice(0, i), bytes.slice(i)]))).toEqual(whole);
  });

  test.each(["", "\n"])("a final event without its blank line is yielded at every split (tail %j)", async (tail) => {
    const bytes = enc.encode(`data: a\n\nevent: commons.done\ndata: {"x":1}${tail}`);
    const want = [{ event: undefined, data: "a" }, { event: "commons.done", data: '{"x":1}' }];
    expect(await collect(streamOf([bytes]))).toEqual(want);
    for (let i = 1; i < bytes.length; i++) expect(await collect(streamOf([bytes.slice(0, i), bytes.slice(i)]))).toEqual(want);
  });

  const seq = [
    { event: "commons.route", data: '{"model":"m"}' },
    { event: "commons.memory", data: '{"status":"ok","items":[]}' },
    ...["a", "b", "c"].map((t) => ({ data: JSON.stringify(delta({ content: t })) })),
    { data: JSON.stringify(delta({ reasoning: "think" })) },
    { data: JSON.stringify(delta({ content: "d" })) },
    { data: "[DONE]" },
    { event: "commons.done", data: '{"request_id":"r1","error":null}' },
  ];
  test("a full sequence", () => {
    const r = seq.reduce(reduceReply, emptyReply());
    expect(r.parts).toEqual([{ type: "text", text: "abc" }, { type: "reasoning", text: "think" }, { type: "text", text: "d" }]);
    expect(r.status).toBe("done");
    expect(r.done.request_id).toBe("r1");
    expect(r.route.model).toBe("m");
    expect(r.memory.status).toBe("ok");
  });
  test("done with error, garbage, stop, fail, frozen input", () => {
    const e = reduceReply(emptyReply(), { event: "commons.done", data: '{"error":{"code":"x","message":"boom"}}' });
    expect(e.status).toBe("error");
    expect(e.parts).toEqual([{ type: "error", code: "x", message: "boom" }]);
    expect(reduceReply(emptyReply(), { event: "commons.done", data: '{"error":{"code":"x"}}' }).parts[0]).toMatchObject({ message: "x" });
    expect(reduceReply(emptyReply(), { event: "commons.done", data: '{"error":"boom"}' }).parts).toEqual([{ type: "error", code: "error", message: "boom" }]);
    expect(reduceReply(emptyReply(), { event: "commons.done", data: '{"error":{"message":"m"}}' }).parts[0]).toEqual({ type: "error", code: "error", message: "m" });
    const g = reduceReply(emptyReply(), { data: "not json" });
    expect(g).toEqual(emptyReply());
    const s = seq.slice(0, 3).reduce(reduceReply, emptyReply());
    expect(stopReply(s)).toMatchObject({ status: "stopped", parts: s.parts });
    expect(stopReply(e)).toBe(e);
    expect(failReply(emptyReply(), "net")).toMatchObject({ status: "error", parts: [{ type: "error", code: "client", message: "net" }] });
    expect(failReply(emptyReply(), "cap", "403").parts.at(-1)).toMatchObject({ code: "403", message: "cap" });
    const good = { ...emptyReply(), status: "done" as const, parts: [{ type: "text" as const, text: "ok" }] };
    expect(failReply(good, "reset")).toBe(good); // a read that breaks after commons.done keeps the recorded reply
    expect(failReply(e, "again")).toBe(e);
    const frozen = deepFreeze(emptyReply());
    expect(() => reduceReply(frozen, { data: JSON.stringify(delta({ content: "x" })) })).not.toThrow();
    const f2 = deepFreeze(seq.slice(0, 3).reduce(reduceReply, emptyReply()));
    expect(() => reduceReply(f2, { data: JSON.stringify(delta({ content: "x" })) })).not.toThrow();
  });
  test("postStream returns the body for SSE and throws ApiError otherwise", async () => {
    const f = vi.stubGlobal;
    f("fetch", async () => new Response("data: x\n\n", { headers: { "content-type": "text/event-stream" } }));
    expect(await postStream("chat", {}, new AbortController().signal)).toBeInstanceOf(ReadableStream);
    f("fetch", async () => new Response('{"error":"nope"}', { status: 403, headers: { "content-type": "application/json" } }));
    await expect(postStream("chat", {}, new AbortController().signal)).rejects.toMatchObject({ status: 403, message: "nope" });
    f("fetch", async () => new Response("{}", { status: 401 }));
    await expect(postStream("chat", {}, new AbortController().signal)).rejects.toMatchObject({ status: 401, message: expect.stringContaining("commons dashboard") });
    vi.unstubAllGlobals();
  });
});

import { appWarning, citeNotes, displayPath, footerModel, httpHref, langOf, newChatId, runView, searchWarning, stopKey, stopKind, toolsFor, toolSummary } from "../ui/lib/chat/view.js";
import { leafFrom, pathTo, siblings } from "../ui/lib/chat/tree.js";
import { dayGroups } from "../ui/lib/chat/history.js";
import { IMAGE_MAX_BYTES, readImage, safeImage } from "../ui/lib/chat/image.js";
import { Chat, sideOpenAfter, threadView } from "../ui/pages/chat.js";
import { APP_SNIPPET, appProfileFacts } from "../ui/pages/settings.js";

describe("chat view", () => {
  const done = { request_id: "r1", conversation_id: "cv_1", served_model: "gpt-x", usage: {}, cost_usd: 0.003, duration_ms: 1800, fallback: null, error: null };
  const route = { model: "gpt-x", requested: "commons-auto", source: "router", tier: "cheap", family: "chat", rung: 1, decided_by: "model", reason: "short", decision_id: "d1", switched_from: null };
  const memory = { status: "ok", items: [{ id: "m1", title: "a" }, { id: "m2", title: "b" }] };
  const reply = (over: any) => ({ status: "done", parts: [], route: null, memory: null, done: null, ...over });

  test("tree: pathTo, siblings and leafFrom on a branched chat", () => {
    const m = (id: string, parent_id: string | null, role: "user" | "assistant") => ({ id, parent_id, role });
    // u1 → a1 → u2 → a2, a1 → u2b (an edit of u2), u1 → a1b (a regenerate of a1)
    const all = [m("u1", null, "user"), m("a1", "u1", "assistant"), m("u2", "a1", "user"), m("a2", "u2", "assistant"), m("u2b", "a1", "user"), m("a1b", "u1", "assistant")];
    expect(pathTo(all, "a2").map((x) => x.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(pathTo(all, "a1b").map((x) => x.id)).toEqual(["u1", "a1b"]);
    expect(pathTo(all, "nope")).toEqual([]);
    expect(pathTo(all, null)).toEqual([]);
    expect(siblings(all, all[2]!).map((x) => x.id)).toEqual(["u2", "u2b"]);
    expect(siblings(all, all[1]!).map((x) => x.id)).toEqual(["a1", "a1b"]);
    expect(siblings(all, all[0]!).map((x) => x.id)).toEqual(["u1"]);
    expect(leafFrom(all, "u1")).toBe("a1b"); // the newest child, down to its end
    expect(leafFrom(all, "a1")).toBe("u2b");
    expect(leafFrom(all, "u2")).toBe("a2");
    expect(leafFrom(all, null)).toBe("a1b");
    expect(leafFrom([], null)).toBeNull();
  });

  test("displayPath: versions, regenerate on the last reply, facts kept for a streamed reply, a stored error", () => {
    const text = (id: string, parent_id: string | null, role: "user" | "assistant", t: string, status = "done") => ({ id, parent_id, role, parts: t ? [{ type: "text", text: t }] : [], model: role === "assistant" ? "gpt-x" : null, status });
    const all: any[] = [text("u1", null, "user", "q"), text("a1", "u1", "assistant", "one"), text("a1b", "u1", "assistant", "two"), text("u2", "a1b", "user", "q2"), text("a2", "u2", "assistant", "", "error")];
    const facts = new Map([["a1b", reply({ parts: [{ type: "text", text: "two" }], done })]]);
    const msgs: any[] = displayPath(all, "a2", "cv_9", facts);
    expect(msgs.map((m) => m.id)).toEqual(["u1", "a1b", "u2", "a2"]);
    expect(msgs[1].nav).toEqual({ n: 2, m: 2, prev: "a1", next: null });
    expect(msgs[1].reply.done).toBe(done); // the streamed one keeps its footer facts
    expect(msgs[1].canRegen).toBeUndefined();
    expect(msgs[3].canRegen).toBe("u2");
    expect(msgs[3].reply.parts[0]).toMatchObject({ type: "error" });
    const cut: any[] = displayPath([text("u1", null, "user", "q"), text("a1", "u1", "assistant", "half", "error")] as any, "a1", "cv_9", new Map());
    expect(cut[1].reply.parts).toEqual([{ type: "text", text: "half" }, expect.objectContaining({ type: "error" })]); // a cut reply never reads as a whole one
    expect(msgs[2].canEdit).toBe(true);
    const old: any[] = displayPath(all, "a1", "cv_9", new Map());
    expect(old[1].reply.done).toEqual({ served_model: "gpt-x", conversation_id: "cv_9" });
    expect(footerModel(old[1].reply)).toEqual({ items: ["gpt-x"], recordHref: "#/conversations/cv_9" }); // no cost for a reply read back
  });

  test("readImage refuses a 6 MB file and a pdf, and reads a small png as a data url part", async () => {
    expect(await readImage(new File([new Uint8Array(6_000_000)], "big.png", { type: "image/png" }))).toMatch(/over 3\.7 MB/);
    expect(await readImage(new File(["%PDF"], "a.pdf", { type: "application/pdf" }))).toMatch(/only png, jpeg, gif and webp/);
    expect(await readImage(new File([new Uint8Array(IMAGE_MAX_BYTES + 1)], "x.png", { type: "image/png" }))).toEqual(expect.any(String));
    const ok = await readImage(new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }));
    expect(ok).toEqual({ type: "image", data_url: "data:image/png;base64,iVBORw==" });
    expect(safeImage((ok as any).data_url)).toBe(true);
    // the biggest file allowed still fits the engine's 5,000,000 characters of data URL
    const edge = await readImage(new File([new Uint8Array(IMAGE_MAX_BYTES)], "e.png", { type: "image/png" }));
    expect((edge as any).data_url.length).toBeLessThanOrEqual(5_000_000);
  });

  test("threadView shows the secret badge with its count, and a reply's Flag only with a request id", () => {
    const texts = (n: any): string[] => (n == null || typeof n === "boolean" ? [] : Array.isArray(n) ? n.flatMap(texts) : typeof n !== "object" ? [String(n)] : texts(n.props?.children));
    const flat = (nodes: any) => texts(nodes).join("|");
    expect(flat(threadView([{ id: "u", role: "user", text: "key", redact: 2 } as any]))).toContain("secret hidden (2)");
    expect(flat(threadView([{ id: "u", role: "user", text: "key" } as any]))).not.toContain("secret hidden");
    const withId = threadView([{ id: "a", role: "assistant", requestId: "req_1", reply: reply({ parts: [{ type: "text", text: "x" }] }) } as any]);
    const without = threadView([{ id: "a", role: "assistant", requestId: null, reply: reply({ parts: [{ type: "text", text: "x" }] }) } as any]);
    expect(flat(withId)).toContain("Flag");
    expect(flat(without)).not.toContain("Flag");
  });

  test("dayGroups splits at local midnight and 7 days", () => {
    const now = new Date(2026, 11, 14, 15, 0); // local Mon 14 Dec 15:00
    const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();
    const chats = [
      { id: "a", title: "now", updated_at: at(14, 14) },
      { id: "b", title: "midnight", updated_at: at(14, 0, 0) },
      { id: "c", title: "last minute of yesterday", updated_at: at(13, 23, 59) },
      { id: "d", title: "yesterday start", updated_at: at(13, 0, 0) },
      { id: "e", title: "7 days ago", updated_at: at(7, 0, 0) },
      { id: "f", title: "just over", updated_at: at(6, 23, 59) },
    ];
    expect(dayGroups(chats, now).map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([["today", ["a", "b"]], ["yesterday", ["c", "d"]], ["week", ["e"]], ["older", ["f"]]]);
    expect(dayGroups([], now)).toEqual([]);
    expect(dayGroups([chats[0]!], now).map((g) => g.label)).toEqual(["today"]); // empty groups are left out
  });

  test("footerModel: a cap that was hit, naming an unpriced model", () => {
    expect(footerModel(reply({ done: { budget: { reason: "steps" } } }) as any).items).toEqual(["budget reached"]);
    expect(footerModel(reply({ done: { budget: { reason: "cost" } } }) as any).items).toEqual(["budget reached"]);
    expect(footerModel(reply({ done: { budget: { reason: "unknown_cost", model: "m-x" } } }) as any).items).toEqual(["budget reached: cost of m-x unknown"]);
  });

  test("footerModel: a full reply, a reply with no done, tier and fallback", () => {
    expect(footerModel(reply({ route, memory, done }) as any)).toEqual({ items: ["gpt-x", "chat rung 1 · model", "short", "$0.003", "2 memories", "1.8 s"], recordHref: "#/conversations/cv_1" });
    const open = footerModel(reply({ status: "stopped", route, memory }) as any);
    expect(open).toEqual({ items: ["gpt-x", "chat rung 1 · model", "short", "2 memories"], recordHref: null });
    expect(open.items.some((x) => x.includes("$"))).toBe(false);
    const fb = footerModel(reply({ route: { model: "a", tier: "strong", family: null, rung: null, decided_by: "rule" }, memory: { status: "ok", items: [{ id: "m", title: "t" }] }, done: { ...done, served_model: "b", cost_usd: null, duration_ms: 250, fallback: { from: "a", to: "b", reason: "429" } } }) as any);
    expect(fb.items).toEqual(["b", "strong · rule", "cost unknown", "1 memory", "0.3 s", "fell back from a"]);
    expect(footerModel(reply({}) as any)).toEqual({ items: [], recordHref: null });
  });

  test("appWarning: missing, not shared, shared, no Open WebUI profile, not loaded", () => {
    expect(appWarning({ present: false, project: "personal", openwebui: { present: true, project: "personal" }, shared: true })).toBe(t("chat.app_missing"));
    expect(appWarning({ present: true, project: "work", openwebui: { present: true, project: "personal" }, shared: false })).toBe(t("chat.app_not_shared"));
    expect(appWarning({ present: true, project: "personal", openwebui: { present: true, project: "personal" }, shared: true })).toBeNull();
    expect(appWarning({ present: true, project: "personal", openwebui: { present: false, project: null }, shared: null })).toBeNull();
    expect(appWarning(null)).toBeNull();
    expect(EN["chat.app_missing"]).toBeDefined();
    expect(EN["chat.app_not_shared"]).toBeDefined();
  });

  test("langOf: Hebrew text gets lang=he, other text none", () => {
    expect(langOf("שלום world")).toBe("he");
    expect(langOf("hello")).toBeUndefined();
  });

  test("stopKind: which limit stopped a reply, by code or by the provider's words", () => {
    expect(stopKind("spend_cap", "")).toBe("daily");
    expect(stopKind("client_spend_cap", "")).toBe("client");
    for (const [code, message] of [["402", ""], ["upstream.http_402", ""], ["insufficient_quota", ""], ["upstream.http_400", "Your credit balance is too low"]]) expect(stopKind(code, message)).toBe("credit");
    expect(stopKind("client_rate_limit", "rpm reached")).toBeNull();
  });

  test("stopKey: Esc stops a reply, but not while an input method is composing", () => {
    expect(stopKey({ key: "Escape", isComposing: false, keyCode: 27 })).toBe(true);
    expect(stopKey({ key: "Escape", isComposing: true, keyCode: 27 })).toBe(false);
    expect(stopKey({ key: "Escape", isComposing: false, keyCode: 229 })).toBe(false);
    expect(stopKey({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
  });

  test("newChatId fits the engine's ChatBody chat_id", () => {
    const a = newChatId();
    expect(a).toMatch(/^tab_[A-Za-z0-9_-]{16}$/);
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newChatId()).not.toBe(a);
  });

  test("appProfileFacts: shared, missing and not shared, no Open WebUI profile", () => {
    const get = (f: [string, string][], k: string) => f.find(([key]) => key === k)?.[1];
    const shared = appProfileFacts({ present: true, project: "personal", openwebui: { present: true, project: "personal" }, shared: true });
    expect(shared.map(([k]) => k)).toEqual(["App profile", "Project", "Open WebUI project", "Memories shared with Open WebUI"]);
    expect(shared.map(([, v]) => v)).toEqual(["present", "personal", "personal", "yes"]);
    const missing = appProfileFacts({ present: false, project: "personal", openwebui: { present: true, project: "work" }, shared: false });
    expect(get(missing, "App profile")).toBe("missing");
    expect(get(missing, "Memories shared with Open WebUI")).toBe("no");
    const none = appProfileFacts({ present: true, project: "personal", openwebui: { present: false, project: null }, shared: null });
    expect(get(none, "Open WebUI project")).toBe("—");
    expect(get(none, "Memories shared with Open WebUI")).toBe("no Open WebUI profile");
  });

  test.skipIf(!existsSync(join(import.meta.dirname, "..", "docs", "modules", "ui.md")))("the App profile snippet in docs/modules/ui.md is the one Settings shows", () => {
    const doc = readFileSync(join(import.meta.dirname, "..", "docs", "modules", "ui.md"), "utf8");
    const at = doc.search(/^#+ App profile$/m);
    expect(at).toBeGreaterThan(0);
    expect(doc.slice(at)).toContain("```yaml\n" + APP_SNIPPET + "```");
    expect(APP_SNIPPET.startsWith("  app:")).toBe(true);
  });
});

import { html } from "../ui/lib/view.js";
import { Dialog } from "../ui/components/dialog.js";
import { Palette } from "../ui/components/palette.js";
import { fakeDocument, key, render } from "./helpers/dom.ts";

describe("focus and keys (test/helpers/dom.ts)", () => {
  test("palette: Esc closes it, and the opener gets focus back", () => {
    const d = fakeDocument();
    try {
      let closed = 0;
      const dialog = render(html`<${Palette} open=${true} onClose=${() => closed++} models=${[]} onModel=${() => {}} />`).find((n) => n.props.role === "dialog")!;
      const out = key(dialog, "Escape");
      expect(closed).toBe(1);
      expect(out.stopped).toBe(true); // the app's own Esc handler never sees it
      // focus returns to what opened it when the dialog closes
      const opener = d.el("opener");
      const dlg = new Dialog({ open: true, label: "x", onClose: () => {} });
      dlg.opener = opener as never;
      dlg.props = { ...dlg.props, open: false };
      dlg.componentDidUpdate({ open: true });
      expect(opener.focused).toBe(1);
      expect(d.doc.activeElement).toBe(opener);
    } finally {
      d.restore();
    }
  });

  test("Dialog traps Tab: from the last control to the first, Shift+Tab from the first (or the box) to the last, the middle is left alone", () => {
    const d = fakeDocument();
    try {
      const [a, b, c] = [d.el("a"), d.el("b"), d.el("c")];
      const box = d.el("box");
      const dlg = new Dialog({ open: true, label: "x", onClose: () => {} });
      dlg.box.current = Object.assign(box, { querySelectorAll: () => [a, b, c] }) as never;
      const node = render(dlg.render()).find((n) => n.props.role === "dialog")!;
      d.doc.activeElement = c;
      expect(key(node, "Tab").prevented).toBe(true);
      expect(d.doc.activeElement).toBe(a);
      expect(key(node, "Tab", { shiftKey: true }).prevented).toBe(true);
      expect(d.doc.activeElement).toBe(c);
      d.doc.activeElement = b;
      expect(key(node, "Tab").prevented).toBe(false);
      expect(key(node, "Tab", { shiftKey: true }).prevented).toBe(false);
      d.doc.activeElement = box; // a click on the box itself: Shift+Tab stays inside
      expect(key(node, "Tab", { shiftKey: true }).prevented).toBe(true);
      expect(d.doc.activeElement).toBe(c);
    } finally {
      d.restore();
    }
  });
});

describe("design tokens", () => {
  test("every font-size and line-height token is used somewhere", () => {
    const css = ["tokens.css", "components.css"].map((f) => readFileSync(join(import.meta.dirname, "..", "ui", "css", f), "utf8")).join("\n") + readFileSync(join(import.meta.dirname, "..", "ui", "style.css"), "utf8");
    const defined = [...css.matchAll(/(--(?:fs-\d|lh)):/g)].map((m) => m[1]!);
    expect(defined.length).toBeGreaterThan(3);
    for (const t of defined) expect(css, t).toContain(`var(${t})`);
  });

  // Signal Stage 1: the contrast rules of ui/AGENTS.md, read from tokens.css for both themes
  const tokensCss = readFileSync(join(import.meta.dirname, "..", "ui", "css", "tokens.css"), "utf8");
  const block = (re: RegExp) => Object.fromEntries([...tokensCss.match(re)![1]!.matchAll(/(--c-[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
  const THEMES_CSS = {
    daylight: block(/:root\s*\{([^}]*)\}/),
    dusk: block(/:root\[data-theme="dark"\]\s*\{([^}]*)\}/),
  };
  /** [r, g, b, a] from #rrggbb or rgb(r g b / a) */
  const rgba = (v: string): number[] => {
    const hex = v.match(/^#([0-9a-f]{6})$/i);
    if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(1);
    const fn = v.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([\d.]+))?\s*\)$/);
    if (!fn) throw new Error(`not a colour: ${v}`);
    return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])];
  };
  /** a colour composited over an opaque surface */
  const over = (c: number[], under: number[]) => c.slice(0, 3).map((x, i) => x * c[3]! + under[i]! * (1 - c[3]!));
  const lum = (c: number[]) => {
    const [r, g, b] = c.map((x) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const ratio = (a: number[], b: number[]) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x! + 0.05) / (y! + 0.05);
  };

  for (const [theme, tk] of Object.entries(THEMES_CSS)) {
    const c = (name: string) => rgba(tk[name] ?? (() => { throw new Error(`${theme} lacks ${name}`); })());
    const surfaces = { bg: c("--c-bg"), panel: c("--c-panel") };

    test(`${theme}: every text pair meets AA (4.5:1)`, () => {
      const fails: string[] = [];
      const check = (fg: number[], bg: number[], what: string) => { const r = ratio(fg, bg); if (r < 4.5) fails.push(`${what} ${r.toFixed(2)}`); };
      for (const [sn, s] of Object.entries(surfaces)) {
        for (const t of ["--c-fg", "--c-muted", "--c-accent-ink", "--c-good", "--c-warn", "--c-bad"]) check(c(t), s, `${t} on ${sn}`);
        for (const k of ["good", "warn", "bad"]) check(c(`--c-${k}`), over(c(`--c-${k}-soft`), s), `--c-${k} on its soft chip over ${sn}`);
        check(c("--c-accent-ink"), over(c("--c-accent-soft"), s), `--c-accent-ink on accent-soft over ${sn}`);
      }
      check(c("--c-on-accent"), c("--c-accent"), "on-accent on accent");
      check(c("--c-on-accent"), c("--c-accent-ink"), "on-accent on accent-ink (hover)");
      for (const k of ["good", "warn", "bad"]) check(c("--c-on-status"), c(`--c-${k}`), `on-status on ${k}`);
      expect(fails).toEqual([]);
    });

    test(`${theme}: controls and chart marks meet 3:1`, () => {
      const fails: string[] = [];
      const check = (fg: number[], bg: number[], what: string) => { const r = ratio(fg, bg); if (r < 3) fails.push(`${what} ${r.toFixed(2)}`); };
      for (const [sn, s] of Object.entries(surfaces)) check(c("--c-line-strong"), s, `line-strong on ${sn}`);
      for (let i = 0; i <= 5; i++) check(c(`--c-s${i}`), surfaces.panel, `--c-s${i} on panel`);
      expect(fails).toEqual([]);
    });
  }

  test("the OS-dark block equals the Dusk block", () => {
    const media = block(/prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}/);
    expect(media).toEqual(THEMES_CSS.dusk);
  });

  test("every --c-* a ui css file uses is defined in tokens.css", () => {
    const defined = new Set([...tokensCss.matchAll(/(--c-[\w-]+)\s*:/g)].map((m) => m[1]!));
    const uiDir = join(import.meta.dirname, "..", "ui");
    const css = [join(uiDir, "style.css"), ...readdirSync(join(uiDir, "css")).map((f) => join(uiDir, "css", f))].map((f) => readFileSync(f, "utf8")).join("\n");
    const used = new Set([...css.matchAll(/var\((--c-[\w-]+)/g)].map((m) => m[1]!));
    expect([...used].filter((n) => !defined.has(n))).toEqual([]);
  });
});

// --- Stage 3 Task 4: tool events and citations ---
const SRC = [{ n: 1, url: "https://a.example/x", title: "A" }, { n: 2, url: "javascript:alert(1)", title: "bad" }];
const chipsOf = (src: string, sources = SRC) => {
  const cites: string[] = [];
  const walk = (v: any): void => {
    if (v == null || typeof v === "string") return;
    if (Array.isArray(v)) return v.forEach(walk);
    if (v.props?.class === "cite") cites.push(`${v.props.children}→${v.props.href}`);
    walk(v.props?.children);
  };
  walk(renderMarkdown(src, undefined, sources));
  return cites;
};

test("reduceReply: commons.tool updates a call by id and collects sources by number", () => {
  let r = emptyReply();
  r = reduceReply(r, { event: "commons.tool", data: JSON.stringify({ id: "c1", name: "search_web", status: "running" }) });
  expect(r.tools).toEqual([{ id: "c1", name: "search_web", status: "running" }]);
  r = reduceReply(r, { event: "commons.tool", data: JSON.stringify({ id: "c1", name: "search_web", status: "ok", args: "{}", summary: "2 results", ms: 5, sources: [{ n: 2, url: "https://b.example/", title: "B" }, { n: 1, url: "https://a.example/", title: "A" }] }) });
  r = reduceReply(r, { event: "commons.tool", data: JSON.stringify({ id: "c2", name: "fetch_url", status: "ok", sources: [{ n: 2, url: "https://dup.example/", title: "dup" }, { n: 3, url: "https://c.example/" }] }) });
  expect(r.tools.map((x) => [x.id, x.status])).toEqual([["c1", "ok"], ["c2", "ok"]]);
  expect(r.sources.map((s) => [s.n, s.url])).toEqual([[1, "https://a.example/"], [2, "https://b.example/"], [3, "https://c.example/"]]); // the first source of a number stays
  expect(reduceReply(r, { event: "commons.tool", data: JSON.stringify({ id: 5 }) })).toBe(r); // not a tool frame
});

test("markdown: [n] with a source is a chip; [3] with none, arr[1], [1] in inline code, a code block or link text stay plain", () => {
  expect(chipsOf("Claim [1].")).toEqual(["1→https://a.example/x"]);
  expect(chipsOf("Claim [3].")).toEqual([]); // no source 3
  expect(chipsOf("see arr[1] and x]\\[1]")).toEqual([]);
  expect(chipsOf("code `a [1] b`")).toEqual([]);
  expect(chipsOf("```\nlet x = [1];\n```")).toEqual([]);
  expect(chipsOf("a [see [1]](https://z.example/) b")).toEqual([]); // inside link text
  expect(chipsOf("**bold [1]** and *em [1]*")).toEqual(["1→https://a.example/x", "1→https://a.example/x"]);
  expect(chipsOf("Two [1][1]")).toEqual(["1→https://a.example/x"]); // the second follows ]: plain
  expect(chipsOf("Claim [1].", [])).toEqual([]);
});

test("markdown: a source url of javascript: or data: is never a link", () => {
  expect(chipsOf("Claim [2].")).toEqual([]);
  expect(chipsOf("Claim [1].", [{ n: 1, url: "data:text/html,x", title: "t" }])).toEqual([]);
});

test("markdown: the cache keys on the sources, so a chip appears when its source arrives", () => {
  const cache = new Map();
  const first = renderMarkdown("Claim [1].", cache);
  const later = renderMarkdown("Claim [1].", cache, SRC);
  expect(JSON.stringify(first)).not.toContain("cite");
  expect(JSON.stringify(later)).toContain("cite");
});

test("displayPath: a stored reply's tool parts become its tools and sources", () => {
  const stored: any[] = [
    { id: "u", parent_id: null, role: "user", parts: [{ type: "text", text: "q" }], model: null, status: "done", redact_count: 0, request_id: null },
    { id: "a", parent_id: "u", role: "assistant", parts: [{ type: "tool", id: "c1", name: "search_web", args: "{}", ok: true, summary: "2 results", ms: 4, sources: [{ n: 1, url: "https://a.example/", title: "A" }] }, { type: "text", text: "yes [1]" }], model: "m", status: "done", redact_count: 0, request_id: "r" },
  ];
  const reply = (displayPath(stored, "a", "cv", new Map())[1] as any).reply;
  expect(reply.tools).toEqual([{ id: "c1", name: "search_web", status: "ok", args: "{}", summary: "2 results", ms: 4, sources: [{ n: 1, url: "https://a.example/", title: "A" }] }]);
  expect(reply.sources).toEqual([{ n: 1, url: "https://a.example/", title: "A" }]);
  expect(reply.parts).toEqual([{ type: "text", text: "yes [1]" }]);
});

test("commons.cites: an earlier page becomes a chip source, streamed and stored; the notes say what was not found", () => {
  const cites = { pages: 2, sites: 1, earlier: [{ n: 1, url: "https://old.example/", title: "Old" }], unknown: [9], missing: [{ n: [2], values: ["45%"] }, { n: [], values: ["499"] }] };
  const tool = { id: "c1", name: "fetch_url", args: "{}", summary: "s", ms: 1, sources: [{ n: 2, url: "https://b.example/", title: "B" }] };
  let r = reduceReply(emptyReply(), { event: "commons.tool", data: JSON.stringify({ ...tool, status: "ok" }) });
  r = reduceReply(r, { event: "commons.cites", data: JSON.stringify(cites) });
  expect(r.sources.map((s) => s.n)).toEqual([1, 2]);
  const stored: any[] = [{ id: "a", parent_id: null, role: "assistant", parts: [{ type: "tool", ok: true, ...tool }, { type: "cites", ...cites }, { type: "text", text: "x [1]" }], model: "m", status: "done", redact_count: 0, request_id: "r" }];
  const back = (displayPath(stored, "a", "cv", new Map())[0] as any).reply;
  expect(back.sources).toEqual(r.sources);
  expect(citeNotes(back.cites).map((x) => x.text)).toEqual(["Cited pages: 2, all from one site.", "Cites a source that does not exist: [9]", "Not found in [2]: 45% (may be rounded or computed)", "Seen only in search results, not on an opened page: 499"]);
  expect(citeNotes(undefined)).toEqual([]);
  expect(citeNotes({ pages: 3, sites: 2, earlier: [], unknown: [], missing: [] })).toEqual([{ text: "Cited pages: 3, from 2 sites.", warn: false }]);
});

test("a pressed .btn (the chat's Search, the Spaces tabs) looks pressed, also in high contrast", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "ui", "css", "components.css"), "utf8");
  expect(css).toMatch(/\.btn\[aria-pressed="true"\][^{]*\{[^}]*background: var\(--c-accent-soft\)[^}]*border-color: var\(--c-accent\)/);
  expect(css.slice(css.indexOf("forced-colors"))).toContain('.btn[aria-pressed="true"]');
});

test("toolSummary: search and fetch counts, other tools named, none empty", () => {
  const call = (name: string, status = "ok") => ({ id: name + status, name, status }) as any;
  expect(toolSummary([])).toBe("");
  expect(toolSummary([call("search_web"), call("fetch_url"), call("fetch_url"), call("fetch_url", "error")])).toBe("Searched the web · 2 pages read");
  expect(toolSummary([call("fetch_url")])).toBe("1 page read");
  expect(toolSummary([call("search_web", "error")])).toBe("Web search failed");
  expect(toolSummary([call("search_web", "error"), call("search_web")])).toBe("Searched the web");
  expect(toolSummary([call("search_web", "running")])).toBe(""); // its card says Running
  expect(toolSummary([call("search_web"), call("reach_read"), call("dish_lookup"), call("reach_read")])).toBe("Searched the web · Used reach_read, dish_lookup");
});

test("toolsFor and searchWarning: Search means the two web tools, picked ones are added once; the warning names what is down", () => {
  expect(toolsFor({ search: false, picked: new Set() })).toEqual([]);
  expect(toolsFor({ search: true, picked: new Set(["reach_read", "fetch_url"]) })).toEqual(["search_web", "fetch_url", "reach_read"]);
  expect(searchWarning(false, { searxng: false, extract: false })).toBeNull();
  expect(searchWarning(true, null)).toBeNull();
  expect(searchWarning(true, { searxng: true, extract: true })).toBeNull();
  expect(searchWarning(true, { searxng: false, extract: true })).toMatch(/SearXNG/);
  expect(searchWarning(true, { searxng: true, extract: false })).toMatch(/page reader/);
});

test("httpHref: only http and https", () => {
  expect(httpHref("https://a.example/x")).toBe("https://a.example/x");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "/relative", "ftp://a/", ""]) expect(httpHref(bad)).toBeNull();
});

test("runView: running says how long and polls; failed says why; done, none or another message's run show nothing", () => {
  const run = (status: string, over = {}) => ({ id: "r", parent_id: "u1", status, started_at: "2026-12-14T10:00:00.000Z", error: null, ...over }) as any;
  const at = (min: number) => Date.parse("2026-12-14T10:00:00.000Z") + min * 60_000 + 5000;
  expect(runView(run("running"), "u1", at(0))).toEqual({ text: "Agent working… (started just now)", poll: true, failed: false });
  expect(runView(run("running"), "u1", at(2))!.text).toBe("Agent working… (started 2 min ago)");
  expect(runView(run("running"), "u1", at(125))!.text).toBe("Agent working… (started 2 h ago)");
  expect(runView(run("failed", { error: "the agent did not finish in time" }), "u1", at(3))).toEqual({ text: "The agent did not answer: the agent did not finish in time", poll: false, failed: true });
  expect(runView(run("done"), "u1", at(3))).toBeNull();
  expect(runView(null, "u1", at(3))).toBeNull();
  expect(runView(run("running"), "u9", at(3))).toBeNull(); // the thread ends on another message
});

test("reduceReply: commons.ask sets the open question, a finished tool, done, stop and a read error clear it", () => {
  const ask = { event: "commons.ask", data: JSON.stringify({ id: "ask_1", question: "A או B?", options: ["A", "B", 7] }) };
  const r = reduceReply(emptyReply(), ask);
  expect(r.ask).toEqual({ id: "ask_1", question: "A או B?", options: ["A", "B"] });
  expect(reduceReply(r, { event: "commons.tool", data: '{"id":"c1","name":"ask_user","status":"running"}' }).ask).not.toBeNull();
  expect(reduceReply(r, { event: "commons.tool", data: '{"id":"c1","name":"ask_user","status":"ok"}' }).ask).toBeNull();
  expect(reduceReply(r, { event: "commons.done", data: "{}" }).ask).toBeNull();
  expect(stopReply(r).ask).toBeNull();
  expect(failReply(r, "net").ask).toBeNull();
  expect(reduceReply(emptyReply(), { event: "commons.ask", data: '{"id":1}' }).ask).toBeNull();
});

describe("spaces page (pure parts)", () => {
  test("slugOf: lowercase, runs of other characters become one dash, trimmed, at most 40; Hebrew-only gives empty", () => {
    expect(slugOf("My Cooking Space!")).toBe("my-cooking-space");
    expect(slugOf("בישול")).toBe("");
    expect(slugOf("a".repeat(60)).length).toBe(40);
    expect(slugOf(`${"a".repeat(39)} b`)).toBe("a".repeat(39)); // no trailing dash after the cut
  });
  test("spaceListModel marks a broken item with its reason", () => {
    const m = spaceListModel([
      { id: "cook", name: "Cooking", description: "d", broken: null },
      { id: "bad", name: "bad", description: "", broken: "space.yaml: not valid YAML" },
    ]);
    expect(m.rows).toEqual([
      { id: "cook", name: "Cooking", description: "d", status: "ok", reason: null },
      { id: "bad", name: "bad", description: "", status: "broken", reason: "space.yaml: not valid YAML" },
    ]);
  });
  test("grantRows: effective only when granted and the lead asks for it", () => {
    const space = { requested_tools: ["search_web", "fetch_url"], granted: ["search_web", "create_tasks"], effective: ["search_web"] };
    expect(grantRows(space)).toEqual([
      { tool: "search_web", requested: true, granted: true, effective: true },
      { tool: "fetch_url", requested: true, granted: false, effective: false },
    ]);
  });
  test("skillNameOf reads the frontmatter name, null without one", () => {
    expect(skillNameOf("---\nname: cook-pasta\ndescription: d\n---\nbody")).toBe("cook-pasta");
    expect(skillNameOf("---\r\nname: \"quoted\"\r\n---\r\n")).toBe("quoted");
    expect(skillNameOf("no frontmatter")).toBeNull();
    expect(skillNameOf("---\ndescription: d\n---\nx")).toBeNull();
  });
  test("skillTemplate parses as a skill of that name", () => {
    expect(parseSkillFile(skillTemplate("a"), "a")).toMatchObject({ name: "a" });
  });
  const PROPOSAL = (over = {}) => ({
    summary: "One lead.",
    assumptions: ["English answers"],
    files: { space_yaml: "id: mine\nname: Mine\n", agents: [{ name: "lead", content: "---\nname: lead\n---\nLead.\n" }, { name: "w1", content: "---\nname: w1\n---\nW.\n" }] },
    check: { ok: true, errors: [], warnings: ["a warning"], requestedTools: { space: ["search_web"], byAgent: { lead: ["search_web"], w1: [] } } },
    model: "m1",
    cost_usd: 0.00046647,
    calls: 1,
    ...over,
  });
  test("proposalModel orders the files, rows and flags", () => {
    const m = proposalModel(PROPOSAL());
    expect(m.files.map((f) => f.path)).toEqual(["space.yaml", "agents/lead.md", "agents/w1.md"]);
    expect(m.tools).toEqual([{ agent: "lead", tools: ["search_web"] }, { agent: "w1", tools: [] }]);
    expect(m).toMatchObject({ summary: "One lead.", assumptions: ["English answers"], spaceTools: ["search_web"], errors: [], warnings: ["a warning"], canCreate: true, cost: "$0.0005 · m1" });
    const bad = proposalModel(PROPOSAL({ check: { ok: false, errors: ["agents/x.md: orphan file"], warnings: [], requestedTools: { space: [], byAgent: {} } }, cost_usd: null }));
    expect(bad).toMatchObject({ canCreate: false, errors: ["agents/x.md: orphan file"], cost: null });
  });
  test("createBody round-trips proposalModel, carries an edit, and refuses an unknown path", () => {
    const p = PROPOSAL();
    expect(createBody("mine", proposalModel(p).files)).toEqual({ id: "mine", files: p.files });
    const edited = proposalModel(p).files.map((f) => (f.path === "agents/lead.md" ? { ...f, text: "changed" } : f));
    expect(createBody("mine", edited).files.agents[0]).toEqual({ name: "lead", content: "changed" });
    expect(() => createBody("x", [{ path: "notes.txt", text: "" }])).toThrow();
    expect(() => createBody("x", [{ path: "agents/../x.md", text: "" }])).toThrow();
  });
  test("defaultWizardModel: the measured cheap model when listed, else the first that is not an openclaw agent, else empty", () => {
    expect(defaultWizardModel(["openclaw/read", "x", "deepseek/deepseek-v4.1-flash"])).toBe("deepseek/deepseek-v4.1-flash");
    expect(defaultWizardModel(["openclaw/read", "x", "y"])).toBe("x");
    expect(defaultWizardModel(["openclaw/read"])).toBe("");
    expect(defaultWizardModel([])).toBe("");
  });
  test("modelChoices drops commons-auto and keeps the order", () => {
    expect(modelChoices([{ name: "commons-auto" }, { name: "b" }, { name: "a" }])).toEqual(["b", "a"]);
    expect(modelChoices([])).toEqual([]);
  });
  test("skillRows lists ok skills and marks broken ones with the reason", () => {
    expect(skillRows({ skills: [{ name: "a", description: "d", references: [] }], broken_skills: [{ name: "b", reason: "name: must match the folder" }] })).toEqual([
      { name: "a", description: "d", status: "ok", reason: null },
      { name: "b", description: "", status: "broken", reason: "name: must match the folder" },
    ]);
  });
  test("every Spaces string exists in the table", () => {
    for (const k of ["page.spaces", "group.spaces", "spaces.new", "spaces.changed", "spaces.save", "spaces.tab.skills", "spaces.skill.new", "spaces.skill.exists"]) expect(EN[k], k).toBeDefined();
  });
});

test("proposalIdOf reads the id from a propose_space_change summary and nothing else", () => {
  const id = "prop_123e4567-e89b-12d3-a456-426614174000";
  expect(proposalIdOf(`proposal ${id}: agents/lead.md`)).toBe(id);
  expect(proposalIdOf("skill cook")).toBeNull();
  expect(proposalIdOf(undefined)).toBeNull();
});

describe("proposal diff", () => {
  const signs = (a: string, b: string) => lineDiff(a, b)!.map((r) => r.op + r.line);
  const many = (p: string) => Array.from({ length: Math.ceil(Math.sqrt(DIFF_CELLS_MAX)) + 1 }, (_, i) => p + i).join("\n");

  test("lineDiff: added, removed and changed lines; the removed one comes first", () => {
    expect(signs("a\nb\nc", "a\nb\nx\nc")).toEqual([" a", " b", "+x", " c"]);
    expect(signs("a\nb\nc", "a\nc")).toEqual([" a", "-b", " c"]);
    expect(signs("a\nb\nc", "a\nB\nc")).toEqual([" a", "-b", "+B", " c"]);
    expect(signs("a\nb\na\nc", "b\na\nd\nc")).toEqual(["-a", " b", " a", "+d", " c"]);
  });

  test("lineDiff: an empty file, line endings alone, and a middle too large to compare", () => {
    expect(signs("", "a\nb")).toEqual(["+a", "+b"]);
    expect(signs("a\r\nb\r\n", "a\nb\n")).toEqual([" a", " b"]);
    expect(lineDiff(many("a"), many("b"))).toBeNull();
    expect(lineDiff(many("a"), many("a") + "\nend")!.at(-1)).toEqual({ op: "+", line: "end" }); // only the part that differs counts
  });

  test("diffHunks keeps three lines around a change and marks what it left out", () => {
    const old = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const now = old.map((l, i) => (i === 10 ? "new" : l));
    const rows = diffHunks(lineDiff(old.join("\n"), now.join("\n"))!).map((r) => r.op + r.line);
    expect(rows).toEqual(["…", " l7", " l8", " l9", "-l10", "+new", " l11", " l12", " l13", "…"]);
    expect(diffHunks(lineDiff("a\nb", "a\nb")!)).toEqual([]);
  });

  const card = (over: object) => {
    const c = new ProposalCard({ spaceId: "cook", pid: "p" });
    c.state = { ...c.state, p: { path: "agents/lead.md", text: "one\nTWO", current: "one\ntwo", expect: null, check: { warnings: [] }, ...over } } as any;
    return walk(c.render());
  };

  test("ProposalCard shows removed and added lines, with the full new text folded", () => {
    const nodes = card({});
    expect(nodes.filter((n) => n.type === "del").map(textOf)).toEqual(["- two\n"]);
    expect(nodes.filter((n) => n.type === "ins").map(textOf)).toEqual(["+ TWO\n"]);
    expect(textOf(nodes.find((n) => n.type === "details"))).toContain("one\nTWO");
  });

  test("ProposalCard: a new file and a diff too large show the text itself; no changed line is said", () => {
    const fresh = card({ current: null });
    expect(textOf(fresh[0])).toContain("New file");
    expect(textOf(fresh[0])).toContain("one\nTWO");
    expect(fresh.some((n) => n.type === "details" || n.type === "ins")).toBe(false);
    expect(textOf(card({ current: "one\r\nTWO" })[0])).toContain("No line differs");
    expect(textOf(card({ current: many("a"), text: many("b") })[0])).toContain("too large to compare");
  });
});

test("newSpaceIdOf reads the id from a propose_new_space summary and nothing else", () => {
  const id = "prop_123e4567-e89b-12d3-a456-426614174000";
  expect(newSpaceIdOf(`new-space ${id}: fresh`)).toBe(id);
  expect(newSpaceIdOf(`proposal ${id}: space.yaml`)).toBeNull();
  expect(newSpaceIdOf(undefined)).toBeNull();
});

test("a finished propose_new_space call shows NewSpaceCard outside the collapsed tool trace", () => {
  const call = { id: "c1", name: "propose_new_space", status: "ok" as const, summary: "new-space prop_d3afda38-ae14-4618-ac07-4b356c241aac: repo-security-audit" };
  const nodes = walk(toolCards([call]));
  const card = (n: { props: Record<string, any> }) => n.props.class === "proposal-card";
  expect(nodes.some(card)).toBe(true);
  const trace = nodes.find((n) => n.type === "details")!;
  expect(walk(trace).some(card)).toBe(false); // inside a closed <details> the button stays hidden
});

describe("documents in the composer (Stage 1, Task 4)", () => {
  test("isDocFile decides by extension; docAccept lists images and the extensions", () => {
    expect(isDocFile({ name: "A.PDF" } as File)).toBe(true);
    expect(isDocFile({ name: "notes.md" } as File)).toBe(true);
    expect(isDocFile({ name: "x.exe" } as File)).toBe(false);
    expect(isDocFile({ name: "pdf" } as File)).toBe(false);
    for (const e of DOC_EXTENSIONS) expect(docAccept).toContain(e);
    expect(docAccept).toContain("image/png");
  });

  test("docChip: uploading, ready and failed, with the meta line", () => {
    expect(docChip({ name: "a.docx", state: "uploading" })).toEqual({ label: "a.docx", meta: "", state: "uploading", reason: "" });
    expect(docChip({ name: "a.docx", kind: "docx", bytes: 41_000, tokens_est: 3200, state: "ready" })).toEqual({ label: "a.docx", meta: "docx · 41 KB · ~3.2k tokens", state: "ready", reason: "" });
    expect(docChip({ name: "b.txt", kind: "txt", bytes: 900, tokens_est: 250, state: "ready" }).meta).toBe("txt · 900 B · ~250 tokens");
    expect(docChip({ name: "c.pdf", kind: "pdf", bytes: 2_500_000, pages: 12, tokens_est: 52000, state: "ready" }).meta).toBe("pdf · 2.5 MB · 12 pages · ~52k tokens");
    expect(docChip({ name: "d.pdf", state: "failed", error: "scanned" })).toMatchObject({ state: "failed", reason: t("doc.refused.scanned") });
    expect(docChip({ name: "e", state: "failed", error: "weird" }).reason).toBe(t("doc.refused.failed"));
  });

  test("every refusal code has a text in both languages", () => {
    for (const code of ["too_big", "too_many", "too_long", "unsupported", "corrupt", "encrypted", "scanned", "pdf_unavailable", "empty"]) {
      const key = refusalText(code);
      expect(EN[key as keyof typeof EN], key).toBeTruthy();
      expect(HE[key as keyof typeof HE], key).toBeTruthy();
    }
    expect(refusalText("nope")).toBe("doc.refused.failed");
  });
});

describe("integrations page", () => {
  const agent = { name: "a1", last_at: null, requests: 0, errors: 0, cost_usd: 0, unknown_cost: 0, today_usd: 0, daily_usd: null, rpm: null, as_provider: null };
  const server = { name: "s1", host: "h:1", status: "down", error: "refused", tools: [], def_chars: 0, clients: [], calls: 0, errors: 0, last_error: null };
  const cells = (row: { cells: unknown[] }) => row.cells.map((c) => (c !== null && typeof c === "object" ? (c as { text: string }).text : c));

  test("an agent never seen says so, never 'connected'; spend shows against its cap; a same-named provider adds its counts", () => {
    expect(cells(agentsTable([agent], "UTC").rows[0]!)[1]).toBe("never seen");
    const seen = cells(agentsTable([{ ...agent, last_at: "2026-12-26T10:00:00.000Z", today_usd: 0.5, daily_usd: 1, rpm: 20, unknown_cost: 2, cost_usd: 1, as_provider: { requests: 3, errors: 1 } }], "UTC").rows[0]!);
    expect(seen.slice(1)).toEqual(["last seen 2026-12-26 10:00", "0", "0", "$1.00 + 2 unknown", "$0.50 / $1.00", "20", "3 requests, 1 errors"]);
  });

  test("empty and down states: MCP off, no server, a down server with its reason", () => {
    expect(serverStatus(server)).toBe("down: refused");
    expect(serverStatus({ status: "unprobed" })).toBe("not checked yet");
    const view = (d: object) => textOf(integrationsView(d, "UTC"));
    expect(view({ enabled: false, servers: [], agents: [] })).toContain("MCP upstream is off");
    expect(view({ enabled: false, servers: [], agents: [] })).toContain("No agent profile");
    expect(view({ enabled: true, servers: [], agents: [] })).toContain("No outside MCP server is configured");
    expect(view({ enabled: true, servers: [server], agents: [] })).toContain("down: refused");
  });
});

test("reduceReply: an address question keeps its kind", () => {
  const data = JSON.stringify({ id: "ask_1", question: "https://x.example/?d=1", options: ["allow", "deny"], kind: "url" });
  expect(reduceReply(emptyReply(), { event: "commons.ask", data }).ask).toMatchObject({ kind: "url" });
});
