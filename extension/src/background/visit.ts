/**
 * Finds a page's video without the user: the page opens in a small window of its own, its player
 * starts without sound, and what the browser receives for it is the video. Browsers hold back media
 * in tabs nobody sees, so a background tab wouldn't do.
 */
import { api } from '../shared/api';
import { type ElementSource, type MediaItem, groupStreams, visibleMedia } from '../shared/media';
import type { PlayingInfo } from '../shared/messages';
import { mainVideo } from './page-player';
import { playingMedia } from './player';
import { getTabMedia } from './sniffer';

const TIMEOUT_MS = 60_000;
const STEP_MS = 700;
/** An advertisement can play in the same player first: a short video counts only once it stays. */
const SHORT_S = 90;
const STAYS_MS = 40_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Visited {
  media: MediaItem;
  tab: chrome.tabs.Tab;
  /** Every address the player lists for it. */
  sources: ElementSource[];
}

/** Tabs opened here: nobody watches them. */
export const visiting = new Set<number>();

/** What the main video plays, once the browser has received it; streams only if there is just one. */
export function received(list: MediaItem[], playing: PlayingInfo): MediaItem | undefined {
  if (playing.src.startsWith('https:')) return playingMedia(list, playing.src);
  if (!playing.src.startsWith('blob:') || playing.videos !== 1) return undefined;
  const streams = groupStreams(list.filter((m) => m.kind === 'hls' || m.kind === 'dash'));
  return streams.length === 1 ? streams[0]!.primary : undefined;
}

/** Runs `use` while the page is still open (its title, its subtitles), then closes the window. */
export async function visitPage<T>(url: string, signal: AbortSignal, use: (v: Visited) => Promise<T>): Promise<T> {
  const win = await api.windows.create({ url, focused: false, type: 'normal', width: 520, height: 420 });
  const tabId = win?.tabs?.[0]?.id;
  try {
    if (tabId !== undefined) visiting.add(tabId);
    if (tabId === undefined) throw new Error('The browser did not open the page.');
    await api.tabs.update(tabId, { muted: true }).catch(() => {});
    let since = Date.now();
    let last = '';
    let shown = false;
    for (const start = Date.now(); Date.now() - start < TIMEOUT_MS; await sleep(STEP_MS)) {
      signal.throwIfAborted();
      const tab = await api.tabs.get(tabId).catch(() => undefined);
      if (!tab) throw new Error('The page was closed before its video started.');
      const playing = await mainVideo(tabId, true);
      if (playing && playing.src !== last) {
        last = playing.src;
        since = Date.now();
      }
      const media = playing && received(visibleMedia(await getTabMedia(tabId)), playing);
      if (media && (playing.duration >= SHORT_S || Date.now() - since > STAYS_MS)) return await use({ media, tab, sources: playing.sources ?? [] });
      // Completely covered by other windows, the page counts as hidden and its media waits.
      if (!media && !shown && Date.now() - start > 15_000) {
        shown = true;
        await api.windows.update(win!.id!, { focused: true }).catch(() => {});
      }
    }
    throw new Error('No video started on the page. Open it, play the video and download it there.');
  } finally {
    if (tabId !== undefined) visiting.delete(tabId);
    if (win?.id !== undefined) await api.windows.remove(win.id).catch(() => {});
  }
}
