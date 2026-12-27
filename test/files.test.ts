import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { ApiError } from "../src/core/http.ts";
import { checkDocs, filesBodyLimit, uploadFile, type FilesDeps } from "../src/app/files.ts";
import { ChatStore } from "../src/app/chats.ts";
import { openDb } from "../src/store/db.ts";
import { redactCount } from "../src/safety/redact.ts";
import type { Config } from "../src/core/config.ts";
import { makeDocx } from "./helpers/zip.ts";

const DOCS = { enabled: true, file_max_bytes: 10_000_000, files_max: 3, full_text_chars: 50_000, pdf_pages_max: 300, unpacked_max_bytes: 20_000_000 };
function setup(documents: Record<string, unknown> | null = {}) {
  const db = openDb(":memory:");
  const events: { kind: string; code?: string; json?: unknown; message?: string }[] = [];
  const deps = { db, store: { maskCount: (t: string) => redactCount(t) }, event: (e: (typeof events)[number]) => void events.push(e), config: { tools: documents ? { documents: { ...DOCS, ...documents } } : {} } } as unknown as FilesDeps;
  return { deps, db, events, chats: new ChatStore(db, redactCount) };
}
const up = (deps: FilesDeps, data: Uint8Array | string, name = "notes.txt", chat_id = "chat-0001") =>
  uploadFile(deps, { chat_id, name, mime: "application/octet-stream", data_base64: Buffer.from(data).toString("base64") });
const code = (r: { body: unknown }) => (r.body as { error?: { code: string } }).error?.code;

let srv: Server | undefined;
afterEach(() => { srv?.closeAllConnections(); srv?.close(); srv = undefined; });

test("upload: a txt and a docx answer 201 with chars and tokens_est", async () => {
  const { deps } = setup();
  const t = await up(deps, "שלום עולם, hello");
  expect(t.status).toBe(201);
  expect(t.body).toMatchObject({ name: "notes.txt", kind: "txt", chars: 16, pages: null, tokens_est: 6 });
  const d = await up(deps, makeDocx("<w:p><w:r><w:t>docx text</w:t></w:r></w:p>"), "a.docx");
  expect(d).toMatchObject({ status: 201, body: { kind: "docx", chars: 9 } });
});

test("upload: a PDF goes through the parse service; without pdf_url it is pdf_unavailable", async () => {
  srv = createServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pages: [{ n: 1, text: "page one text" }, { n: 2, text: "page two text" }], encrypted: false, scanned: false }))); });
  await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv!.address() as AddressInfo).port}`;
  const r = await up(setup({ pdf_url: url }).deps, "%PDF-1.7 fake", "a.pdf");
  expect(r).toMatchObject({ status: 201, body: { kind: "pdf", pages: 2 } });
  expect(code(await up(setup().deps, "%PDF-1.7 fake", "a.pdf"))).toBe("pdf_unavailable");
});

test("upload: refusals are 422 with a code, and the events carry no name or text", async () => {
  const { deps, events } = setup({ file_max_bytes: 1000, full_text_chars: 1000 });
  expect(code(await up(deps, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]), "a.png"))).toBe("unsupported");
  expect(code(await up(deps, "x".repeat(1001)))).toBe("too_big");
  expect(code(await up(setup({ full_text_chars: 1000 }).deps, "y".repeat(1001)))).toBe("too_long");
  expect(code(await up(deps, ""))).toBe("empty");
  expect(code(await up(deps, "   \n"))).toBe("empty");
  expect(code(await up(deps, new Uint8Array([0xff, 0xfe, 0x00]), "a.txt"))).toBe("unsupported"); // invalid UTF-8 is not text
  expect(JSON.stringify(events)).not.toMatch(/a\.png|notes\.txt/);
  expect(events.every((e) => e.kind === "document" && e.code === "document.refused")).toBe(true);
});

test("upload: disabled or missing config is 404; a deleted chat is 404; a bad body is 400", async () => {
  await expect(up(setup(null).deps, "x")).rejects.toMatchObject({ status: 404 });
  await expect(up(setup({ enabled: false }).deps, "x")).rejects.toMatchObject({ status: 404 });
  const { deps, chats } = setup();
  chats.ensure("chat-0001", "cv", "m", "t");
  chats.remove("chat-0001", "t2");
  await expect(up(deps, "x")).rejects.toMatchObject({ status: 404 });
  await expect(uploadFile(deps, { chat_id: "chat-0009", name: "a", mime: "", data_base64: "not base64!" })).rejects.toBeInstanceOf(ApiError);
  await expect(uploadFile(deps, { chat_id: "chat-0009", name: "a", mime: "", data_base64: "", extra: 1 })).rejects.toBeInstanceOf(ApiError);
});

test("upload: the stored text is masked, a control-character name is cleaned, the same file twice is one id", async () => {
  const { deps, chats, events } = setup();
  const a = await up(deps, "token sk-ant-api03-" + "a".repeat(90), "x\u0000\u001by.txt");
  const body = a.body as { id: string; name: string };
  expect(body.name).toBe("xy.txt");
  expect(chats.getFile("chat-0001", body.id)!.text).not.toContain("sk-ant-");
  expect(((await up(deps, "token sk-ant-api03-" + "a".repeat(90))).body as { id: string }).id).toBe(body.id);
  expect(events.filter((e) => e.code === "document.extracted")).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("xy.txt");
});

test("filesBodyLimit is the base64 size of the biggest file plus an envelope", () => {
  expect(filesBodyLimit({ tools: { documents: DOCS } } as unknown as Config)).toBe(Math.ceil(10_000_000 * 4 / 3) + 4096);
  expect(filesBodyLimit({ tools: {} } as unknown as Config)).toBe(Math.ceil(10_000_000 * 4 / 3) + 4096);
});

test("checkDocs: unknown or other-chat ids, too many files, too long, and documents off are 400", async () => {
  const { deps, chats } = setup({ files_max: 2, full_text_chars: 1000 });
  const mk = (chat: string, text: string) => chats.addFile({ chat_id: chat, name: "n.txt", kind: "txt", bytes: 1, chars: text.length, pages: null, sha256: text.padEnd(64, "0").slice(0, 64), text });
  const a = mk("chat-0001", "a".repeat(600)), b = mk("chat-0001", "b".repeat(600)), c = mk("chat-0001", "c"), other = mk("chat-0002", "o");
  const doc = (f: { id: string }) => ({ type: "doc" as const, file_id: f.id });
  expect(() => checkDocs(deps, chats, "chat-0001", [{ type: "text", text: "hi" }])).not.toThrow();
  expect(() => checkDocs(deps, chats, "chat-0001", [doc(a)])).not.toThrow();
  expect(() => checkDocs(deps, chats, "chat-0001", [doc(other)])).toThrow(/not found/); // chat A's file in chat B
  expect(() => checkDocs(deps, chats, "chat-0001", [doc({ id: "fl_nope0000" })])).toThrow(/not found/);
  expect(() => checkDocs(deps, chats, "chat-0001", [doc(a), doc(b), doc(c)])).toThrow(/too_many/);
  expect(() => checkDocs(deps, chats, "chat-0001", [doc(a), doc(b)])).toThrow(/too_long/);
  expect(() => checkDocs(setup(null).deps, chats, "chat-0001", [doc(a)])).toThrow(/off/);
});
