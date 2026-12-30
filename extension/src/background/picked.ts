/** Before a batch starts: which of the picked videos are here already, and whether the rest fit. */
import { totalSize } from '../shared/media';
import type { PickedPage, SpaceCheck } from '../shared/messages';
import { isPublicHttps } from './assist-stream';
import { savedPages } from './memory';
import { native } from './native';

export async function ownedPages(urls: unknown): Promise<boolean[]> {
  const list = (Array.isArray(urls) ? urls : []).slice(0, 300).filter((u): u is string => typeof u === 'string');
  const [here, app] = await Promise.all([
    savedPages(list),
    native.request({ type: 'have', urls: list }, { timeoutMs: 4000, noLaunch: true }).then((r) => r.have ?? [], () => [] as boolean[]),
  ]);
  return list.map((_, i) => here[i] === true || app[i] === true);
}

const TOGETHER = 6;
const DEADLINE_MS = 9000;
const MAX_PAGE = 3_000_000;
/** Below this much left the computer itself gets into trouble. */
const SPARE = 1_000_000_000;

/** The addresses of video files a page names in its source, the player's own first. */
export function videoFiles(html: string, page: string): string[] {
  const found: string[] = [];
  const add = (raw: string | undefined) => {
    const text = raw?.replace(/&amp;/g, '&').replace(/\\\//g, '/');
    if (!text || !URL.canParse(text, page)) return;
    const url = new URL(text, page).href;
    if (isPublicHttps(url) && !found.includes(url)) found.push(url);
  };
  for (const m of html.matchAll(/<(?:video|source)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/<meta\b[^>]*?(?:property|name)\s*=\s*["']og:video(?::secure_url|:url)?["'][^>]*?content\s*=\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/["'](https?:[^"'\s<>]+?\.mp4(?:\?[^"'\s<>]*)?)["']/gi)) add(m[1]);
  return found;
}

async function sizeOf(page: string, signal: AbortSignal): Promise<number | undefined> {
  const r = await fetch(page, { credentials: 'include', signal });
  if (!r.ok || !r.headers.get('content-type')?.includes('html') || Number(r.headers.get('content-length')) > MAX_PAGE) return undefined;
  for (const url of videoFiles((await r.text()).slice(0, MAX_PAGE), page).slice(0, 2)) {
    const v = await fetch(url, { credentials: 'include', headers: { Range: 'bytes=0-0' }, cache: 'no-store', signal }).catch(() => undefined);
    void v?.body?.cancel().catch(() => {});
    if (!v?.ok || !v.headers.get('content-type')?.startsWith('video/')) continue;
    const size = totalSize(v.status, v.headers.get('content-length') ?? undefined, v.headers.get('content-range') ?? undefined);
    if (size) return size;
  }
  return undefined;
}

/** What doesn't fit; undefined when it does, or when too little is known. */
export async function spaceMissing(pages: PickedPage[]): Promise<SpaceCheck | undefined> {
  if (pages.length < 2) return undefined;
  const free = await native.request({ type: 'freeSpace' }, { timeoutMs: 4000, noLaunch: true }).then((r) => r.free, () => undefined);
  if (typeof free !== 'number') return undefined;
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const queue = [...pages];
  const sizes: number[] = [];
  await Promise.all(Array.from({ length: TOGETHER }, async () => {
    for (let p = queue.shift(); p && !signal.aborted; p = queue.shift()) {
      const size = await sizeOf(p.url, signal).catch(() => undefined);
      if (size) sizes.push(size);
    }
  }));
  if (!sizes.length) return undefined;
  const sum = sizes.reduce((a, b) => a + b, 0);
  // The others are about as big; from one or two that would be a guess.
  const need = sizes.length >= 3 ? Math.round((sum / sizes.length) * pages.length) : sum;
  return need > free - SPARE ? { need, free, read: sizes.length } : undefined;
}
