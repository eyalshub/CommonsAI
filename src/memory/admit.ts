import { normalizeText, type RejectReason } from "./store.ts";

/** What the hard rules read of a reflected item (Stage 2 spec §6); `reflect.ts`'s ReflectedMemory has them all. */
export type AdmitItem = { about: "user" | "other_person" | "world" | "task"; content: string; once: boolean };

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&#39;": "'" };
/** The model reads the transcript XML-escaped (prompts.ts), so a copied quote may carry entities; one pass, so `&amp;lt;` is `&lt;`. */
export const decodeQuote = (text: string): string => text.replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (e) => ENTITIES[e]!);

/** Mask, NFKC, case-fold, collapse whitespace, strip edge punctuation and quote marks: the same for the quote and the user's text, never a translation. */
const fold = (text: string, mask: (t: string) => string): string =>
  mask(text).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");

/** The quote, as given or with its entities decoded, is a substring of the chunk's user text after `fold`, and at least two words. `userText` is `Transcript.userText`: never an assistant line. */
export function quoteFound(quote: string, userText: string, mask: (t: string) => string): boolean {
  const text = fold(userText, mask);
  return [quote, decodeQuote(quote)].some((t) => {
    const q = fold(t, mask);
    return q.split(" ").filter(Boolean).length >= 2 && text.includes(q);
  });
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

/** The deterministic answer for one reflected item against its chunk's user text: why it is refused, or null. Reflection and the dry run share it. */
export function admission(item: AdmitItem & { quote: string }, userText: string, mask: (t: string) => string): RejectReason | null {
  return hardRules(item, quoteFound(item.quote, userText, mask));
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
