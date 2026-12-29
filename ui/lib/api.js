// @ts-check
// The dashboard API (`dashboard-api.md`): the session is the HttpOnly cookie; errors carry the server's `{ error }` message.

export const API = "/_commons/api/v1/";

export class ApiError extends Error {
  /** @param {number} status @param {string} message @param {string} [code] a /v1 refusal's code (`spend_cap`) */
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** @param {Response} res */
async function answer(res) {
  const body = await res.json().catch(() => null);
  if (res.ok) return body;
  if (res.status === 401) throw new ApiError(401, "The dashboard session ended (serve restarted?). Open a fresh link: run `commons dashboard`.");
  // the dashboard's own errors are a string; a refusal of the /v1 pipeline (POST chat) is `{ message, type, code }`
  throw new ApiError(res.status, body?.error?.message ?? body?.error ?? `${res.status} ${res.statusText}`, body?.error?.code ? String(body.error.code) : undefined);
}

/** GET a route; empty query values are left out. A 503 (the reader restarting) is tried once more. @param {string} path @param {Record<string, string | number | boolean | null | undefined>} [query] */
export async function get(path, query = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const url = `${API}${path}${q.size ? `?${q}` : ""}`;
  let res = await fetch(url, { credentials: "same-origin" });
  if (res.status === 503) res = await fetch(url, { credentials: "same-origin" });
  return answer(res);
}

/** POST a JSON body (the server needs this content type and the page's Origin, which fetch sends). @param {string} path @param {unknown} body */
export async function post(path, body) {
  return answer(await fetch(`${API}${path}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
}

/** @param {Uint8Array} bytes */
function base64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Uploads a file to a chat (`POST chat/files`): the 201 body `{ id, name, kind, bytes, chars, pages, tokens_est }`, or an Error with `code` when the server refuses it (422). @param {string} chatId @param {File} file */
export async function uploadFile(chatId, file) {
  const data_base64 = base64(new Uint8Array(await file.arrayBuffer()));
  const res = await fetch(`${API}chat/files`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, name: file.name, mime: file.type, data_base64 }) });
  if (res.status === 422) {
    const b = await res.json().catch(() => null);
    throw Object.assign(new Error(b?.error?.message ?? "refused"), { code: String(b?.error?.code ?? "") });
  }
  return answer(res);
}

/** POST and hand back the event stream; any other answer is an error read as in `post`. @param {string} path @param {unknown} body @param {AbortSignal} signal @returns {Promise<ReadableStream<Uint8Array>>} */
export async function postStream(path, body, signal) {
  const res = await fetch(`${API}${path}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  if (res.ok && res.body && res.headers.get("content-type")?.includes("text/event-stream")) return res.body;
  await answer(res);
  throw new ApiError(res.status, "The server did not answer with an event stream.");
}

/** A download link for a GET route (an attachment answer, such as `requests/:id?full=1`). @param {string} path */
export const href = (path) => `${API}${path}`;
