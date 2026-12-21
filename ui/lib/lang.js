// @ts-check
// The interface language: "en" or "he". Hebrew sets dir="rtl" and lang="he" on <html>; the CSS uses logical properties, and technical content (tables, code, JSON) stays ltr.
import { setLang } from "./i18n.js";

export const LANGS = ["en", "he"];
const KEY = "commons.lang";

/** @param {string} l */
export const nextLang = (l) => (l === "he" ? "en" : "he");

/** @param {string} l */
export function applyLang(l) {
  const lang = l === "he" ? "he" : "en";
  setLang(lang);
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "he" ? "rtl" : "ltr";
  try { localStorage.setItem(KEY, lang); } catch { /* storage blocked: the language lasts for this page */ }
}

/** The saved language; with none saved, Hebrew when the browser prefers it. */
export function savedLang() {
  try {
    const l = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    if (l === "en" || l === "he") return l;
    return typeof navigator !== "undefined" && navigator.language?.startsWith("he") ? "he" : "en";
  } catch { return "en"; }
}
