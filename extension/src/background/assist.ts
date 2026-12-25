import { native } from './native';
import type { MediaItem } from '../shared/media';
import { isExcluded, locksAccount } from '../shared/rules';

const allowed = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/wav']);

export function eligible(m: MediaItem, page: string, tab: chrome.tabs.Tab | undefined, exclusions: string[]): boolean {
  if (tab?.id === undefined || tab.incognito || m.streamKind !== 'direct' || !allowed.has(m.mime?.toLowerCase() ?? '')) return false;
  const sites = [page, tab.url, m.frameUrl, m.url];
  if (isExcluded(sites, exclusions) || locksAccount(...sites)) return false;
  const u = new URL(m.url);
  return u.protocol === 'https:' && !u.username && !u.password;
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

const READ_TIMEOUT_MS = 60000;
/** Waits before asking again for the rest of a file; the count starts over once bytes arrive. */
const RETRY_DELAYS_MS = [500, 2000, 5000, 10000];

const mimeOf = (r: Response) => r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
const challenged = (r: Response) => r.headers.has('cdn-challenge') || r.headers.has('cf-mitigated');

/** The file as the first response described it; the rest of it must still be the same one. */
interface Source {
  url: string;
  mime: string;
  size?: number;
  etag?: string;
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** The bytes from `offset` on, if the site has exactly those of this file. */
async function continueAt(src: Source, offset: number): Promise<Reader | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const r = await fetch(src.url, { credentials: 'include', redirect: 'error', headers: { Range: `bytes=${offset}-` }, signal: abort.signal });
    const same = r.status === 206 && r.body && !challenged(r) && mimeOf(r) === src.mime && !r.headers.has('content-encoding') &&
      r.headers.get('content-range') === `bytes ${offset}-${src.size! - 1}/${src.size}` && r.headers.get('etag') === (src.etag ?? null);
    if (same) return r.body!.getReader();
    abort.abort();
    return undefined;
  } finally { clearTimeout(timer); }
}

async function read(reader: Reader) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Browser read timed out')), READ_TIMEOUT_MS); });
  try { return await Promise.race([reader.read(), late]); } finally { clearTimeout(timer); }
}

// One acknowledged block at a time bounds memory even when the disk is slow.
async function transfer(first: Reader, session: string, src: Source): Promise<void> {
  let reader: Reader | undefined = first;
  const request = (action: 'ready' | 'finish' | 'data' | 'abort', offset?: number, data?: string) =>
    native.request({ type: 'browserMedia', action, session, offset, data }, { timeoutMs: 18000, noLaunch: true });
  try {
    const deadline = Date.now() + 150000;
    while (!(await request('ready')).ready) {
      if (Date.now() > deadline) throw new Error('Prism did not start in time');
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    let offset = 0;
    let failures = 0;
    while (src.size === undefined || offset < src.size) {
      let bytes: Uint8Array;
      try {
        reader ??= await continueAt(src, offset);
        if (!reader) throw new Error('The site cannot continue this file');
        const result = await read(reader);
        if (result.done) {
          if (src.size === undefined) break;
          throw new Error('The connection ended early');
        }
        bytes = result.value;
      } catch (e) {
        void reader?.cancel().catch(() => {});
        reader = undefined;
        // Without a known size nothing proves that the rest belongs to the same file.
        if (src.size === undefined || failures >= RETRY_DELAYS_MS.length) throw e;
        const delay = RETRY_DELAYS_MS[failures++]!;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      failures = 0;
      if (src.size !== undefined && offset + bytes.length > src.size) throw new Error('More data than announced');
      for (let i = 0; i < bytes.length; i += 196608) {
        const part = bytes.subarray(i, i + 196608);
        await request('data', offset, encode(part));
        offset += part.length;
      }
    }
    if (!offset) throw new Error('Incomplete file');
    await request('finish', offset);
  } catch {
    await request('abort').catch(() => {});
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

// Only called for an explicit menu choice matching a recent media response in this tab.
// Browser credentials stay inside the browser. Do not follow redirects or accept HTML.
export async function assist(m: MediaItem, title: string, pageUrl: string): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await fetch(m.url, { credentials: 'include', redirect: 'error', signal: abort.signal });
    clearTimeout(timer);
    const mime = mimeOf(response);
    if (response.status !== 200 || !response.body || !mime || !allowed.has(mime) || mime !== m.mime?.toLowerCase() ||
      response.headers.has('content-range') || challenged(response)) {
      throw new Error('Browser did not receive a complete media response (HTTP ' + response.status + ')');
    }
    const length = Number(response.headers.get('content-length'));
    const size = !response.headers.has('content-encoding') && Number.isSafeInteger(length) && length > 0 ? length : undefined;
    if (size && m.size && size !== m.size) throw new Error('Media changed. Reload the player.');
    const reply = await native.request({ type: 'browserMedia', action: 'begin', title, pageUrl: new URL(pageUrl).origin, mime, size }, { timeoutMs: 15000 });
    if (!reply.session) throw new Error('Install Prism with Browser assist');
    const etag = response.headers.get('etag');
    void transfer(response.body.getReader(), reply.session, { url: m.url, mime, ...(size ? { size } : {}), ...(etag ? { etag } : {}) });
  } catch (e) {
    abort.abort();
    throw e;
  } finally { clearTimeout(timer); }
}
