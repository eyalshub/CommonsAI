import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";
import { pdfText } from "../src/app/documents/pdf.ts";
import { sniffKind, Refusal } from "../src/app/documents/kind.ts";
import { decodeText, htmlToText } from "../src/app/documents/text.ts";
import { docxText } from "../src/app/documents/docx.ts";
import { makeDocx, makeZip } from "./helpers/zip.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
const refusal = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof Refusal ? e.code : `other:${e}`; }
  return "none";
};

test("sniffKind: the bytes decide, not the name", () => {
  expect(sniffKind(enc("%PDF-1.7 rest"), "a.pdf")).toBe("pdf");
  expect(sniffKind(makeDocx(p("x")), "a.docx")).toBe("docx");
  expect(sniffKind(makeZip([{ name: "a.txt", data: "x" }]), "a.docx")).toBe("unsupported");
  expect(sniffKind(enc("<html>hi</html>"), "x.pdf")).toBe("unsupported");
  expect(sniffKind(enc("%PDF-1.7"), "a.docx")).toBe("pdf");
  expect(sniffKind(enc("# hi"), "a.md")).toBe("md");
  expect(sniffKind(enc("<p>hi</p>"), "a.HTML")).toBe("html");
  expect(sniffKind(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), "a.txt")).toBe("unsupported");
  expect(sniffKind(new Uint8Array([0xff, 0xfe, 0x00]), "a.txt")).toBe("unsupported");
});

test("decodeText: BOM stripped, Hebrew intact, invalid UTF-8 is corrupt", () => {
  expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))).toBe("hi");
  expect(decodeText(enc("שלום"))).toBe("שלום");
  expect(refusal(() => decodeText(new Uint8Array([0xff, 0xfe, 0x00])))).toBe("corrupt");
});

test("htmlToText: scripts and styles gone, entities decoded", () => {
  const t = htmlToText("<style>p{}</style><script>alert(1)</script><p>a &amp; b</p><p>&#1488;&nbsp;x</p>");
  expect(t).not.toMatch(/alert|p\{\}/);
  expect(t).toContain("a & b");
  expect(t).toContain("א x");
});

test("docxText: paragraphs, table rows, tab, deleted runs, Hebrew", () => {
  const body = p("one") + p("שלום") + `<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>`
    + `<w:p><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`
    + `<w:tbl><w:tr><w:tc>${p("a")}</w:tc><w:tc>${p("b")}</w:tc></w:tr><w:tr><w:tc>${p("c")}</w:tc><w:tc>${p("d &amp; e")}</w:tc></w:tr></w:tbl>`;
  const t = docxText(makeDocx(body), { unpackedMax: 1_000_000 });
  expect(t).not.toContain("gone");
  expect(t.split("\n")).toEqual(["one", "שלום", "a\tb", "", "a | b", "c | d & e"]);
  expect(docxText(makeDocx(p("stored"), false), { unpackedMax: 1_000_000 })).toBe("stored");
});

test("docxText: a zip bomb is corrupt and a broken zip never throws a bare error", () => {
  const bomb = makeDocx(" ".repeat(25_000_000));
  expect(bomb.length).toBeLessThan(100_000);
  expect(refusal(() => docxText(bomb, { unpackedMax: 20_000_000 }))).toBe("corrupt");
  const cut = makeZip([{ name: "word/document.xml", data: "<w:p/>", deflate: true }], { truncateCentral: true });
  expect(refusal(() => docxText(cut, { unpackedMax: 1_000_000 }))).toBe("corrupt");
  expect(refusal(() => docxText(enc("PK\x03\x04junk"), { unpackedMax: 1_000_000 }))).toBe("corrupt");
});

// ── pdf client (a fake parse service) ──
let srv: Server | undefined;
afterEach(() => { srv?.closeAllConnections(); srv?.close(); srv = undefined; });
async function fake(handler: (status: number, body: unknown) => void | Promise<void> | [number, unknown] | "hang"): Promise<string> {
  srv = createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      const r = await handler(0, null);
      if (r === "hang") return;
      const [status, body] = r as [number, unknown];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(srv!.address() as AddressInfo).port}`;
}
const pages = (n: number) => Array.from({ length: n }, (_, i) => ({ n: i + 1, text: `text of page ${i + 1} `.repeat(5) }));
const cfg = (pdf_url?: string) => ({ pdf_url, pdf_pages_max: 300 });
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof Refusal ? e.code : `other:${e}`; } return "none"; };

test("pdfText: three pages become three page markers", async () => {
  const url = await fake(() => [200, { pages: pages(3), encrypted: false, scanned: false }]);
  const r = await pdfText(enc("%PDF-"), cfg(url));
  expect(r.pages).toBe(3);
  expect(r.text).toMatch(/^--- page 1 ---\ntext of page 1/);
  expect(r.text).toContain("--- page 3 ---");
});

test("pdfText: encrypted, scanned, truncated, too many pages and empty text map to their codes", async () => {
  let reply: unknown;
  const url = await fake(() => [200, reply]);
  reply = { pages: [], encrypted: true, scanned: false };
  expect(await code(pdfText(enc("%PDF-"), cfg(url)))).toBe("encrypted");
  reply = { pages: pages(2), encrypted: false, scanned: true };
  expect(await code(pdfText(enc("%PDF-"), cfg(url)))).toBe("scanned");
  reply = { pages: [{ n: 1, text: "  " }], encrypted: false, scanned: false };
  expect(await code(pdfText(enc("%PDF-"), cfg(url)))).toBe("scanned");
  reply = { pages: pages(2), encrypted: false, scanned: false, truncated: true };
  expect(await code(pdfText(enc("%PDF-"), cfg(url)))).toBe("too_long");
  reply = { pages: pages(4), encrypted: false, scanned: false };
  expect(await code(pdfText(enc("%PDF-"), { pdf_url: url, pdf_pages_max: 3 }))).toBe("too_long");
  reply = { pages: "nope" };
  expect(await code(pdfText(enc("%PDF-"), cfg(url)))).toBe("pdf_unavailable");
});

test("pdfText: service errors, a dead port, a hang and no url", async () => {
  const bad = await fake(() => [500, {}]);
  expect(await code(pdfText(enc("%PDF-"), cfg(bad)))).toBe("pdf_unavailable");
  srv!.closeAllConnections(); srv!.close();
  expect(await code(pdfText(enc("%PDF-"), cfg(bad)))).toBe("pdf_unavailable");
  const hang = await fake(() => "hang");
  expect(await code(pdfText(enc("%PDF-"), cfg(hang), 150))).toBe("pdf_unavailable");
  expect(await code(pdfText(enc("%PDF-"), cfg()))).toBe("pdf_unavailable");
  const unproc = await fake(() => [422, { error: "bad pdf" }]);
  expect(await code(pdfText(enc("%PDF-"), cfg(unproc)))).toBe("corrupt");
});
