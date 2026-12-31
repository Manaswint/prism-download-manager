/**
 * New links for downloads of Prism's own: a site signs its links, and they stop working after a
 * while. Their page has a new one, from its open tab or opened again for it.
 */
import { api } from '../shared/api';
import { type MediaItem, mediaKey, qualityFromUrl, qualityHeight, visibleMedia } from '../shared/media';
import { type PageFile, likelyFirst, pageFiles } from '../shared/page-files';
import type { LinkWanted } from '../shared/protocol';
import { allowedMedia } from './assist';
import { isPublicHttps } from './assist-stream';
import { cookieHeaderFor, userAgent } from './context';
import { look } from './fresh';
import { native } from './native';
import { getTabMedia } from './sniffer';
import { getState } from './state';
import { visitPage } from './visit';

const LIMIT_MS = 150_000;
const MAX_PAGE = 8_000_000;
const MAX_LOOKS = 8;
const RULE = 2;

/** The same file: by its size, or by its quality where Prism has no size yet. */
function matches(m: MediaItem, w: LinkWanted): boolean {
  if (w.size) return m.size === w.size;
  const want = qualityHeight(w.quality ?? undefined);
  return !want || qualityHeight(m.quality) === want;
}

/** Sites check which page asks for a file; from here the browser would name none. */
async function askingAs<T>(page: string, run: () => Promise<T>): Promise<T> {
  const site = new URL(page).hostname.split('.').slice(-2).join('.');
  const rules = api.declarativeNetRequest;
  const rule = {
    id: RULE,
    priority: 2,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'referer', operation: 'set', value: page }] },
    condition: { initiatorDomains: [api.runtime.id], requestDomains: [site], tabIds: [-1], resourceTypes: ['xmlhttprequest'] },
  } as unknown as chrome.declarativeNetRequest.Rule;
  await rules?.updateSessionRules({ removeRuleIds: [RULE], addRules: [rule] }).catch(() => {});
  try {
    return await run();
  } finally {
    await rules?.updateSessionRules({ removeRuleIds: [RULE] }).catch(() => {});
  }
}

/** The page as its script would find it, without opening it. */
async function readPage(page: string, signal: AbortSignal): Promise<PageFile[]> {
  try {
    const r = await fetch(page, { credentials: 'include', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
    if (!r.ok || !/html/i.test(r.headers.get('content-type') ?? '') || Number(r.headers.get('content-length')) > MAX_PAGE) return [];
    return pageFiles(await r.text(), r.url || page);
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

export async function newLink(w: LinkWanted, signal: AbortSignal): Promise<string> {
  if (!URL.canParse(w.page) || !/^https?:$/.test(new URL(w.page).protocol)) throw new Error('its address is not a web page');
  const excluded = (await getState()).settings.excludedSites;
  const usable = (m: MediaItem) => m.streamKind === 'direct' && m.url !== w.url && allowedMedia(m, [w.page], excluded);
  const seen: string[] = [];
  const blank = { key: '', url: '', kind: 'direct', streamKind: 'direct', name: '', ts: 0 } as unknown as MediaItem;
  let looks = 0;
  /** Asks the site for each until one is the file. */
  const pick = async (files: PageFile[], like = blank): Promise<string | undefined> => {
    for (const f of likelyFirst(files.filter((f) => isPublicHttps(f.url)), w.quality)) {
      if (looks++ >= MAX_LOOKS) break;
      const m = await look({ ...like, key: mediaKey(f.url) }, f, signal);
      signal.throwIfAborted();
      if (m && usable(m) && matches(m, w)) return m.url;
      seen.push(`${f.quality ?? '?'}${m ? (m.size === undefined ? '' : ` with ${m.size} bytes`) : ' refused'}`);
    }
    return undefined;
  };
  // Its tab may be as old as the link was: only one that still works will do.
  const tabs = await api.tabs.query({}).catch(() => []);
  for (const tab of tabs.filter((t) => t.id !== undefined && !t.incognito && t.url === w.page)) {
    for (const m of visibleMedia(await getTabMedia(tab.id!)).filter((m) => usable(m) && w.size && m.size === w.size).reverse()) {
      if (await look(m, { url: m.url, ...(m.quality ? { quality: m.quality } : {}) }, signal)) return m.url;
    }
  }
  const read = await askingAs(w.page, async () => pick(await readPage(w.page, signal)));
  if (read) return read;
  looks = 0;
  const visited = await visitPage(w.page, signal, async ({ media, sources, tab }) => {
    if (usable(media) && matches(media, w)) return media.url;
    // It starts with another quality: the wanted one is among those the page has.
    const listed = ((await api.tabs.sendMessage(tab.id!, { kind: 'pageFiles' }, { frameId: 0 }).catch(() => [])) ?? []) as PageFile[];
    const own = sources.map((s) => ({ url: s.url, quality: s.quality ?? qualityFromUrl(s.url) })).map(({ url, quality }) => ({ url, ...(quality ? { quality } : {}) }));
    const files = [...own, ...listed].filter((f) => f.url !== media.originalUrl && f.url !== media.url);
    if (!files.length) seen.push(`${media.quality ?? '?'} only`);
    return askingAs(w.page, () => pick(files, media));
  });
  if (visited) return visited;
  throw new Error(`no file of the same size (${[...new Set(seen)].join(', ')})`);
}

let line: Promise<void> = Promise.resolve();
/** Asked for and not answered yet; the same download may be asked about again meanwhile. */
const open = new Map<string, LinkWanted>();

/** One page after another. */
export function renewLinks(list: LinkWanted[]): Promise<void> {
  for (const w of list) {
    const known = open.has(w.id);
    open.set(w.id, w);
    if (known) continue;
    line = line.then(async () => {
      const found = await newLink(w, AbortSignal.timeout(LIMIT_MS)).then((url) => ({ url }), (e: Error) => {
        console.debug('[prism] no new link:', e.message);
        return { why: e.message.replace(/\.$/, '') };
      });
      const n = open.get(w.id)?.n;
      open.delete(w.id);
      await native.request(
        { type: 'browserMedia', action: 'link', downloadId: w.id, ...(n === undefined ? {} : { n }), ...found, ...('url' in found ? { cookies: await cookieHeaderFor(found.url, false), userAgent: userAgent() } : {}) },
        { timeoutMs: 15_000, noLaunch: true },
      );
    }).catch((e: Error) => {
      open.delete(w.id);
      console.debug('[prism] new link not passed on:', e.message);
    });
  }
  return line;
}
