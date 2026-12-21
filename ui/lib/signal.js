// @ts-check
// Signal view models: pure, tested in node (test/ui-lib.test.ts "signal header", "trend chip"). Later stages add KPI cards and Needs you here.
import { DIRECTION } from "./direction.js";
import { pct } from "./format.js";
import { getLang } from "./i18n.js";

/** The header's date line in the browser's time zone, the zone named after it: "Thursday 17 December 2026 · Asia/Jerusalem". @param {Date} now @param {string} tz */
export function dateLine(now, tz) {
  const day = new Intl.DateTimeFormat(getLang() === "he" ? "he-IL" : "en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: tz }).format(now);
  return `${day} · ${tz}`;
}

/** @typedef {{ arrow: "↑" | "↓", tone: "good" | "bad" | "neutral" }} Trend */

/**
 * Colour by meaning, not direction: the arrow is the move, the tone whether it helps, from DIRECTION (lower or higher is better).
 * A metric with no better direction (neutral, or not in DIRECTION) is neutral. A zero or unknown delta gives null: no chip, never a "0%".
 * @param {string} metric @param {number | null | undefined} delta after − before
 * @returns {Trend | null}
 */
export function trendTone(metric, delta) {
  if (typeof delta !== "number" || !Number.isFinite(delta) || delta === 0) return null;
  const dir = DIRECTION[metric];
  const arrow = delta > 0 ? "↑" : "↓";
  if (dir !== "lower" && dir !== "higher") return { arrow, tone: "neutral" };
  return { arrow, tone: (delta < 0) === (dir === "lower") ? "good" : "bad" };
}

/**
 * A trend chip from two values: the tone of trendTone and words a screen reader can say ("18.0% lower, better"); the arrow is decoration.
 * No percent when the base is 0. Null when either side is unknown or nothing moved.
 * @param {string} metric @param {number | null | undefined} before @param {number | null | undefined} after
 * @returns {(Trend & { text: string }) | null}
 */
export function trendChip(metric, before, after) {
  if (typeof before !== "number" || typeof after !== "number") return null;
  const tr = trendTone(metric, after - before);
  if (!tr) return null;
  const verdict = tr.tone === "good" ? "better" : tr.tone === "bad" ? "worse" : "changed";
  const move = tr.arrow === "↑" ? "higher" : "lower";
  const size = before === 0 ? "" : `${pct(Math.abs((after - before) / before))} `;
  return { ...tr, text: `${size}${move}, ${verdict}` };
}
