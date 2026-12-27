export const DOC_KINDS = ["pdf", "docx", "txt", "md", "csv", "json", "html"] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export type RefusalCode = "too_big" | "too_many" | "too_long" | "unsupported" | "corrupt" | "encrypted" | "scanned" | "pdf_unavailable" | "empty";

/** A file we will not read, with a code the chat shows (never a bare Error). */
export class Refusal extends Error {
  readonly code: RefusalCode; // no parameter property: node's type stripping refuses it
  constructor(code: RefusalCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}

const TEXT_EXT: Record<string, DocKind> = { txt: "txt", md: "md", csv: "csv", json: "json", html: "html", htm: "html" };
const startsWith = (b: Uint8Array, s: string) => b.length >= s.length && [...s].every((c, i) => b[i] === c.charCodeAt(0));

/** The kind is decided by the bytes; the name only picks among the text kinds. */
export function sniffKind(bytes: Uint8Array, name: string): DocKind | "unsupported" {
  if (startsWith(bytes, "%PDF-")) return "pdf";
  if (startsWith(bytes, "PK\x03\x04")) {
    // shortcut: a name scan, not a zip parse; docxText validates the real structure and refuses a fake as corrupt
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes("word/document.xml") ? "docx" : "unsupported";
  }
  const kind = TEXT_EXT[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
  if (!kind || bytes.includes(0)) return "unsupported";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "unsupported";
  }
  return kind;
}
