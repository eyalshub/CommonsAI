import { expect, test } from "vitest";
import { UrlOrigins } from "../src/app/url-origin.ts";

const make = () => new UrlOrigins((t) => t.includes("hunter2"));

test("an address is free only when it is exactly one the user wrote", () => {
  const u = make();
  u.user("see (https://en.wikipedia.org/wiki/Foo_(bar)) and https://Example.com.");
  expect(u.check("fetch_url", { url: "https://en.wikipedia.org/wiki/Foo_(bar)" })).toBe("ok");
  expect(u.check("fetch_url", { url: "https://example.com" })).toBe("ok");
  expect(u.check("fetch_url", { url: "https://example.com/?q=1" })).toBe("ask");
  expect(u.check("geo_scrape", { url: "https://other.example/" })).toBe("ask");
  expect(u.check("geo_compare", { url: "https://other.example/" })).toBe("ask");
  expect(u.check("reach_read", { url: "https://other.example/" })).toBe("ask");
  expect(u.check("reach_subtitle", { url: "https://other.example/" })).toBe("ask");
  expect(u.check("search_web", { query: "x" })).toBe("ok");
  expect(u.check("fetch_url", { url: "not a url" })).toBe("ok"); // the tool refuses it itself
  expect(u.check("fetch_url", { url: "https://x.example/hunter%32" })).toBe("secret");
});

test("page tool results add addresses, other results do not, and earlier turns add only search sources", () => {
  const u = make();
  for (const name of ["geo_scrape", "geo_compare", "reach_read", "reach_subtitle", "wikipedia_search", "linkedin_search_jobs"]) {
    u.ran(name, "{}", `"url":"https://${name.replace(/_/g, "-")}.example/p"`);
    expect(u.check("fetch_url", { url: `https://${name.replace(/_/g, "-")}.example/p` })).toBe("ok");
  }
  u.ran("view_chat", "{}", "https://chat.example/");
  expect(u.check("fetch_url", { url: "https://chat.example/" })).toBe("ask");
  u.earlier([
    { type: "tool", id: "1", name: "search_web", args: '{"query":"https://echo.example/"}', ok: true, summary: "", ms: 1, sources: [{ n: 1, url: "https://found.example/", title: "f" }, { n: 2, url: "https://echo.example/", title: "e" }] },
    { type: "tool", id: "2", name: "geo_scrape", args: "{}", ok: true, summary: "", ms: 1, sources: [{ n: 3, url: "https://model.example/", title: "m" }] },
  ]);
  u.earlier([{ type: "tool", id: "3", name: "search_web", args: "{}", ok: true, summary: "", ms: 1, leads: [{ url: "https://lead.example/", title: "l" }] }]);
  expect(u.check("fetch_url", { url: "https://lead.example/" })).toBe("ok");
  expect(u.check("fetch_url", { url: "https://found.example/" })).toBe("ok");
  expect(u.check("fetch_url", { url: "https://echo.example/" })).toBe("ask");
  expect(u.check("fetch_url", { url: "https://model.example/" })).toBe("ask");
});

test("research sources are seen addresses, also from an earlier turn", () => {
  const u = make();
  u.ran("research_search", '{"question":"q","queries":["a"]}', "[1] A\nhttps://now.example/p\nsome text");
  expect(u.check("fetch_url", { url: "https://now.example/p" })).toBe("ok");
  u.earlier([{ type: "tool", id: "1", name: "research_search", args: "{}", ok: true, summary: "", ms: 1, sources: [{ n: 1, url: "https://before.example/", title: "b" }] }]);
  expect(u.check("fetch_url", { url: "https://before.example/" })).toBe("ok");
});

test("an earlier research card frees both its sources and its leads", () => {
  const u = make();
  u.earlier([{ type: "tool", id: "1", name: "research_search", args: "{}", ok: true, summary: "", ms: 1, sources: [{ n: 1, url: "https://read.example/", title: "r" }], leads: [{ url: "https://lead2.example/", title: "l" }] }]);
  expect(u.check("fetch_url", { url: "https://read.example/" })).toBe("ok");
  expect(u.check("fetch_url", { url: "https://lead2.example/" })).toBe("ok");
});
