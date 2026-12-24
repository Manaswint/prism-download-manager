import { api } from '../shared/api';
import { permalinkTitle, videoTitle } from '../shared/titles';

export async function tabVideoTitle(tab?: chrome.tabs.Tab): Promise<string> {
  const original = permalinkTitle(tab?.url);
  if (original) return original;
  if (tab?.id !== undefined) {
    try {
      const title = await api.tabs.sendMessage(tab.id, { kind: 'pageVideoTitle' }, { frameId: 0 });
      if (typeof title === 'string') return videoTitle(title, tab.title);
    } catch { /* Older tabs may have no content script. */ }
  }
  return videoTitle(tab?.title);
}
