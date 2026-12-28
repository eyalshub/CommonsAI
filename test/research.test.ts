import { expect, test } from "vitest";
import { canonicalUrl, SourceBook, siteOf, sourceKind, spread } from "../src/research/evidence.ts";
import { packPassages } from "../src/research/passages.ts";
import { tokens } from "../src/research/tokens.ts";
import { verifyReply } from "../src/research/verify.ts";

const share = (a: string, b: string) => tokens(a).some((x) => tokens(b).includes(x));

test("tokens: Hebrew prefixes, niqqud and gershayim do not hide a word; short words are not cut", () => {
  expect(share("ובבנק", "בנק")).toBe(true);
  expect(share("שָׁלוֹם", "שלום")).toBe(true);
  expect(share('צה"ל', "צהל")).toBe(true);
  expect(tokens("הר")).toEqual(["הר"]);
  expect(share("משה", "שה")).toBe(false);
  expect(tokens("The Rate")).toEqual(["rate"]);
});

test("packPassages: the matching paragraph in the middle of a long page survives, in page order, inside the limit", () => {
  const filler = Array.from({ length: 150 }, (_, i) => `Paragraph ${i} talks about gardens and weather at some length, with nothing of use in it at all, really nothing.`);
  filler.splice(75, 0, "The lithium battery warranty lasts 96 months.");
  const page = ["# Intro line", ...filler].join("\n\n");
  const r = packPassages(page, "battery warranty", 2000);
  expect(r.truncated).toBe(true);
  expect(r.text).toContain("lasts 96 months");
  expect(r.text.startsWith("# Intro line")).toBe(true);
  expect(r.text).toContain("[…]");
  expect(r.text.length).toBeLessThanOrEqual(2000);
});

test("packPassages: a short page is whole; no query or no match keeps the start; one endless paragraph is still searched and cut", () => {
  expect(packPassages("short", "x", 100)).toEqual({ text: "short", truncated: false });
  const long = `START ${"word ".repeat(3000)}needle here ${"word ".repeat(3000)}`;
  expect(packPassages(long, undefined, 1000).text.startsWith("START")).toBe(true);
  expect(packPassages(long, "שלום", 1000).text.startsWith("START")).toBe(true);
  const hit = packPassages(long, "needle", 1500).text;
  expect(hit).toContain("needle here");
  expect(hit.length).toBeLessThanOrEqual(1500);
  expect(packPassages("x".repeat(9000), undefined, 1000).text.length).toBeLessThanOrEqual(1000);
});

test("canonicalUrl: tracking, www, fragment and a closing slash do not make another page; a real parameter does", () => {
  const u = canonicalUrl("https://www.Example.com/a/?utm_source=x&id=2&fbclid=9#top");
  expect(canonicalUrl("https://example.com/a?id=2")).toBe(u);
  expect(canonicalUrl("https://example.com/a?id=3")).not.toBe(u);
});

test("SourceBook: a page keeps its number, also across turns; the newest reply owns a reused number; new pages go on from the highest", () => {
  const b = new SourceBook([{ n: 1, url: "https://old.example/", title: "o" }, { n: 1, url: "https://a.example/", title: "A" }, { n: 4, url: "https://d.example/x", title: "D" }]);
  expect(b.number("https://d.example/x#part")).toBe(4);
  expect(b.number("https://a.example")).toBe(1);
  expect(b.number("https://new.example/")).toBe(5);
  expect(b.number("https://new.example/?utm_medium=z")).toBe(5);
  expect(b.earlier.get(4)?.title).toBe("D");
  expect(b.earlier.has(5)).toBe(false);
});

test("SourceBook: a page that repeats an earlier one is named, another text is not", () => {
  const text = Array.from({ length: 120 }, (_, i) => `term${i}`).join(" ");
  const b = new SourceBook();
  expect(b.repeats(1, text)).toBeNull();
  expect(b.repeats(2, `Our own headline. ${text}`)).toBe(1);
  expect(b.repeats(3, Array.from({ length: 120 }, (_, i) => `other${i}`).join(" "))).toBeNull();
  expect(b.repeats(1, text)).toBe(2); // read again: never a copy of itself
});

