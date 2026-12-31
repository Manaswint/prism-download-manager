/** Another link to a video whose link was refused: from its open page, its player, or the page opened again. */
import { api } from '../shared/api';
import { type ElementSource, type MediaItem, mediaKey, qualityFromUrl, qualityHeight, totalSize, visibleMedia } from '../shared/media';
import { preferredOption } from '../shared/quality';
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
const same = (m: MediaItem, wanted: MediaItem) => m.streamKind === wanted.streamKind && m.streamKind !== 'direct' ? true : m.streamKind === 'direct' && wanted.streamKind === 'direct' && m.mime?.toLowerCase() === wanted.mime?.toLowerCase() && (!wanted.size || !m.size || m.size === wanted.size);

/** What the site has at one of the player's own addresses; undefined when it isn't such a video. */
export async function look(playing: MediaItem, source: Pick<ElementSource, 'url' | 'quality'>, signal: AbortSignal): Promise<MediaItem | undefined> {
  try {
    const r = await fetch(source.url, { credentials: 'include', cache: 'no-store', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
    void r.body?.cancel().catch(() => {});
    const mime = r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const size = totalSize(r.status, r.headers.get('content-length') ?? undefined, r.headers.get('content-range') ?? undefined);
    if (!r.ok || !r.url.startsWith('https:') || !mime?.startsWith('video/')) return undefined;
    const { size: _, ...rest } = playing;
    return { ...rest, url: r.url, key: mediaKey(r.url), mime, ts: Date.now(), ...(source.quality ? { quality: source.quality } : {}), ...(size ? { size } : {}), ...(r.url !== source.url ? { originalUrl: source.url } : {}) };
  } catch {
    return undefined;
  }
}

/** The quality wanted for one click, where the page's player lists it; else what it plays. */
export async function preferredMedia(playing: MediaItem, sources: ElementSource[], preferred: number, signal: AbortSignal): Promise<MediaItem> {
  if (!preferred || playing.streamKind !== 'direct') return playing;
  const own = sources.map((s) => ({ ...s, quality: s.quality ?? qualityFromUrl(s.url) })).filter((s) => s.url.startsWith('https:') && qualityHeight(s.quality));
  const options = own.map((s, i) => ({ id: String(i), label: s.quality!, group: 'element' as const }));
  const pick = own[Number(preferredOption(options, preferred)?.id ?? -1)];
  const now = qualityHeight(playing.quality ?? own.find((s) => s.url === playing.originalUrl || s.url === playing.url)?.quality);
  if (!pick || qualityHeight(pick.quality) === now) return playing;
  return (await look(playing, pick, signal)) ?? playing;
}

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
