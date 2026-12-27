import { inflateRawSync } from "node:zlib";
import { Refusal } from "./kind.ts";
import { decodeEntities } from "./text.ts";

// shortcut: nested tables are flattened into the outer cell; upgrade if a real docx needs them kept apart
const TOKEN = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>|<w:br\b[^>]*\/>|<\/w:p>|<w:tc[ >]|<\/w:tc>|<\/w:tr>/g;

/** Bytes of one zip entry, read from the central directory; a bad structure is Refusal("corrupt"). */
function entryBytes(b: Buffer, want: string, unpackedMax: number): Buffer {
  const bad = () => new Refusal("corrupt", "zip");
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad();
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) throw bad();
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), usize = b.readUInt32LE(p + 24);
    const nlen = b.readUInt16LE(p + 28), xlen = b.readUInt16LE(p + 30), clen = b.readUInt16LE(p + 32), lho = b.readUInt32LE(p + 42);
    if (p + 46 + nlen > b.length) throw bad();
    if (b.toString("utf8", p + 46, p + 46 + nlen) === want) {
      if (lho + 30 > b.length || b.readUInt32LE(lho) !== 0x04034b50) throw bad();
      const start = lho + 30 + b.readUInt16LE(lho + 26) + b.readUInt16LE(lho + 28);
      if (start + csize > b.length) throw bad();
      const data = b.subarray(start, start + csize);
      if (method === 0) {
        if (usize > unpackedMax) throw bad();
        return data;
      }
      if (method !== 8) throw bad();
      try {
        return inflateRawSync(data, { maxOutputLength: unpackedMax });
      } catch {
        throw bad(); // a bomb (over maxOutputLength) or damaged data
      }
    }
    p += 46 + nlen + xlen + clen;
  }
  throw bad();
}

export function docxText(bytes: Uint8Array, limits: { unpackedMax: number }): string {
  const xml = entryBytes(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length), "word/document.xml", limits.unpackedMax).toString("utf8");
  const lines: string[] = [];
  let line = "", cells: string[] = [], inCell = 0;
  for (const m of xml.matchAll(TOKEN)) {
    const t = m[0];
    if (m[1] !== undefined) line += decodeEntities(m[1]);
    else if (t.startsWith("<w:tab")) line += "\t";
    else if (t.startsWith("<w:br")) line += "\n";
    else if (t === "</w:p>") { if (inCell) line += " "; else { lines.push(line); line = ""; } }
    else if (t.startsWith("<w:tc")) inCell++;
    else if (t === "</w:tc>") { inCell = Math.max(0, inCell - 1); cells.push(line.trim()); line = ""; }
    else { lines.push(cells.join(" | ")); cells = []; } // </w:tr>
  }
  if (line) lines.push(line);
  return lines.join("\n").trimEnd();
}
