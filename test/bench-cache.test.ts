import { test, expect } from "vitest";
import { conversation, simulate } from "../scripts/bench-cache.ts";

test("bench-cache: only the newest-message arm keeps every earlier request as a prefix; the arms differ only in memory", () => {
  const extendsPrevious = (arm: "none" | "system" | "newest") => {
    const turns = conversation(arm);
    return turns.slice(1).every((messages, i) => JSON.stringify(messages.slice(0, turns[i]!.length)) === JSON.stringify(turns[i]));
  };
  expect([extendsPrevious("none"), extendsPrevious("system"), extendsPrevious("newest")]).toEqual([true, false, true]);
  const strip = (arm: "none" | "system" | "newest") => JSON.stringify(conversation(arm)).replace(/(\\n)*<commons_memory.*?<\/commons_memory>/g, "");
  expect(strip("system")).toBe(strip("none"));
  expect(strip("newest")).toBe(strip("none"));
  expect(simulate("newest").input).toBeGreaterThan(simulate("none").input); // memory is never free
});
