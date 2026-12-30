import { expect, test } from "vitest";
import { admission, decodeQuote, hardRules, levelOf, ONE_OFF_MARKERS, oneOffQuote, quoteFound } from "../src/memory/admit.ts";
import { redactSecrets } from "../src/safety/redact.ts";

const mask = (t: string) => redactSecrets(t);
const KEY = "TOKEN=abcdefghijklmnopqrstuvwxyz0123456789";

test("quoteFound: a Hebrew quote is found with different whitespace, quote marks, case and a masked key inside", () => {
  const userText = `אני תמיד  משתמש\nב-pnpm\nהמפתח שלי ${KEY} ואני לא שוכח אותו\nthanks`;
  expect(quoteFound("אני תמיד משתמש ב-pnpm", userText, mask)).toBe(true);
  expect(quoteFound("“אני תמיד משתמש ב-pnpm.”", userText, mask)).toBe(true); // edge quote marks and punctuation are stripped
  expect(quoteFound(`המפתח שלי ${KEY} ואני לא`, userText, mask)).toBe(true); // both sides are masked before the comparison
  expect(quoteFound("אני תמיד משתמש ב-pnpm", userText.replace("pnpm", "PNPM"), mask)).toBe(true); // case-folded
});

test("quoteFound: an English quote is found; a paraphrase, a translation and a one-word quote are not", () => {
  const userText = "I always use pnpm for installs.\nFrom now on, answer in English.";
  expect(quoteFound("I always   USE pnpm", userText, mask)).toBe(true);
  expect(quoteFound("From now on, answer in English", userText, mask)).toBe(true);
  expect(quoteFound("I prefer pnpm", userText, mask)).toBe(false); // a paraphrase
  expect(quoteFound("I always use pnpm for installs", "אני תמיד משתמש ב-pnpm להתקנות", mask)).toBe(false); // never compared with a translation
  expect(quoteFound("אני תמיד משתמש ב-pnpm להתקנות", userText, mask)).toBe(false);
  expect(quoteFound("pnpm", userText, mask)).toBe(false); // one word
  expect(quoteFound("  “ ” ", userText, mask)).toBe(false);
});

test("quoteFound: a quote that appears only in the assistant context line is not found (userText lacks it)", () => {
  const transcript = ["ASSISTANT (context, not evidence): you should always deploy on Fridays", "USER: ok"].join("\n");
  const userText = "ok"; // what buildTranscript puts in Transcript.userText
  expect(transcript).toContain("deploy on Fridays");
  expect(quoteFound("always deploy on Fridays", userText, mask)).toBe(false);
});

const base = { kind: "fact" as const, about: "user" as const, content: "Uses pnpm for every install", once: false };

test("hardRules: null when everything passes; ungrounded first; then wrong_subject, world_fact, task_state, too_vague, one_off", () => {
  expect(hardRules(base, true)).toBeNull();
  expect(hardRules(base, false)).toBe("ungrounded");
  expect(hardRules({ ...base, about: "task", once: true, content: "x" }, false)).toBe("ungrounded"); // an ungrounded quote outranks the rest
  expect(hardRules({ ...base, about: "other_person", once: true }, true)).toBe("wrong_subject");
  expect(hardRules({ ...base, about: "world", content: "x" }, true)).toBe("world_fact");
  expect(hardRules({ ...base, about: "task", once: true }, true)).toBe("task_state");
  expect(hardRules({ ...base, content: "Uses pnpm" }, true)).toBe("too_vague"); // two words
  expect(hardRules({ ...base, content: "  ?! … " }, true)).toBe("too_vague");
  expect(hardRules({ ...base, content: "משתמש ב-pnpm תמיד" }, true)).toBeNull(); // three Hebrew/English words pass
  expect(hardRules({ ...base, once: true, content: "x" }, true)).toBe("too_vague"); // too_vague is checked before one_off
  expect(hardRules({ ...base, once: true }, true)).toBe("one_off");
});

