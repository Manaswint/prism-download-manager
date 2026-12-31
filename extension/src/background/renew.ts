/**
 * New links for downloads of Prism's own: a site signs its links, and they stop working after a
 * while. Their page has a new one, from its open tab or opened again for it.
 */
import { api } from '../shared/api';
import { type MediaItem, qualityFromUrl, qualityHeight, visibleMedia } from '../shared/media';
import type { LinkWanted } from '../shared/protocol';
import { allowedMedia } from './assist';
import { cookieHeaderFor, userAgent } from './context';
import { look } from './fresh';
import { native } from './native';
import { getTabMedia } from './sniffer';
import { getState } from './state';
import { visitPage } from './visit';

const LIMIT_MS = 150_000;

/** Whether the site still sends it, and as which file. */
const check = (m: MediaItem, signal: AbortSignal) => look(m, { url: m.url, ...(m.quality ? { quality: m.quality } : {}) }, signal);

/** The same file: by its size, or by its quality where Prism has no size yet. */
function matches(m: MediaItem, w: LinkWanted): boolean {
  if (w.size) return m.size === w.size;
  const want = qualityHeight(w.quality ?? undefined);
  return !want || qualityHeight(m.quality) === want;
}

export async function newLink(w: LinkWanted, signal: AbortSignal): Promise<string | undefined> {
  if (!URL.canParse(w.page) || !/^https?:$/.test(new URL(w.page).protocol)) return undefined;
  const excluded = (await getState()).settings.excludedSites;
  const usable = (m: MediaItem) => m.streamKind === 'direct' && m.url !== w.url && allowedMedia(m, [w.page], excluded);
  // Its tab may be as old as the link was: only one that still works will do.
  const tabs = await api.tabs.query({}).catch(() => []);
  for (const tab of tabs.filter((t) => t.id !== undefined && !t.incognito && t.url === w.page)) {
    for (const m of visibleMedia(await getTabMedia(tab.id!)).filter((m) => usable(m) && w.size && m.size === w.size).reverse()) {
      if (await check(m, signal)) return m.url;
    }
  }
  return visitPage(w.page, signal, async ({ media, sources }) => {
    if (usable(media) && matches(media, w)) return media.url;
    // It starts with another quality: the wanted one is among those the player lists.
    const want = qualityHeight(w.quality ?? undefined);
    const own = sources.filter((s) => s.url.startsWith('https:') && s.url !== media.originalUrl && s.url !== media.url)
      .map((s) => ({ ...s, quality: s.quality ?? qualityFromUrl(s.url) }));
    own.sort((a, b) => Number(qualityHeight(b.quality) === want) - Number(qualityHeight(a.quality) === want));
    for (const s of own.slice(0, 8)) {
      const m = await look(media, s, signal);
      if (m && usable(m) && matches(m, w)) return m.url;
    }
    return undefined;
  });
}

let line: Promise<void> = Promise.resolve();

/** One page after another: each opens a window. */
export function renewLinks(list: LinkWanted[]): Promise<void> {
  for (const w of list) {
    line = line.then(async () => {
      const url = await newLink(w, AbortSignal.timeout(LIMIT_MS)).catch((e: Error) => {
        console.debug('[prism] no new link:', e.message);
        return undefined;
      });
      await native.request(
        { type: 'browserMedia', action: 'link', downloadId: w.id, ...(url ? { url, cookies: await cookieHeaderFor(url, false), userAgent: userAgent() } : {}) },
        { timeoutMs: 15_000, noLaunch: true },
      );
    }).catch((e: Error) => console.debug('[prism] new link not passed on:', e.message));
  }
  return line;
}
