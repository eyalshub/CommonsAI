/**
 * Keeps the embedding provider's connection warm while the user is active (memory fix K1): a cold connection is what makes the first
 * request-path embedding after a pause miss its 1.5 s deadline. `touch()` opens or extends a 30-minute window in which a free
 * `GET <base>/models` (no tokens) goes out every 45 s. Failures are ignored: a ping is never an error and never logged.
 */
export const WARM_EVERY_MS = 45_000;
export const WARM_WINDOW_MS = 30 * 60_000;
const PING_TIMEOUT_MS = 5_000;

export function keepWarm(baseUrl: string, key: string | undefined, doFetch: typeof fetch = fetch): { touch(): void; stop(): void } {
  let until = 0;
  let timer: NodeJS.Timeout | undefined;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    until = 0;
  };
  const ping = () => {
    if (Date.now() >= until) return stop();
    // the body is read so the connection returns to the pool warm
    doFetch(`${baseUrl}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(PING_TIMEOUT_MS) })
      .then((r) => r.arrayBuffer())
      .catch(() => {});
  };
  return {
    touch() {
      until = Date.now() + WARM_WINDOW_MS;
      timer ??= setInterval(ping, WARM_EVERY_MS).unref();
    },
    stop,
  };
}
