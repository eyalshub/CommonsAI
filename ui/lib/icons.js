// @ts-check
// The rail's icons: inline stroke SVG built as vnodes (no markup strings, no style attribute: the CSP allows none). Stroke and size come from .icon in style.css.
import { html } from "./view.js";

/** Path data on a 24×24 grid, drawn as strokes in currentColor. */
const PATHS = {
  ask: "M4 5h16v11H10l-6 4z",
  spaces: "M3 6h7l2 2h9v11H3z",
  overview: "M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z",
  memory: "M4 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M15 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M9.5 6a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M10.8 8.2L7.7 15.8M13.2 8.2l3.1 7.6M9 18h6", // linked nodes
  traffic: "M4 8h14l-3-3M20 16H6l3 3",
  cost: "M12 3v18M16 7.5C16 6.1 14.2 5 12 5S8 6.1 8 7.5 9.8 10 12 10.5s4 1.6 4 3-1.8 3.5-4 3.5-4-1.1-4-2.5",
  quality: "M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4",
  settings: "M4 7h10M18 7h2M16 5v4M4 17h4M12 17h8M10 15v4",
  // one per page, so every entry of the contents is told apart by its shape
  inbox: "M3 13l3-8h12l3 8v6H3zM3 13h5l1 3h6l1-3h5",
  conversations: "M3 4h12v9H8l-4 3v-3H3zM17 8h4v9h-2v3l-3-3h-6v-2",
  memories: "M5 6a7 3 0 1 0 14 0a7 3 0 1 0-14 0M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6",
  reflection: "M20 12a8 8 0 1 1-2.5-5.8M20 4v4h-4M12 8v4l3 2",
  routing: "M4 12h6l4-6h6M10 12l4 6h6M17 3l3 3-3 3M17 15l3 3-3 3",
  models: "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  tools: "M15 4a5 5 0 0 0-4.6 7L4 17.4V20h2.6l6.4-6.4A5 5 0 0 0 20 9l-3 3-3-1-1-3z",
  integrations: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4", // a plug
  errors: "M12 4l9 16H3zM12 10v4M12 17h.01",
  annotations: "M5 21V4M5 4h12l-2 4 2 4H5",
  compare: "M8 4L3 9l5 5M3 9h13M16 20l5-5-5-5M21 15H8",
  search: "M5 11a6 6 0 1 0 12 0a6 6 0 1 0-12 0M20 20l-4.5-4.5",
  theme: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M12 3v18",
  language: "M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18",
  labels: "M4 5h16v14H4zM9 5v14",
};

/** An icon by name; decorative (the control carries the name). An unknown name draws nothing. @param {string} name */
export function icon(name) {
  const d = /** @type {Record<string, string>} */ (PATHS)[name];
  return d ? html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d=${d} /></svg>` : null;
}

export const ICON_NAMES = Object.keys(PATHS);
