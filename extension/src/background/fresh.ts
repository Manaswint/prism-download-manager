/** Another link to a video whose link was refused: from its open page, its player, or the page opened again. */
import { api } from '../shared/api';
import { type MediaItem, totalSize, visibleMedia } from '../shared/media';
import { allowedMedia } from './assist';
import { playingMedia } from './player';
import { getTabMedia } from './sniffer';
import { getState } from './state';
import { visitPage } from './visit';

export interface Wanted {
  /** `url` is empty when the browser was closed since: links are not kept. */
  media: MediaItem;
  page: string;
  tabId?: number;
  /** Whether the page may be opened for it, in a window of its own. */
  mayOpen: boolean;
}

/** The player's own address leads to a newly signed link. */
async function askPlayer(media: MediaItem): Promise<MediaItem | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const r = await fetch(media.originalUrl!, { credentials: 'include', cache: 'no-store', headers: { Range: 'bytes=0-0' }, signal: abort.signal });
    const mime = r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const size = totalSize(r.status, r.headers.get('content-length') ?? undefined, r.headers.get('content-range') ?? undefined);
    if (!r.ok || !r.redirected || !mime || (size && media.size && size !== media.size)) return undefined;
    return { ...media, url: r.url, mime, ts: Date.now(), ...(size ? { size } : {}) };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** Whether `m` can be the video that was wanted; its first bytes are compared before it is used. */
const same = (m: MediaItem, wanted: MediaItem) => m.streamKind === 'direct' && m.mime?.toLowerCase() === wanted.mime?.toLowerCase() && (!wanted.size || !m.size || m.size === wanted.size);

export async function freshMedia(w: Wanted, signal: AbortSignal): Promise<MediaItem | undefined> {
  const excluded = (await getState()).settings.excludedSites;
  const usable = (m: MediaItem | undefined): m is MediaItem => !!m && m.url !== w.media.url && same(m, w.media) && allowedMedia(m, [w.page], excluded);
  const open = await api.tabs.query({}).catch(() => []);
  for (const tab of open.filter((t) => t.id !== undefined && !t.incognito && (t.id === w.tabId || t.url === w.page))) {
    const list = visibleMedia(await getTabMedia(tab.id!));
    const hit = w.media.originalUrl ? playingMedia(list, w.media.originalUrl) : list.filter((m) => m.size && m.size === w.media.size && usable(m)).at(-1);
    if (usable(hit)) return hit;
  }
  if (w.media.originalUrl) {
    const hit = await askPlayer(w.media);
    if (usable(hit)) return hit;
  }
  signal.throwIfAborted();
  if (!w.mayOpen || !/^https?:/.test(w.page)) return undefined;
  const hit = await visitPage(w.page, signal, async (v) => v.media).catch((e: Error) => {
    console.debug('[prism] page gave no fresh link:', e.message);
    return undefined;
  });
  return usable(hit) ? hit : undefined;
}
