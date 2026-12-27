import { randomUUID } from "node:crypto";

/** How long a question waits for its answer, and how often the stream gets a comment while it waits (a proxy or the browser would otherwise close a quiet stream). */
export const ASK_TIMEOUT_MS = 10 * 60_000;
export const ASK_PING_MS = 20_000;

type Waiting = { id: string; settle(v: { answer: string } | { error: Error }): void };

/** The questions `ask_user` has open, at most one per chat; in memory only, so a serve restart ends a waiting reply like any open reply. */
export class AskRegistry {
  private readonly waiting = new Map<string, Waiting>();

  open(chatId: string, _question: string, _options: string[], signal: AbortSignal, timeoutMs: number): { id: string; answer: Promise<string> } {
    if (this.waiting.has(chatId)) throw new Error("a question is already open");
    const id = `ask_${randomUUID()}`; // all 122 random bits: an id is never guessed
    const answer = new Promise<string>((ok, fail) => {
      const onAbort = () => settle({ error: new Error("no answer: the page left") });
      const timer = setTimeout(() => settle({ error: new Error(`no answer within ${Math.round(timeoutMs / 60_000)} minutes`) }), timeoutMs);
      const settle: Waiting["settle"] = (v) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (this.waiting.get(chatId)?.id === id) this.waiting.delete(chatId);
        "answer" in v ? ok(v.answer) : fail(v.error);
      };
      this.waiting.set(chatId, { id, settle });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    return { id, answer };
  }

  /** True once per open question; false for an unknown id, another chat's question, or one already settled. */
  answer(chatId: string, id: string, text: string): boolean {
    const w = this.waiting.get(chatId);
    if (!w || w.id !== id) return false;
    w.settle({ answer: text });
    return true;
  }
}

export const asks = new AskRegistry();

/** `p`, with `ping()` called every `everyMs` while it is pending; the timer stops when it settles. */
export async function withPing<T>(p: Promise<T>, ping: () => void, everyMs = ASK_PING_MS): Promise<T> {
  const t = setInterval(ping, everyMs);
  try {
    return await p;
  } finally {
    clearInterval(t);
  }
}
