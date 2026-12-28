// @ts-check
// The line diff of the proposal card (pages/chat.js): the file as it is now against the text the lead proposed.

/** @typedef {{ op: " " | "-" | "+" | "…", line: string }} DiffRow */

/** shortcut: the most old × new differing lines compared (about 1,000 by 1,000); over it the card shows the whole text. Raise it only if real files get there. */
export const DIFF_CELLS_MAX = 1_000_000;
const CONTEXT = 3;

/** Line endings and one final newline do not count as a difference. @param {string} s */
const linesOf = (s) => (s === "" ? [] : s.replace(/\r?\n$/, "").split(/\r?\n/));

/** Every line of both texts in order, or null when the part that differs is too large to compare. @param {string} before @param {string} after @returns {DiffRow[] | null} */
export function lineDiff(before, after) {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  if (x.length * y.length > DIFF_CELLS_MAX) return null;

  // common[i * w + j]: the longest common subsequence of x from i and y from j
  const w = y.length + 1;
  const common = new Uint32Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--) common[i * w + j] = x[i] === y[j] ? /** @type {number} */ (common[(i + 1) * w + j + 1]) + 1 : Math.max(/** @type {number} */ (common[(i + 1) * w + j]), /** @type {number} */ (common[i * w + j + 1]));

  /** @param {DiffRow["op"]} op @returns {(line: string) => DiffRow} */
  const as = (op) => (line) => ({ op, line });
  const rows = a.slice(0, start).map(as(" "));
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) {
      rows.push(as(" ")(/** @type {string} */ (x[i++])));
      j++;
    } else if (/** @type {number} */ (common[(i + 1) * w + j]) >= /** @type {number} */ (common[i * w + j + 1])) rows.push(as("-")(/** @type {string} */ (x[i++])));
    else rows.push(as("+")(/** @type {string} */ (y[j++])));
  }
  return [...rows, ...x.slice(i).map(as("-")), ...y.slice(j).map(as("+")), ...a.slice(a.length - end).map(as(" "))];
}

/** The changed lines with three unchanged ones around them; "…" stands for the lines left out. Empty when nothing changed. @param {DiffRow[]} rows @returns {DiffRow[]} */
export function diffHunks(rows) {
  const keep = new Set(rows.flatMap((r, i) => (r.op === " " ? [] : Array.from({ length: 2 * CONTEXT + 1 }, (_, k) => i - CONTEXT + k))));
  if (!keep.size) return [];
  return rows.flatMap((r, i) => (keep.has(i) ? [r] : i === 0 || keep.has(i - 1) ? [/** @type {DiffRow} */ ({ op: "…", line: "" })] : []));
}
