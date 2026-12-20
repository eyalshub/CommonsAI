// @ts-check
// The rail's icons: inline stroke SVG built as vnodes (no markup strings, no style attribute: the CSP allows none). Stroke and size come from .icon in style.css.
import { html } from "./view.js";

/** Path data on a 24×24 grid, drawn as strokes in currentColor. */
const PATHS = {
  ask: "M4 5h16v11H10l-6 4z",
  spaces: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  overview: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  memory: "M4 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M15 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M9.5 6a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M10.8 8.2L7.7 15.8M13.2 8.2l3.1 7.6M9 18h6", // linked nodes
  traffic: "M4 8h14l-3-3M20 16H6l3 3",
  cost: "M12 3v18M16 7.5C16 6.1 14.2 5 12 5S8 6.1 8 7.5 9.8 10 12 10.5s4 1.6 4 3-1.8 3.5-4 3.5-4-1.1-4-2.5",
  quality: "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4",
  settings: "M4 7h10M18 7h2M16 5v4M4 17h4M12 17h8M10 15v4",
  search: "M5 11a6 6 0 1 0 12 0a6 6 0 1 0-12 0M20 20l-4.5-4.5",
  theme: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 3v18",
  labels: "M4 5h16v14H4zM9 5v14",
};

/** An icon by name; decorative (the control carries the name). An unknown name draws nothing. @param {string} name */
export function icon(name) {
  const d = /** @type {Record<string, string>} */ (PATHS)[name];
  return d ? html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d=${d} /></svg>` : null;
}

export const ICON_NAMES = Object.keys(PATHS);