test("siteOf and sourceKind read the host, not a look-alike", () => {
  expect(siteOf("https://news.bbc.co.uk/x")).toBe("bbc.co.uk");
  expect(siteOf("https://www.health.gov.il/x")).toBe("health.gov.il");
  expect(siteOf("https://docs.python.org/3/")).toBe("python.org");
  expect(sourceKind("https://www.gov.il/he")).toBe("government or academic");
  expect(sourceKind("https://www.nih.gov/")).toBe("government or academic");
  expect(sourceKind("https://gov.il.evil.com/")).toBeNull();
  expect(sourceKind("https://old.reddit.com/r/x")).toBe("user posts");
  expect(sourceKind("https://notreddit.com/")).toBeNull();
});

test("spread: one page once, and at most two hits of a site before the other sites", () => {
  const h = (url: string) => ({ url });
  const urls = spread([h("https://a.com/1"), h("https://www.a.com/1#x"), h("https://a.com/2"), h("https://a.com/3"), h("https://b.com/1")]).map((x) => x.url);
  expect(urls).toEqual(["https://a.com/1", "https://a.com/2", "https://b.com/1", "https://a.com/3"]);
});

const check = (answer: string, page: string, o: { earlier?: number[]; leads?: string } = {}) => verifyReply(answer, new Map([[1, page]]), new Set([1, ...(o.earlier ?? [])]), o.leads ?? "");

test("verifyReply: a number that is not in the cited page is reported; the same value written another way is not", () => {
  expect(check("Sales rose 45% [1].", "sales rose 12 percent").missing).toEqual([{ n: [1], values: ["45%"] }]);
  for (const [a, p] of [["It costs $1,000 [1].", "price 1000 usd"], ["12 אלף איש [1].", "12,000 people"], ["Up 45% [1].", "up 45 %"], ["About 1.2 million [1].", "1,234,567 units"], ["Version 22.18.0 [1].", "v22.18.0"], ["עלה ל-3,5 [1]", "3.5"]])
    expect(check(a!, p!).missing, a).toEqual([]);
});

test("verifyReply: a citation after the full stop belongs to the sentence before it; small counts, list marks and code are not claims", () => {
  expect(check("It weighs 880 kg. [1] It is red.", "weight 900").missing).toEqual([{ n: [1], values: ["880"] }]);
  expect(check("1. There are 3 options [1]\n```\nport 8080 [1]\n```", "nothing").missing).toEqual([]);
});

test("verifyReply: quotes are looked up; a page from an earlier reply is not judged; an unknown number is named", () => {
  expect(check('He said "we will never sell it" [1].', "He said we may sell it").missing).toEqual([{ n: [1], values: ["we will never sell it"] }]);
  expect(check("He said “we will never  sell it” [1].", "He said: We will never sell it.").missing).toEqual([]);
  expect(check('A headline could be "we never sell your data", since they hold 500 of them [1].', "500").missing).toEqual([]); // the model's own words in quotes
  expect(check('רווח של 83 מיליון ש"ח, ועוד 12 מיליון ש"ח [1].', "83 מיליון, 12 מיליון").missing).toEqual([]);
  expect(check("It was 777 [2].", "x", { earlier: [2] }).missing).toEqual([]);
  expect(check("It was 777 [9].", "x")).toMatchObject({ unknown: [9], cited: [] });
});

test("verifyReply: a number with no citation that only a search snippet had is reported", () => {
  expect(check("The price is $499.", "nothing", { leads: "now 499 only" }).missing).toEqual([{ n: [], values: ["$499"] }]);
  expect(check("In 2024 there were 42.", "nothing", { leads: "2024: 42" }).missing).toEqual([]); // years and bare small numbers match by chance
  expect(check("The price is $499.", "it is 499", { leads: "now 499 only" }).missing).toEqual([]);
  expect(check("The price is $499.", "nothing").missing).toEqual([]); // the model's own knowledge: no claim about the web
});
