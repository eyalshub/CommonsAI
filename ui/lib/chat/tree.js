// @ts-check
// A chat is a tree of messages (parent_id): regenerate and edit-and-resend add siblings. Pure helpers over `GET chats/:id`'s `messages`,
// which the server lists oldest first; "newest" below means later in that list.

/** @typedef {{ id: string, parent_id: string | null, role: "user" | "assistant" }} Node */

/** The messages from the root down to `leafId`, in order; empty when the id is unknown. @template {Node} M @param {M[]} messages @param {string | null} leafId @returns {M[]} */
export function pathTo(messages, leafId) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  /** @type {M[]} */
  const out = [];
  for (let m = leafId === null ? undefined : byId.get(leafId); m && out.length <= messages.length; m = m.parent_id === null ? undefined : byId.get(m.parent_id)) out.unshift(m);
  return out;
}

/** The versions of a message: those with its parent and role, oldest first (the message itself is one of them). @template {Node} M @param {M[]} messages @param {Node} msg @returns {M[]} */
export const siblings = (messages, msg) => messages.filter((m) => m.parent_id === msg.parent_id && m.role === msg.role);

/** The end of the newest branch below `id` (null: from the newest first message); `id` itself when nothing follows. @param {Node[]} messages @param {string | null} id @returns {string | null} */
export function leafFrom(messages, id) {
  let cur = id;
  for (let i = 0; i <= messages.length; i++) {
    const kids = messages.filter((m) => m.parent_id === cur);
    if (!kids.length) return cur;
    cur = /** @type {Node} */ (kids[kids.length - 1]).id;
  }
  return cur;
}
