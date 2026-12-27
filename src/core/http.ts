import type { IncomingMessage } from "node:http";
import type { z } from "zod";

/** Where the tool server is mounted. */
export const TOOLS_PREFIX = "/tools";
const BODY_LIMIT = 1024 * 1024;
// §10.5, on every response under /_commons/
export const SECURITY = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** A refusal with its HTTP status; the message names the field or the missing row. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** zod over the query string or a JSON body (actions.ts); a failure is a 400 naming the field. */
export function parse<T extends z.ZodTypeAny>(schema: T, input: URLSearchParams | unknown): z.output<T> {
  const query = input instanceof URLSearchParams;
  const r = schema.safeParse(query ? Object.fromEntries(input) : (input ?? {}));
  if (!r.success) {
    const issue = r.error.issues[0]!;
    throw new ApiError(400, `${issue.path.join(".") || (query ? "query" : "body")}: ${issue.message}`);
  }
  return r.data;
}

/** The JSON body, at most `limit` bytes; 413 over it, 400 when it does not parse; undefined for an empty body. */
export function readJson(req: IncomingMessage, limit = BODY_LIMIT): Promise<unknown> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on("end", () => {
      if (size > limit) return fail(new ApiError(413, `body is over ${limit} bytes`));
      const text = Buffer.concat(chunks).toString();
      try {
        ok(text ? JSON.parse(text) : undefined);
      } catch {
        fail(new ApiError(400, "body is not valid JSON"));
      }
    });
    req.on("error", fail);
  });
}
