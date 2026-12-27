import { afterEach, expect, test, vi } from "vitest";
import { keepWarm, WARM_EVERY_MS, WARM_WINDOW_MS } from "../src/models/keepwarm.ts";

afterEach(() => vi.useRealTimers());

const fake = (fail = false) => {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, auth: init?.headers?.authorization });
    if (fail) throw new Error("network down");
    return new Response("{}");
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
};

test("touch pings GET <base>/models every 45 s for 30 minutes, then stops", async () => {
  vi.useFakeTimers();
  const f = fake();
  const w = keepWarm("https://api.example/v1", "sk-x", f.fetch);
  w.touch();
  await vi.advanceTimersByTimeAsync(WARM_EVERY_MS - 1);
  expect(f.calls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.calls).toEqual([{ url: "https://api.example/v1/models", auth: "Bearer sk-x" }]);
  await vi.advanceTimersByTimeAsync(WARM_WINDOW_MS * 2);
  expect(f.calls.length).toBe(WARM_WINDOW_MS / WARM_EVERY_MS - 1); // 39: the tick at the 30-minute mark ends it; none after
  w.stop();
});

test("a new touch extends the window; two touches keep one timer", async () => {
  vi.useFakeTimers();
  const f = fake();
  const w = keepWarm("https://api.example/v1", undefined, f.fetch);
  w.touch();
  await vi.advanceTimersByTimeAsync(WARM_WINDOW_MS - 1000);
  const before = f.calls.length;
  w.touch();
  w.touch();
  await vi.advanceTimersByTimeAsync(WARM_EVERY_MS * 3);
  expect(f.calls.length).toBe(before + 3);
  expect(f.calls[0]!.auth).toBeUndefined();
  w.stop();
});

test("a failing fetch is ignored: no throw, the timer keeps going", async () => {
  vi.useFakeTimers();
  const f = fake(true);
  const w = keepWarm("https://api.example/v1", "k", f.fetch);
  w.touch();
  await vi.advanceTimersByTimeAsync(WARM_EVERY_MS * 3);
  expect(f.calls).toHaveLength(3);
  w.stop();
});
