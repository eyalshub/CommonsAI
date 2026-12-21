// @ts-check
// Files in a message (documents spec §4): the picked file is uploaded at once (`POST chat/files`), the chat keeps its text, and the message
// carries `{ type: "doc", file_id }`. The server decides the kind by the bytes; the extension here only chooses image or document.
import { t } from "../i18n.js";
import { html } from "../view.js";

export const DOC_MAX = 3;
export const DOC_EXTENSIONS = [".pdf", ".docx", ".txt", ".md", ".csv", ".json", ".html"];
/** The attach input's `accept`: the images and the document extensions. */
export const docAccept = ["image/png", "image/jpeg", "image/gif", "image/webp", ...DOC_EXTENSIONS].join(",");

/** @param {{ name: string }} file */
export const isDocFile = (file) => DOC_EXTENSIONS.some((e) => file.name.toLowerCase().endsWith(e) && file.name.length > e.length);

/** @typedef {{ name: string, file_id?: string, kind?: string, bytes?: number, chars?: number, pages?: number | null, tokens_est?: number, state: "uploading" | "ready" | "failed", error?: string }} DocEntry */

/** The i18n key of a refusal code from the server (an unknown code gets the general one). @param {string} code */
export const refusalText = (code) => (["too_big", "too_many", "too_long", "unsupported", "corrupt", "encrypted", "scanned", "pdf_unavailable", "empty"].includes(code) ? `doc.refused.${code}` : "doc.refused.failed");

/** @param {number} n */
const size = (n) => (n < 1000 ? `${n} B` : n < 1_000_000 ? `${Math.round(n / 1000)} KB` : `${(n / 1_000_000).toFixed(1)} MB`);
/** @param {number} n */
const tokens = (n) => (n < 1000 ? `~${n} tokens` : `~${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k tokens`);

/** What a chip shows. @param {DocEntry} e @returns {{ label: string, meta: string, state: DocEntry["state"], reason: string }} */
export function docChip(e) {
  const meta = [e.kind, e.bytes === undefined ? "" : size(e.bytes), e.pages ? `${e.pages} pages` : "", e.tokens_est === undefined ? "" : tokens(e.tokens_est)].filter(Boolean).join(" · ");
  return { label: e.name, meta, state: e.state, reason: e.state === "failed" ? t(refusalText(e.error ?? "")) : "" };
}

/** A chip in the composer: text children only (the name is the user's file's), a remove button, state in text for assistive tech. @param {DocEntry} e @param {() => void} onRemove */
export function docChipView(e, onRemove) {
  const c = docChip(e);
  return html`<span class="doc-chip" data-state=${c.state}>
    <span class="doc-name" dir="auto">${c.label}</span>
    ${c.state === "uploading" ? html`<span class="doc-meta">${t("chat.docUploading")}</span>` : c.meta ? html`<span class="doc-meta">${c.meta}</span>` : null}
    ${c.state === "failed" ? html`<span class="doc-reason">${t("chat.docFailed")}: ${c.reason}</span>` : null}
    <button type="button" class="btn btn-icon btn-ghost thumb-x" aria-label=${t("chat.docRemove", { name: c.label })} onClick=${onRemove}>×</button>
  </span>`;
}

/** The chips under a sent message (no remove). @param {{ name: string }[] | undefined} docs */
export const docChips = (docs) => (docs?.length ? html`<div class="msg-docs">${docs.map((d, i) => html`<span key=${i} class="doc-chip" data-state="ready"><span class="doc-name" dir="auto">${d.name}</span></span>`)}</div>` : null);
