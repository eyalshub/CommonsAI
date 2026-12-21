import { z } from "zod";
import { Refusal } from "./kind.ts";

const Reply = z.object({
  pages: z.array(z.object({ n: z.number(), text: z.string() })),
  encrypted: z.boolean(),
  scanned: z.boolean(),
  truncated: z.boolean().optional(),
});

/** PDF text through the `parse` sidecar (deploy/chat-uis/parse). Every failure is a coded Refusal. */
export async function pdfText(bytes: Uint8Array, cfg: { pdf_url?: string; pdf_pages_max: number }, timeoutMs = 35_000): Promise<{ text: string; pages: number }> {
  if (!cfg.pdf_url) throw new Refusal("pdf_unavailable", "no parse service configured");
  let res: Response;
  try {
    res = await fetch(new URL("/pdf", cfg.pdf_url), { method: "POST", body: new Blob([bytes as BlobPart]), headers: { "content-type": "application/octet-stream" }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new Refusal("pdf_unavailable", "parse service unreachable");
  }
  if (res.status === 422) throw new Refusal("corrupt", "pdf");
  if (res.status !== 200) throw new Refusal("pdf_unavailable", `parse service answered ${res.status}`);
  let reply;
  try {
    reply = Reply.parse(await res.json());
  } catch {
    throw new Refusal("pdf_unavailable", "unexpected reply");
  }
  if (reply.encrypted) throw new Refusal("encrypted");
  if (reply.truncated || reply.pages.length > cfg.pdf_pages_max) throw new Refusal("too_long", "pages");
  if (reply.scanned || !reply.pages.some((p) => p.text.trim())) throw new Refusal("scanned");
  return { text: reply.pages.map((p) => `--- page ${p.n} ---\n${p.text}`).join("\n"), pages: reply.pages.length };
}
