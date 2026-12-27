import { createHash } from "node:crypto";
import { z } from "zod";
import { ChatStore, type Part } from "./chats.ts";
import type { Config } from "../core/config.ts";
import { docxText } from "./documents/docx.ts";
import { Refusal, sniffKind } from "./documents/kind.ts";
import { pdfText } from "./documents/pdf.ts";
import { decodeText, htmlToText } from "./documents/text.ts";
import { ApiError, parse } from "../core/http.ts";
import type { DashboardDeps } from "../dashboard/http.ts";
import { tokens } from "../models/spend.ts";

/** What the upload and the send checks need from the dashboard's deps. */
export type FilesDeps = Pick<DashboardDeps, "db" | "store" | "config" | "event">;

const docsOf = (config: Config) => (config.tools.documents?.enabled ? config.tools.documents : null);

/** The upload route's JSON body limit: base64 of the biggest file plus its envelope; every other route keeps its 1 MB. */
export const filesBodyLimit = (config: Config): number => Math.ceil(((config.tools.documents?.file_max_bytes ?? 10_000_000) * 4) / 3) + 4096;

const UploadBody = z
  .object({
    chat_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    name: z.string().min(1).max(200),
    mime: z.string().max(100), // not trusted: the bytes decide the kind
    data_base64: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, "data_base64 is not base64"),
  })
  .strict();

/**
 * POST /_commons/api/v1/chat/files: extract the file's text once, mask and store it, answer with its id (spec 2026-12-21 §4).
 * A file we will not read is `422 { error: { code, message } }` with a Refusal code; the chat keeps working.
 */
export async function uploadFile(deps: FilesDeps, body: unknown): Promise<{ status: 201 | 422; body: unknown }> {
  const cfg = docsOf(deps.config);
  if (!cfg) throw new ApiError(404, "documents are off");
  const b = parse(UploadBody, body);
  const chats = new ChatStore(deps.db, (t) => deps.store.maskCount(t));
  if (chats.state(b.chat_id) === "deleted") throw new ApiError(404, `chat ${b.chat_id} not found`);
  const name = b.name.replace(/\p{Cc}/gu, "").trim() || "file";
  const bytes = Buffer.from(b.data_base64, "base64");
  const refuse = (code: string, message: string, kind?: string) => {
    deps.event({ kind: "document", code: "document.refused", json: { code, ...(kind ? { kind } : {}), bytes: bytes.length } }); // never the name or text
    return { status: 422 as const, body: { error: { code, message } } };
  };
  try {
    if (bytes.length > cfg.file_max_bytes) throw new Refusal("too_big", `a file is at most ${cfg.file_max_bytes} bytes`);
    const kind = sniffKind(bytes, name);
    if (kind === "unsupported") throw new Refusal("unsupported", "this file type is not supported");
    let text: string;
    let pages: number | null = null;
    if (kind === "pdf") ({ text, pages } = await pdfText(bytes, cfg));
    else if (kind === "docx") text = docxText(bytes, { unpackedMax: cfg.unpacked_max_bytes });
    else if (kind === "html") text = htmlToText(decodeText(bytes));
    else text = decodeText(bytes);
    if (text.trim() === "") throw new Refusal("empty", "the file has no text");
    if (text.length > cfg.full_text_chars) throw new Refusal("too_long", `over the ${cfg.full_text_chars} character limit`);
    const row = chats.addFile({ chat_id: b.chat_id, name, kind, bytes: bytes.length, chars: text.length, pages, sha256: createHash("sha256").update(bytes).digest("hex"), text });
    deps.event({ kind: "document", code: "document.extracted", json: { kind, bytes: row.bytes, chars: row.chars, ...(pages !== null ? { pages } : {}) } });
    return { status: 201, body: { id: row.id, name: row.name, kind: row.kind, bytes: row.bytes, chars: row.chars, pages: row.pages, tokens_est: tokens(row.chars) } };
  } catch (e) {
    if (e instanceof Refusal) return refuse(e.code, e.message);
    deps.event({ kind: "document", code: "document.failed", json: { bytes: bytes.length }, message: e instanceof Error ? e.message.slice(0, 200) : "failed" });
    throw new ApiError(500, "the file could not be read");
  }
}

/**
 * Before the paid call: the doc parts of a send must be files of this chat (an unknown or other-chat id is 400 as if it did not exist),
 * at most `files_max` of them, and together at most `full_text_chars`.
 */
export function checkDocs(deps: FilesDeps, chats: ChatStore, chatId: string, parts: Part[] | undefined): void {
  const ids = (parts ?? []).flatMap((p) => (p.type === "doc" ? [p.file_id] : []));
  if (!ids.length) return;
  const cfg = docsOf(deps.config);
  if (!cfg) throw new ApiError(400, "parts: documents are off");
  if (ids.length > cfg.files_max) throw new ApiError(400, `parts: at most ${cfg.files_max} files per message (too_many)`);
  const files = chats.filesOf(chatId, ids);
  const unknown = ids.find((id) => !files.has(id));
  if (unknown !== undefined) throw new ApiError(400, `parts: file ${unknown} not found in this chat`);
  const chars = ids.reduce((n, id) => n + files.get(id)!.text.length, 0);
  if (chars > cfg.full_text_chars) throw new ApiError(400, `parts: the files hold ${chars} characters, over the ${cfg.full_text_chars} limit (too_long)`);
}
