// @ts-check
// Inbox (§7.1, §13 step 2): what needs me? Every list from `GET inbox`, each with what fills it when empty, and the week's memory_baseline sample.
import { Component } from "../vendor/preact.module.js";
import { ErrorBox, html, Load, table, whenCell } from "../lib/view.js";
import { get, post } from "../lib/api.js";
import { link } from "../lib/url.js";
import { metricText, num } from "../lib/format.js";
import { t } from "../lib/i18n.js";
import { actionRequest, projectText } from "./memory.js";

/** A link to a conversation as a cell. @param {string | null | undefined} id */
const conv = (id) => (id ? { text: id, href: link("conversations", id) } : "—");

/** A person's verdict on a saved memory: an annotation, the latest counts. @type {[string, string][]} */
const VERDICTS = [["good_example", "review.correct"], ["memory_wrong", "review.wrong"], ["memory_should_not_exist", "review.shouldNotExist"]];

/** Files the verdict. A Correct one is closed at once: an open flag is something to act on. @param {string} id @param {string} label */
async function verdict(id, label) {
  const { path, body } = actionRequest("flag", id, { label });
  const flag = await post(path, body);
  if (label === "good_example") await post(`annotations/${encodeURIComponent(flag.id)}/resolve`, { status: "resolved" });
}
/** @param {string} id @param {string} project empty unless the row needs one @param {boolean} [global] the user level, for a row under a profile default */
const admit = (id, project, global = false) => {
  const { path, body } = actionRequest("admit", id, { project, global });
  return post(path, body);
};

/**
 * One automatic save or refusal: what was stored, the person's own words behind it, where it came from, and the buttons.
 * @typedef {{ m: any, tz: string, reload: () => void }} ReviewProps
 * @extends {Component<ReviewProps, { busy: boolean, error: Error | null, project: string, global: boolean, stranded: boolean }>}
 */
export class ReviewItem extends Component {
  /** @param {ReviewProps} props */
  constructor(props) {
    super(props);
    /** @type {ReviewProps} */
    this.props = props;
    this.state = { busy: false, error: null, project: "", global: false, stranded: false };
  }
  /** @param {() => Promise<any>} work */
  async run(work) {
    this.setState({ busy: true, error: null });
    try {
      await work();
      this.setState({ busy: false });
      this.props.reload();
    } catch (err) {
      // a row under a profile default: the server asks for a project or the user level, so the field stays open from here on
      this.setState({ busy: false, error: /** @type {Error} */ (err), ...(/profile default: name a project/.test(/** @type {Error} */ (err).message) ? { stranded: true } : {}) });
    }
  }
  render() {
    const { m, tz } = this.props;
    const { busy, error, project, global, stranded } = this.state;
    const rejected = m.state === "rejected";
    const facts = [m.kind, projectText(m.project), rejected ? m.reject_reason : m.outcome, ...(m.judge ? [t("review.judge", { judge: m.judge })] : []), whenCell(m.at, tz).text];
    return html`<li class="review">
      <p dir="auto"><a href=${link("memories", m.id)}>${m.title}</a>: ${m.content}</p>
      ${m.quote ? html`<blockquote dir="auto">${m.quote}</blockquote>` : null}
      <p class="muted">${facts.join(" · ")}${m.source_conversation_id ? html` · <a href=${link("conversations", m.source_conversation_id)}>${t("col.conversation")}</a>` : null}</p>
      <div class="actions row">${rejected
        ? html`${m.reject_reason === "needs_project" || stranded
            ? html`<input list="known-projects" aria-label=${t("col.project")} placeholder=${t("col.project")} maxLength="200" value=${project} onInput=${(/** @type {any} */ e) => this.setState({ project: e.target.value })} />`
            : null}${stranded
            ? html`<label><input type="checkbox" checked=${global} onChange=${(/** @type {any} */ e) => this.setState({ global: e.target.checked })} /> global (every project)</label>`
            : null}<button type="button" disabled=${busy} onClick=${() => this.run(() => admit(m.id, project, stranded && global))}>${t("review.admit")}</button>`
        : VERDICTS.map(([label, key]) => html`<button type="button" disabled=${busy} aria-pressed=${String(m.label === label)} onClick=${() => this.run(() => verdict(m.id, label))}>${t(key)}</button>`)}</div>
      <${ErrorBox} error=${error} />
    </li>`;
  }
}

/** @param {number} n @param {number} of */
const share = (n, of) => (of ? `${Math.round((100 * n) / of)}%` : "—");

/** The two review lists above the other sections (Stage 2 §11). @param {any} inbox @param {string} tz @param {() => void} reload */
export function reviewView(inbox, tz, reload) {
  const { saves_correct: ok, saves_wrong: wrong, rejections_admitted: admitted, rejections_total: total } = inbox.review;
  const list = (/** @type {string} */ key, /** @type {string} */ title, /** @type {any[]} */ items, /** @type {string} */ score, /** @type {string} */ none) => html`<section class="inbox" aria-labelledby=${`s-${key}`}>
    <h2 id=${`s-${key}`}>${title} <span class="count">${`(${items.length})`}</span></h2>
    <p class="muted">${score}</p>
    ${items.length ? html`<ul class="reviews">${items.map((m) => html`<${ReviewItem} key=${m.id} m=${m} tz=${tz} reload=${reload} />`)}</ul>` : html`<p class="empty">${none}</p>`}
  </section>`;
  return [
    html`<datalist id="known-projects">${(inbox.projects ?? []).map((/** @type {string} */ p) => html`<option value=${p} />`)}</datalist>`,
    list("saved", t("review.saved"), inbox.saved, t("review.savedScore", { ok, reviewed: ok + wrong, share: share(ok, ok + wrong) }), t("review.noSaved")),
    list("rejected", t("review.rejected"), inbox.rejected, t("review.rejectedScore", { admitted, total, share: share(admitted, total) }), t("review.noRejected")),
  ];
}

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
        empty: t("inbox.noNewCodes", { week: inbox.week }),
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
      key: "baseline_sample", title: t("inbox.baselineSample", { week: inbox.week }),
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
    <${Load} load=${() => get("inbox")} poll view=${(/** @type {any} */ d, /** @type {() => void} */ reload) => [...reviewView(d, tz, reload), ...inboxSections(d, tz).map(sectionView)]} />`;
}
