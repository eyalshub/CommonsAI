import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { z } from "zod";
import { ApiError, parse, readJson } from "../src/core/http.ts";

const req = (text: string) => Readable.from([Buffer.from(text)]) as IncomingMessage;

it("readJson: over the limit is 413, broken JSON is 400, empty is undefined", async () => {
  await expect(readJson(req('{"a":1}'), 3)).rejects.toMatchObject({ status: 413, message: "body is over 3 bytes" });
  await expect(readJson(req("{"))).rejects.toMatchObject({ status: 400, message: "body is not valid JSON" });
  expect(await readJson(req(""))).toBeUndefined();
  expect(await readJson(req('{"a":1}'))).toEqual({ a: 1 });
});

it("parse: a failure is an ApiError 400 that names the field", () => {
  const bad = () => parse(z.object({ n: z.number() }), { n: "x" });
  expect(bad).toThrow(ApiError);
  expect(bad).toThrow(/^n: /);
});
