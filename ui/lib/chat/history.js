// @ts-check
// The sidebar's chat history: the list grouped by the reader's local days, and the signal that the list changed.

/** @typedef {{ id: string, title: string | null, updated_at: string }} ChatItem */
/** @typedef {"today" | "yesterday" | "week" | "older"} GroupLabel */

/**
 * Chats (newest first, as the server sends them) in groups by local date: today, yesterday, the last 7 days, older. Empty groups are left out.
 * @param {ChatItem[]} chats @param {Date} now @returns {{ label: GroupLabel, chats: ChatItem[] }[]}
 */
export function dayGroups(chats, now) {
  const midnight = (/** @type {number} */ back) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back).getTime();
  const [today, yesterday, week] = [midnight(0), midnight(1), midnight(7)];
  /** @type {Record<GroupLabel, ChatItem[]>} */
  const by = { today: [], yesterday: [], week: [], older: [] };
  for (const c of chats) {
    const at = new Date(c.updated_at).getTime();
    by[at >= today ? "today" : at >= yesterday ? "yesterday" : at >= week ? "week" : "older"].push(c);
  }
  return /** @type {GroupLabel[]} */ (["today", "yesterday", "week", "older"]).filter((l) => by[l].length).map((label) => ({ label, chats: by[label] }));
}

const EVENT = "commons:chats";
/** The chat page says the list changed (a reply was stored, a title may have arrived). */
export const chatsChanged = () => {
  if (typeof dispatchEvent === "function") dispatchEvent(new Event(EVENT));
};
/** @param {() => void} fn @returns {() => void} the unsubscribe */
export function onChatsChanged(fn) {
  addEventListener(EVENT, fn);
  return () => removeEventListener(EVENT, fn);
}
