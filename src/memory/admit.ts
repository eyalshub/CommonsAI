import { normalizeText, type RejectReason } from "./store.ts";

/** What the hard rules read of a reflected item (Stage 2 spec §6); `reflect.ts`'s ReflectedMemory has them all. */
export type AdmitItem = { about: "user" | "other_person" | "world" | "task"; content: string; once: boolean };

/** Mask, NFKC, case-fold, collapse whitespace, strip edge punctuation and quote marks: the same for the quote and the user's text, never a translation. */
const fold = (text: string, mask: (t: string) => string): string =>
  mask(text).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");

/** The quote is a substring of the chunk's user text after `fold`, and at least two words. `userText` is `Transcript.userText`: never an assistant line. */
export function quoteFound(quote: string, userText: string, mask: (t: string) => string): boolean {
  const q = fold(quote, mask);
  if (q.split(" ").filter(Boolean).length < 2) return false;
  return fold(userText, mask).includes(q);
}

/**
 * The deterministic admission rules, before any judge call, in the spec's order. `quoteOk` is `quoteFound`'s answer (a missing or one-word quote is
 * not found). `about` world and task are their own reasons; other_person is `wrong_subject`; content under 3 words is `too_vague`; `once` is `one_off`.
 */
export function hardRules(item: AdmitItem, quoteOk: boolean): RejectReason | null {
  if (!quoteOk) return "ungrounded";
  if (item.about === "other_person") return "wrong_subject";
  if (item.about === "world") return "world_fact";
  if (item.about === "task") return "task_state";
  if (normalizeText(item.content).split(" ").filter(Boolean).length < 3) return "too_vague";
  if (item.once) return "one_off";
  return null;
}

/** Case-folded substrings of a quote that limit it to one time (spec §7). "from now on" is deliberately not one. */
export const ONE_OFF_MARKERS = [
  "only this time", "just this once", "this time", "for this answer", "for this one", "just now",
  "רק הפעם", "הפעם", "רק לתשובה הזאת", "בתשובה הזאת", "רק עכשיו", "חד פעמי",
];

export function oneOffQuote(quote: string): boolean {
  const q = quote.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  return ONE_OFF_MARKERS.some((m) => q.includes(m));
}
