import { test, expect } from "vitest";
import { readLabels, splitOf, writeLabels, type Label, type SetItem } from "../src/measure/route-set.ts";

const item = (id: string, text: string): SetItem => ({ id, text, hasDocument: false, source: "trap" });
const label = (id: string, family: Label["family"], complexity: Label["complexity"]): Label => ({ id, family, complexity, note: "" });

test("splitOf is stable and about 60/40", () => {
  expect(splitOf("db:cv_abc")).toBe(splitOf("db:cv_abc"));
  const ids = Array.from({ length: 1000 }, (_, i) => `trap:${i}`);
  const tune = ids.filter((id) => splitOf(id) === "tune").length / ids.length;
  expect(tune).toBeGreaterThanOrEqual(0.55);
  expect(tune).toBeLessThanOrEqual(0.65);
});

test("writeLabels → readLabels round-trips", () => {
  const csv = writeLabels([
    { item: item("trap:1", "compare RAG and fine-tuning"), proposed: label("trap:1", "chat", 3) },
    { item: item("trap:2", "plan a zero-downtime migration"), proposed: label("trap:2", "deep", 4) },
  ]);
  expect(csv.split("\n")[0]).toBe("id,preview,proposed_family,proposed_complexity,family,complexity,note");
  expect(readLabels(csv)).toEqual([label("trap:1", "chat", 3), label("trap:2", "deep", 4)]);
});

test("readLabels: Excel BOM, CRLF and quoted fields", () => {
  const csv = '﻿id,preview,proposed_family,proposed_complexity,family,complexity,note\r\n' +
    'trap:7,"a, b and ""c""",chat,2,deep,4,"user: really, deep"\r\n';
  expect(readLabels(csv)).toEqual([{ id: "trap:7", family: "deep", complexity: 4, note: "user: really, deep" }]);
});

test("readLabels rejects an unknown family with its id", () => {
  const csv = "id,preview,proposed_family,proposed_complexity,family,complexity,note\ntrap:9,x,chat,2,writing,2,\n";
  expect(() => readLabels(csv)).toThrow(/trap:9/);
  expect(() => readLabels(csv.replace("writing,2", "chat,7"))).toThrow(/trap:9/);
});

test("writeLabels: the preview is the first 80 characters, whitespace collapsed", () => {
  const csv = writeLabels([{ item: item("trap:3", "a\n\n  b " + "x".repeat(100)), proposed: label("trap:3", "chat", 1) }]);
  expect(readLabelsPreview(csv)).toBe(("a b " + "x".repeat(100)).slice(0, 80));
});
const readLabelsPreview = (csv: string) => csv.split("\n")[1]!.split(",")[1];
