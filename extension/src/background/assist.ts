import { native } from './native';
import type { MediaItem } from '../shared/media';
import { isExcluded, locksAccount } from '../shared/rules';

const allowed = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/wav']);

export function eligible(m: MediaItem, page: string, tab: chrome.tabs.Tab | undefined, exclusions: string[]): boolean {
  if (tab?.id === undefined || tab.incognito || m.streamKind !== 'direct' || !allowed.has(m.mime?.toLowerCase() ?? '')) return false;
  const sites = [page, tab.url, m.frameUrl, m.url, m.originalUrl];
  if (isExcluded(sites, exclusions) || locksAccount(...sites)) return false;
  const u = new URL(m.url);
  return u.protocol === 'https:' && !u.username && !u.password;
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

/** Bytes per message: base64 and JSON included, well inside what the app takes at once. */
const BLOCK = 196608;
/** A slow site's bytes are passed on at least this often: the app ends a silent transfer after 90 s. */
const FLUSH_MS = 5000;
const READ_TIMEOUT_MS = 30000;
/** Waits before asking again for the rest of a file; the count starts over once bytes arrive. */
const RETRY_DELAYS_MS = [500, 2000, 5000, 10000];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const mimeOf = (r: Response) => r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
const challenged = (r: Response) => r.headers.has('cdn-challenge') || r.headers.has('cf-mitigated');

/** The file as the first response described it; the rest of it must still be the same one. */
interface Source {
  url: string;
  mime: string;
  size?: number;
  etag?: string;
}

function load(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  // no-store: a whole film doesn't belong in the browser's cache, nor waits for the player's entry in it.
  return fetch(url, { credentials: 'include', redirect: 'error', cache: 'no-store', headers, signal });
}

/** The file from `offset` on, or undefined if the site can't continue exactly there. */
async function continueAt(src: Source, offset: number): Promise<ReadableStreamDefaultReader<Uint8Array> | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const r = await load(src.url, { Range: `bytes=${offset}-` }, abort.signal);
    const same = r.status === 206 && r.body && !challenged(r) && mimeOf(r) === src.mime && !r.headers.has('content-encoding') &&
      r.headers.get('content-range') === `bytes ${offset}-${src.size! - 1}/${src.size}` &&
      (!src.etag || r.headers.get('etag') === src.etag);
    if (same) return r.body!.getReader();
    abort.abort();
    return undefined;
  } finally { clearTimeout(timer); }
}

async function read(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Browser read timed out')), READ_TIMEOUT_MS); });
  try { return await Promise.race([reader.read(), late]); } finally { clearTimeout(timer); }
}

export interface AssistOptions {
  /** Cancels the transfer; Prism ends the download. */
  signal?: AbortSignal;
  /** Bytes Prism has so far. */
  onProgress?: (bytes: number) => void;
}

