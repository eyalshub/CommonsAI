/** Words of a text for matching a question to a page, Hebrew and English. */
const STOP = new Set("a an and are as at be by for from has have in is it its of on or that the this to was were what when which who will with how של על את עם או גם כי לא זה זו הוא היא הם יש אין מה מי איך אם כל".split(" "));
const PREFIX = /^[והבלכמש]/;

/** Lower-case words without niqqud and gershayim. A Hebrew word also gives its forms without the prefix letters, while at least 3 letters remain. */
export function tokens(text: string): string[] {
  const clean = text.normalize("NFKC").toLowerCase().replace(/\u05be/g, " ").replace(/[\u0591-\u05c7]/g, "").replace(/(?<=[א-ת])["'׳״”’](?=[א-ת])/g, "");
  const out: string[] = [];
  for (const [w] of clean.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (STOP.has(w)) continue;
    out.push(w);
    if (/^[א-ת]+$/.test(w)) for (let s = w; s.length > 3 && PREFIX.test(s); ) out.push((s = s.slice(1)));
  }
  return out;
}
