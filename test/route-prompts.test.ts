import { test, expect } from "vitest";
import { jevHash, jevVersionOfHash, ladderHash } from "../src/core/route-prompts.ts";

test("v1 is today's text: hashes 9e7c4668 and 465cab59", () => {
  expect(ladderHash("v1")).toBe("9e7c4668");
  expect(jevHash("v1")).toBe("465cab59");
});

test("jevVersionOfHash maps back and returns undefined for unknown", () => {
  expect(jevVersionOfHash("465cab59")).toBe("v1");
  expect(jevVersionOfHash("deadbeef")).toBeUndefined();
  expect(jevVersionOfHash(null)).toBeUndefined();
  expect(jevVersionOfHash(undefined)).toBeUndefined();
});
