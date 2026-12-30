import { tokens } from "./tokens.ts";

const CHUNK = 700;
const GAP = "\n\n[…]\n\n";

/** Paragraphs, a heading kept with what follows it; a paragraph over CHUNK is split at a line, a sentence or a space. */
export function chunksOf(text: string): string[] {
  const out: string[] = [];
  let heading = "";
  for (const raw of text.split(/\n\s*\n|\n(?=#{1,6} )/)) {
    let p = raw.trim();
    if (!p) continue;
    if (/^#{1,6} [^\n]*$/.test(p) && p.length < 200) {
      heading += `${p}\n`;
      continue;
    }
    p = heading + p;
    heading = "";
    while (p.length > CHUNK) {
      const head = p.slice(0, CHUNK);
      const at = [head.lastIndexOf("\n"), head.lastIndexOf(". ") + 1, head.lastIndexOf(" ")].find((i) => i > CHUNK / 2) ?? CHUNK;
      out.push(p.slice(0, at).trim());
      p = p.slice(at).trim();
    }
    if (p) out.push(p);
  }
  if (heading) out.push(heading.trim());
  return out;
}

/** The parts that share a word with `query`, by BM25, best first. */
function ranked(chunks: string[], query: string): number[] {
  const words = chunks.map(tokens);
  const avg = words.reduce((n, w) => n + w.length, 0) / words.length || 1;
  const score = new Array<number>(chunks.length).fill(0);
  for (const q of new Set(tokens(query))) {
    const tf = words.map((w) => w.reduce((n, x) => n + (x === q ? 1 : 0), 0));
    const df = tf.filter(Boolean).length;
    const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
    tf.forEach((f, i) => (score[i]! += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * words[i]!.length) / avg))));
  }
  return chunks.map((_, i) => i).filter((i) => score[i]! > 0).sort((a, b) => score[b]! - score[a]! || a - b);
}

/** Indexes into `chunksOf(text)` of the `limit` parts that answer `query` best. */
export function bestParts(text: string, query: string, limit: number): number[] {
  return ranked(chunksOf(text), query).slice(0, limit);
}

/** The parts of a page that answer `query`, in page order, at most `max` characters: the first part always, then by BM25, then the page from its start. */
export function packPassages(text: string, query: string | undefined, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const chunks = chunksOf(text);
  const byScore = ranked(chunks, query ?? "");
  const kept = new Set<number>();
  let left = max;
  for (const i of [0, ...byScore, ...chunks.keys()]) {
    const cost = chunks[i]!.length + GAP.length;
    if (kept.has(i) || cost > left) continue;
    kept.add(i);
    left -= cost;
  }
  if (!kept.size) return { text: text.slice(0, max), truncated: true }; // max is under one part
  const order = [...kept].sort((a, b) => a - b);
  return { text: order.map((i, k) => (k === 0 ? "" : i === order[k - 1]! + 1 ? "\n\n" : GAP) + chunks[i]).join(""), truncated: true };
}