test("ONE_OFF_MARKERS: every marker makes oneOffQuote true on a sentence containing it; 'from now on' does not", () => {
  expect(ONE_OFF_MARKERS).toEqual(expect.arrayContaining(["only this time", "just this once", "this time", "for this answer", "for this one", "just now", "רק הפעם", "הפעם", "רק לתשובה הזאת", "בתשובה הזאת", "רק עכשיו", "חד פעמי"]));
  for (const m of ONE_OFF_MARKERS) {
    expect(oneOffQuote(`Please answer in English, ${m.toUpperCase()}, thanks`)).toBe(true);
    expect(oneOffQuote(`תענה באנגלית   ${m}  בבקשה`)).toBe(true);
  }
  expect(oneOffQuote("רק לתשובה הזאת, ענה באנגלית")).toBe(true);
  expect(oneOffQuote("From now on, answer in English")).toBe(false);
  expect(oneOffQuote("מעכשיו תענה באנגלית")).toBe(false);
});

test("5a: a quote with XML entities is found, as one the model decoded itself; decodeQuote gives the text to store", () => {
  const userText = `I don't use "npm" & never <b> tags; I type &lt; in HTML`;
  for (const quote of ["I don&apos;t use", "I don&#39;t use", "use &quot;npm&quot; &amp; never", "never &lt;b&gt; tags", "never <b> tags", "I type &amp;lt; in", "I type &lt; in"]) expect(quoteFound(quote, userText, mask), quote).toBe(true);
  expect(quoteFound("הוא אמר &quot;צה&quot;ל&quot;", 'הוא אמר "צה"ל" אתמול', mask)).toBe(true);
  expect(quoteFound("I don&apos;t use yarn", userText, mask)).toBe(false);
  expect(decodeQuote("don&apos;t &amp;lt; x")).toBe("don't &lt; x");
});

test("5a: admission checks the quote, then the rules; a one-time marker in an ordinary quote is not a refusal", () => {
  const first = "הפעם הראשונה שלי בלונדון הייתה ב-2019";
  expect(admission({ ...base, content: "First visited London in 2019", quote: first }, first, mask)).toBeNull();
  expect(admission({ ...base, quote: "never said this" }, first, mask)).toBe("ungrounded");
  expect(admission({ ...base, about: "world", quote: first }, first, mask)).toBe("world_fact");
});

test("a new wish (preference, constraint, procedure) whose quote is for one time is one_off; a fact with the same words is not", () => {
  const quote = "write a sort, and this time add comments";
  for (const kind of ["preference", "constraint", "procedure"] as const) expect(admission({ ...base, kind, quote }, quote, mask)).toBe("one_off");
  for (const kind of ["fact", "identity"] as const) expect(admission({ ...base, kind, quote }, quote, mask)).toBeNull();
});

test("a quote cut short of its one-time word is read with its whole clause, not with the clause or line beside it", () => {
  const wish = { ...base, kind: "preference" as const };
  const said = "כתוב פונקציית מיון, והפעם הוסף הערות שמסבירות כל שלב, אני מלמד מישהו.";
  expect(admission({ ...wish, quote: "הוסף הערות שמסבירות כל שלב, אני מלמד מישהו" }, said, mask)).toBe("one_off");
  expect(admission({ ...wish, quote: "answer me in English" }, "From now on answer me in English, and this time add a joke", mask)).toBeNull();
  expect(admission({ ...wish, quote: "answer me in English" }, "only this time\nanswer me in English", mask)).toBeNull();
});

test("levelOf: user is kept at the user level for identity, preference, constraint; any other kind stays in its project; here with no project is needs_project", () => {
  expect(levelOf({ level: "user", kind: "preference" }, "WordJam")).toEqual({ project: null });
  expect(levelOf({ level: "user", kind: "fact" }, "WordJam")).toEqual({ project: "WordJam" });
  expect(levelOf({ level: "here", kind: "fact" }, "WordJam")).toEqual({ project: "WordJam" });
  expect(levelOf({ level: "user", kind: "fact" }, null)).toEqual({ project: null });
  expect(levelOf({ level: "here", kind: "fact" }, null)).toEqual({ refuse: "needs_project" });
  expect(levelOf({ level: "user", kind: "identity" }, "space:x")).toEqual({ project: "space:x" }); // §5.5: nothing is written out of a space
  expect(levelOf({ level: "here", kind: "preference" }, "space:x")).toEqual({ project: "space:x" });
});
