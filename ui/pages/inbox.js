// @ts-check
// Inbox (§7.1, §13 step 2): what needs me? Every list from `GET inbox`, each with what fills it when empty, and the week's memory_baseline sample.
import { html, Load, table, whenCell } from "../lib/view.js";
import { get } from "../lib/api.js";
import { link } from "../lib/url.js";
import { metricText, num } from "../lib/format.js";
import { t } from "../lib/i18n.js";

/** A link to a conversation as a cell. @param {string | null | undefined} id */
const conv = (id) => (id ? { text: id, href: link("conversations", id) } : "—");

/**
 * The Inbox as titled table models, in §7.1 order, the baseline sample last.
 * @param {any} inbox @param {string} tz
 * @returns {{ key: string, title: string, table: import("../lib/view.js").TableModel & { empty: string } }[]}
 */
export function inboxSections(inbox, tz) {
  return [
    {
      key: "unassigned", title: t("title.memoriesWithNoProject"),
      table: {
        columns: [t("col.title"), t("col.kind"), t("col.content"), t("col.updated")],
        rows: inbox.unassigned.map((/** @type {any} */ m) => ({ key: m.id, href: link("memories", m.id), cells: [m.title, m.kind, m.content, whenCell(m.updated_at, tz)] })),
        empty: t("empty.noMemoryWaitsFor"),
      },
    },
    {
      key: "open_annotations", title: t("title.openFlags"),
      table: {
        columns: [t("col.label"), t("col.target"), t("col.id"), t("col.expected"), t("col.note"), t("col.flagged")],
        rows: inbox.open_annotations.map((/** @type {any} */ a) => ({
          key: a.id, cells: [a.label, a.target_kind, a.target_kind === "conversation" ? conv(a.target_id) : a.target_id, a.ref_id ?? "—", a.note ?? "—", whenCell(a.created_at, tz)],
        })),
        empty: t("empty.noOpenFlagA"),
      },
    },
    {
      key: "new_error_codes", title: t("title.errorCodesFirstSeen"),
      table: {
        columns: [t("col.code"), t("col.owner"), t("col.kind"), t("col.firstSeen"), t("col.lastSeen"), t("col.count")],
        rows: inbox.new_error_codes.map((/** @type {any} */ e) => ({ key: `${e.code}|${e.owner}|${e.kind}`, cells: [e.code, e.owner ?? "—", e.kind, whenCell(e.first_at, tz), whenCell(e.last_at, tz), { text: num(e.count), cls: "num" }] })),
        empty: `No error, refusal or auth code appeared for the first time in ${inbox.week}. A code never seen before this week lands here.`,
      },
    },
    {
      key: "threshold_breaches", title: t("title.warningsLast7Days"),
      table: {
        columns: [t("col.metric"), t("col.value")],
        rows: inbox.threshold_breaches.map((/** @type {any} */ b) => ({ key: b.name, cls: "warn", cells: [b.name.replaceAll("_", " "), metricText(b.name, b)] })),
        empty: t("empty.noMetricCrossedIts"),
      },
    },
    {
      key: "ui_memory", title: t("title.chatUisSendingTheir"),
      table: {
        columns: [t("col.conversation"), t("col.profile"), t("col.requests"), t("col.last")],
        rows: inbox.ui_memory.map((/** @type {any} */ u) => ({ key: u.conversation_id, href: link("conversations", u.conversation_id), cells: [u.conversation_id, u.profile ?? "agent", { text: num(u.requests), cls: "num" }, whenCell(u.last_at, tz)] })),
        empty: t("empty.noChatRequestThis"),
      },
    },
    {
      key: "parked", title: t("title.reflectionParked"),
      table: {
        columns: [t("col.conversation"), t("col.project"), t("col.reflectedThroughTurn"), t("col.last")],
        rows: inbox.parked.map((/** @type {any} */ c) => ({ key: c.id, href: link("conversations", c.id), cells: [c.id, c.project ?? "—", { text: num(c.reflected_through), cls: "num" }, whenCell(c.last_at, tz)] })),
        empty: t("empty.noConversationIsParked"),
      },
    },
    {
      key: "conversation_splits", title: t("title.conversationSplitsLast7"),
      table: {
        columns: [t("col.earlier"), t("col.later"), t("col.kind"), t("col.profile"), t("col.project")],
        rows: inbox.conversation_splits.map((/** @type {any} */ p) => ({ key: `${p.a}|${p.b}`, cells: [conv(p.a), conv(p.b), p.kind, p.profile ?? "agent", p.project ?? "—"] })),
        empty: t("empty.noConversationSplitIn"),
      },
    },
    {
      key: "baseline_sample", title: `memory_baseline sample for ${inbox.week}`,
      table: {
        columns: [t("col.request"), t("col.conversation"), t("col.at"), t("col.injectedMemories")],
        rows: inbox.baseline_sample.map((/** @type {any} */ r) => ({ key: r.request_id, href: link("conversations", r.conversation_id), cells: [r.request_id, conv(r.conversation_id), whenCell(r.at, tz), r.memory_ids.join(", ")] })),
        empty: t("empty.noSampleYetIt"),
      },
    },
  ];
}

/** @param {ReturnType<typeof inboxSections>[number]} s */
export const sectionView = (s) => html`<section class="inbox" aria-labelledby=${`s-${s.key}`}>
  <h2 id=${`s-${s.key}`}>${s.title} <span class="count">${`(${s.table.rows.length})`}</span></h2>
  ${table(s.table)}
</section>`;

/** @param {import("../app.js").PageProps} p */
export function Inbox({ tz }) {
  return html`<h1>${t("inbox.inbox")}</h1>
    <p class="muted">The weekly pass (§13): triage memories with no project, read the flags and the warnings, flag the memory_baseline sample. Flagging comes with the Annotations page (stage 6).</p>
    <${Load} load=${() => get("inbox")} poll view=${(/** @type {any} */ d) => inboxSections(d, tz).map(sectionView)} />`;
}