// One acknowledged block at a time bounds memory even when the disk is slow.
async function transfer(first: ReadableStreamDefaultReader<Uint8Array>, session: string, src: Source, { signal, onProgress }: AssistOptions): Promise<void> {
  const request = (action: 'ready' | 'finish' | 'data' | 'abort', offset?: number, data?: string) =>
    native.request({ type: 'browserMedia', action, session, offset, data }, { timeoutMs: 18000, noLaunch: true });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = first;
  const block = new Uint8Array(BLOCK);
  let filled = 0;
  let sent = 0;
  let flushed = Date.now();
  const stop = () => void reader?.cancel().catch(() => {});
  signal?.addEventListener('abort', stop);
  const flush = async () => {
    if (filled) await request('data', sent, encode(block.subarray(0, filled)));
    sent += filled;
    filled = 0;
    onProgress?.(sent);
    flushed = Date.now();
  };
  try {
    const deadline = Date.now() + 150000;
    while (!(await request('ready')).ready) {
      signal?.throwIfAborted();
      if (Date.now() > deadline) throw new Error('Prism did not start in time');
      await sleep(500);
    }
    flushed = Date.now();
    let failures = 0;
    for (;;) {
      signal?.throwIfAborted();
      let bytes: Uint8Array | undefined;
      try {
        if (!reader) {
          reader = await continueAt(src, sent + filled);
          if (!reader) throw new Error('The site cannot continue this file');
        }
        const result = await read(reader);
        signal?.throwIfAborted();
        if (result.done) {
          if (src.size === undefined || sent + filled >= src.size) break;
          throw new Error('The connection ended early');
        }
        bytes = result.value;
      } catch (e) {
        void reader?.cancel().catch(() => {});
        reader = undefined;
        // Without a known size nothing proves that the rest belongs to the same file.
        if (signal?.aborted || src.size === undefined || failures >= RETRY_DELAYS_MS.length) throw e;
        if (filled) await flush();
        await sleep(RETRY_DELAYS_MS[failures++]!);
        continue;
      }
      failures = 0;
      if (src.size !== undefined && sent + filled + bytes.length > src.size) throw new Error('More data than announced');
      for (let i = 0; i < bytes.length;) {
        const part = bytes.subarray(i, i + BLOCK - filled);
        block.set(part, filled);
        filled += part.length;
        i += part.length;
        if (filled === BLOCK) await flush();
      }
      if (Date.now() - flushed > FLUSH_MS) await flush();
    }
    await flush();
    if (!sent || (src.size !== undefined && sent !== src.size)) throw new Error('Incomplete file');
    await request('finish', sent);
  } catch (e) {
    console.warn('[prism] browser transfer stopped:', (e as Error).message);
    await request('abort').catch(() => {});
    throw e;
  } finally {
    signal?.removeEventListener('abort', stop);
    await reader?.cancel().catch(() => {});
  }
}

/** Why the browser itself got no file, in words that say what to do. */
function refusal(r: Response, mime: string | undefined): string {
  if (challenged(r)) return 'The site wants to check your browser first. Reload the page, pass the check, play the video and try again.';
  if (r.status === 401 || r.status === 403 || r.status === 404 || r.status === 410) {
    return `The video link expired or the site refused it (HTTP ${r.status}). Reload the page, play the video and try again.`;
  }
  if (r.status === 429) return 'The site is limiting requests (HTTP 429). Wait a few minutes and try again.';
  if (r.status !== 200) return `The site did not send the whole file (HTTP ${r.status}). Try again in a moment.`;
  if (!mime || !allowed.has(mime)) return 'The site sent a web page instead of the video. Reload the page, play the video and try again.';
  return 'The site did not send a complete video file. Reload the page and try again.';
}

// Only called for an explicit menu choice matching a recent media response in this tab.
// Browser credentials stay inside the browser. Do not follow redirects or accept HTML.
export async function assist(m: MediaItem, title: string, pageUrl: string, options: AssistOptions = {}): Promise<{ done: Promise<void>; size?: number }> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  options.signal?.addEventListener('abort', cancel);
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await load(m.url, {}, abort.signal).catch(() => {
      throw new Error(abort.signal.aborted ? 'The site did not answer in time. Try again.' :
        'The browser could not open the video link. Reload the page, play the video and try again.');
    });
    clearTimeout(timer);
    const mime = mimeOf(response);
    if (response.status !== 200 || !response.body || !mime || !allowed.has(mime) || mime !== m.mime?.toLowerCase() ||
      response.headers.has('content-range') || challenged(response)) {
      throw new Error(refusal(response, mime));
    }
    const length = Number(response.headers.get('content-length'));
    const size = !response.headers.has('content-encoding') && Number.isSafeInteger(length) && length > 0 ? length : undefined;
    if (size && m.size && size !== m.size) throw new Error('The video changed. Reload the page, play it and try again.');
    const reply = await native.request({ type: 'browserMedia', action: 'begin', title, pageUrl: new URL(pageUrl).origin, mime, size }, { timeoutMs: 15000 });
    if (!reply.session) throw new Error('This Prism version has no Browser assist. Install the custom build.');
    const done = transfer(response.body.getReader(), reply.session, { url: m.url, mime, size, etag: response.headers.get('etag') ?? undefined }, options);
    return { done, size };
  } catch (e) {
    abort.abort();
    throw e;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}
