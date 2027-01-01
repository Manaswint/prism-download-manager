/**
 * Chromium leaves the scripts of an old extension in the open tabs when it is updated, reloaded or
 * turned off and on: their button is still there but reaches nothing. The new one goes in beside
 * them at once, so no page needs a refresh. Firefox does this itself.
 */
import { api } from '../shared/api';

const DONE_KEY = 'prism.reconnected';

export async function reconnectTabs(): Promise<number> {
  // Empty after an update or a reload; kept when only the background restarts.
  if ((await api.storage.session.get(DONE_KEY))[DONE_KEY]) return 0;
  await api.storage.session.set({ [DONE_KEY]: true });
  const tabs = (await api.tabs.query({})).filter((t) => t.id !== undefined && !t.discarded && /^(?:https?|file):/.test(t.url ?? ''));
  // A page that has the script already (one just opened) keeps it: it starts only once.
  const into = await Promise.allSettled(
    tabs.map((t) => api.scripting.executeScript({ target: { tabId: t.id!, allFrames: true }, files: ['content.js'], injectImmediately: true })),
  );
  return into.filter((r) => r.status === 'fulfilled').length;
}
