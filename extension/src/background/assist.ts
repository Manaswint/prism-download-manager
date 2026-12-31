import { native } from './native';
import { NativeError } from '../shared/correlator';
import type { MediaItem } from '../shared/media';
import type { LinkWanted } from '../shared/protocol';
import { isExcluded, locksAccount } from '../shared/rules';

const allowed = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/wav']);

export function eligible(m: MediaItem, page: string, tab: chrome.tabs.Tab | undefined, exclusions: string[]): boolean {
  return tab?.id !== undefined && !tab.incognito && allowedMedia(m, [page, tab.url], exclusions);
}

/** Whether the browser may fetch this media for Prism, wherever its page is now. */
export function allowedMedia(m: MediaItem, pages: Array<string | undefined>, exclusions: string[]): boolean {
  if (m.streamKind === 'direct' && !allowed.has(m.mime?.toLowerCase() ?? '')) return false;
  const sites = [...pages, m.frameUrl, m.url, m.originalUrl];
  if (isExcluded(sites, exclusions) || locksAccount(...sites)) return false;
  const u = new URL(m.url);
  return u.protocol === 'https:' && !u.username && !u.password;
}

export function encode(bytes: Uint8Array): string {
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

/** What tells one file from another: its size and its first bytes. */
const HEAD = 65536;

/** Ends with the signal, so a paused or cancelled download lets go at once. */
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const end = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
    resolve();
  };
  const timer = setTimeout(end, ms);
  signal?.addEventListener('abort', end);
});

const mimeOf = (r: Response) => r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
const challenged = (r: Response) => r.headers.has('cdn-challenge') || r.headers.has('cf-mitigated');

/** The file as the first response described it; the rest of it must still be the same one. */
interface Source {
  url: string;
  mime: string;
  size?: number;
  etag?: string;
  /** Hash of its size and first bytes. */
  print?: string;
}

/** What a paused or interrupted transfer needs to go on. No link: that is asked for again. */
export interface Resume {
  session: string;
  mime: string;
  size: number;
  etag?: string;
  print?: string;
  /** Fetched piece by piece (assist-stream.ts); it has no size or type of its own. */
  stream?: boolean;
}

/** `AbortSignal.reason` of a transfer that stops but goes on later. */
export const PAUSE = 'pause';

/** Stopped, with everything so far safe in Prism. */
export class Interrupted extends Error {
  /** `paused`: in Prism; `away`: Prism was closed; `lost`: the site stopped answering. */
  constructor(message: string, readonly why: 'paused' | 'away' | 'lost' = 'lost') {
    super(message);
  }
}

export interface AssistOptions {
  /** Cancels the transfer and Prism's download with it, unless the reason is `PAUSE`. */
  signal?: AbortSignal;
  /** Bytes Prism has so far. */
  onProgress?: (bytes: number, size?: number) => void;
  /** Nobody is there to confirm the download in Prism. */
  unattended?: boolean;
  /** Bytes per second, 0 for no limit; asked before every block. */
  limit?: () => number;
  /** Another link to the same video, when the one there was is refused. */
  fresh?: () => Promise<MediaItem | undefined>;
  /** A copy in Prism that doesn't play: this one takes its place. */
  replaces?: string;
  /** Throws if this file isn't wanted. */
  onFile?: (print: string) => Promise<void>;
  /** The transfer can be paused and taken up again with this. */
  onResumable?: (resume: Resume) => void;
}

function load(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  // no-store: a whole film doesn't belong in the browser's cache, nor waits for the player's entry in it.
  return fetch(url, { credentials: 'include', redirect: 'error', cache: 'no-store', headers, signal });
}

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** The bytes from `offset` to `end` (the last one if not given), if the site has exactly those of this file. */
async function range(src: Source, offset: number, end?: number): Promise<Reader | undefined> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const r = await load(src.url, { Range: `bytes=${offset}-${end ?? ''}` }, abort.signal);
    const same = r.status === 206 && r.body && !challenged(r) && mimeOf(r) === src.mime && !r.headers.has('content-encoding') &&
      r.headers.get('content-range') === `bytes ${offset}-${end ?? src.size! - 1}/${src.size}` &&
      (!src.etag || r.headers.get('etag') === src.etag);
    if (same) return r.body!.getReader();
    abort.abort();
    return undefined;
  } finally { clearTimeout(timer); }
}

/** Another link may lead to another file: its size, type and first bytes must be the same. */
async function moveTo(next: MediaItem | undefined, src: Source): Promise<boolean> {
  if (!next || !src.print || src.size === undefined || next.mime?.toLowerCase() !== src.mime || (next.size && next.size !== src.size)) return false;
  // Another server may count its versions differently; the bytes decide.
  const moved: Source = { url: next.url, mime: src.mime, size: src.size };
  const reader = await range(moved, 0, Math.min(HEAD, src.size) - 1);
  if (!reader) return false;
  const { head } = await readHead(reader);
  void reader.cancel().catch(() => {});
  if ((await fingerprint(src.size, head)) !== src.print) return false;
  src.url = next.url;
  delete src.etag;
  return true;
}

/** The file from `offset` on: by the same link, or by a fresh one once that is refused. */
async function continueAt(src: Source, offset: number, fresh?: AssistOptions['fresh']): Promise<Reader | undefined> {
  if (src.url) {
    const reader = await range(src, offset);
    if (reader) return reader;
  }
  return fresh && (await moveTo(await fresh(), src)) ? range(src, offset) : undefined;
}

async function read(reader: Reader) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Browser read timed out')), READ_TIMEOUT_MS); });
  try { return await Promise.race([reader.read(), late]); } finally { clearTimeout(timer); }
}

/** At least the first `HEAD` bytes, or the whole file if it is smaller. */
async function readHead(reader: Reader): Promise<{ head: Uint8Array; ended: boolean }> {
  const parts: Uint8Array[] = [];
  let length = 0;
  let ended = false;
  while (length < HEAD && !ended) {
    const r = await read(reader);
    if (r.done) ended = true;
    else {
      parts.push(r.value);
      length += r.value.length;
    }
  }
  const head = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    head.set(p, at);
    at += p.length;
  }
  return { head, ended };
}

async function fingerprint(size: number, head: Uint8Array): Promise<string> {
  const size8 = new TextEncoder().encode(`${size}\n`);
  const first = head.subarray(0, HEAD);
  const all = new Uint8Array(size8.length + first.length);
  all.set(size8);
  all.set(first, size8.length);
  const hash = await crypto.subtle.digest('SHA-256', all);
  return [...new Uint8Array(hash).subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type Action = 'ready' | 'finish' | 'data' | 'abort' | 'result' | 'pause';
const ask = (action: Action, session: string, offset?: number, data?: string) =>
  native.request({ type: 'browserMedia', action, session, offset, data }, { timeoutMs: 18000, noLaunch: true });

/** Which of these paused downloads were started again in Prism, and which of its own need a new link. */
export async function wantedByApp(sessions: string[]): Promise<{ wanted: string[]; links: LinkWanted[] }> {
  const r = await native.request({ type: 'browserMedia', action: 'sync', sessions, links: true }, { timeoutMs: 4000, noLaunch: true });
  return { wanted: Array.isArray(r.wanted) ? r.wanted : [], links: Array.isArray(r.links) ? r.links : [] };
}

/** Why Prism takes no more blocks: paused there, or closed. Undefined for any other trouble. */
async function whyStopped(session: string): Promise<'paused' | 'away' | undefined> {
  for (let i = 0; ; i++) {
    const r = await ask('result', session).catch(() => undefined);
    if (!r) return 'away';
    if (r.state === 'paused') return 'paused';
    // Pausing takes it a moment: what it has is written first.
    if (r.state !== 'working' || i >= 8) return undefined;
    await sleep(250);
  }
}

/** Ends a paused download in Prism. */
export async function dropSession(session: string): Promise<void> {
  await ask('abort', session).catch(() => {});
}

/** Until Prism can take a block; where that block starts. An app without pausing doesn't say. */
async function whenReady(session: string, signal?: AbortSignal): Promise<number> {
  const deadline = Date.now() + 150000;
  for (;;) {
    const r = await ask('ready', session);
    if (r.ready) return r.offset ?? 0;
    signal?.throwIfAborted();
    if (Date.now() > deadline) throw new Error('Prism did not start in time');
    await sleep(500, signal);
  }
}

interface Start {
  reader?: Reader;
  /** Read already, from the beginning. */
  head?: Uint8Array;
  offset: number;
  /** Prism keeps what it has while nothing comes. */
  resumable: boolean;
}

// One acknowledged block at a time bounds memory even when the disk is slow.
async function transfer(from: Start, session: string, src: Source, { signal, onProgress, limit, fresh }: AssistOptions): Promise<void> {
  let reader = from.reader;
  const block = new Uint8Array(BLOCK);
  let filled = 0;
  let sent = from.offset;
  let flushed = Date.now();
  const stop = () => void reader?.cancel().catch(() => {});
  signal?.addEventListener('abort', stop);
  const flush = async () => {
    const size = filled;
    if (size) {
      await ask('data', session, sent, encode(block.subarray(0, size))).catch((e) => {
        refused = true;
        throw e;
      });
    }
    sent += size;
    filled = 0;
    onProgress?.(sent);
    const rate = limit?.() ?? 0;
    // What the block should have taken at the limit, less what it took.
    if (rate > 0) await sleep(Math.max(0, (size / rate) * 1000 - (Date.now() - flushed)), signal);
    flushed = Date.now();
  };
  const take = async (bytes: Uint8Array) => {
    if (src.size !== undefined && sent + filled + bytes.length > src.size) throw new Error('More data than announced');
    for (let i = 0; i < bytes.length;) {
      const part = bytes.subarray(i, i + BLOCK - filled);
      block.set(part, filled);
      filled += part.length;
      i += part.length;
      if (filled === BLOCK) {
        await flush();
        signal?.throwIfAborted();
      }
    }
  };
  // A dropped connection is worth keeping what is there; a wrong file or a failing app is not.
  let worthKeeping = false;
  let refused = false;
  try {
    await whenReady(session, signal);
    flushed = Date.now();
    if (from.head) await take(from.head);
    let failures = 0;
    while (src.size === undefined || sent + filled < src.size) {
      signal?.throwIfAborted();
      let bytes: Uint8Array | undefined;
      try {
        if (!reader) {
          reader = await continueAt(src, sent + filled, fresh);
          if (!reader) throw new Error('The site cannot continue this file');
        }
        const result = await read(reader);
        signal?.throwIfAborted();
        if (result.done) {
          if (src.size === undefined) break;
          throw new Error('The connection ended early');
        }
        bytes = result.value;
      } catch (e) {
        void reader?.cancel().catch(() => {});
        reader = undefined;
        // Without a known size nothing proves that the rest belongs to the same file.
        if (signal?.aborted || src.size === undefined) throw e;
        if (failures >= RETRY_DELAYS_MS.length) {
          worthKeeping = true;
          throw e;
        }
        if (filled) await flush();
        await sleep(RETRY_DELAYS_MS[failures++]!, signal);
        continue;
      }
      failures = 0;
      await take(bytes);
      if (Date.now() - flushed > FLUSH_MS) await flush();
    }
    signal?.throwIfAborted();
    if (filled) await flush();
    if (!sent || (src.size !== undefined && sent !== src.size)) throw new Error('Incomplete file');
    await ask('finish', session, sent);
  } catch (e) {
    if (from.resumable && (signal?.aborted ? signal.reason === PAUSE : worthKeeping)) {
      // Best effort: what isn't passed on is fetched again.
      if (filled) await ask('data', session, sent, encode(block.subarray(0, filled))).then(() => onProgress?.(sent + filled), () => {});
      // Prism shows it as paused, too. One that doesn't know this waits as before.
      await ask('pause', session).catch(() => {});
      throw new Interrupted(signal?.aborted ? '' : (e as Error).message);
    }
    const why = from.resumable && refused && !signal?.aborted ? await whyStopped(session) : undefined;
    if (why) throw new Interrupted('', why);
    console.warn('[prism] browser transfer stopped:', (e as Error).message);
    await dropSession(session);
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

/** The whole file from its start, checked to be the media the page received. */
async function open(m: MediaItem, abort: AbortController): Promise<{ response: Response; mime: string }> {
  const timer = setTimeout(() => abort.abort(), 20000);
  try {
    const response = await load(m.url, {}, abort.signal).catch(() => {
      throw new Error(abort.signal.aborted ? 'The site did not answer in time. Try again.' :
        'The browser could not open the video link. Reload the page, play the video and try again.');
    });
    const mime = mimeOf(response);
    if (response.status !== 200 || !response.body || !mime || !allowed.has(mime) || mime !== m.mime?.toLowerCase() ||
      response.headers.has('content-range') || challenged(response)) {
      throw new Error(refusal(response, mime));
    }
    return { response, mime };
  } finally {
    clearTimeout(timer);
  }
}

// Only called for an explicit menu choice matching a recent media response in this tab.
// Browser credentials stay inside the browser. Do not follow redirects or accept HTML.
export async function assist(m: MediaItem, title: string, pageUrl: string, options: AssistOptions = {}): Promise<{ session: string; done: Promise<void>; size?: number; print?: string }> {
  let abort = new AbortController();
  const cancel = () => abort.abort();
  options.signal?.addEventListener('abort', cancel);
  try {
    const { response, mime } = await open(m, abort).catch(async (e) => {
      abort.abort();
      const next = options.signal?.aborted ? undefined : await options.fresh?.();
      options.signal?.throwIfAborted();
      if (!next || next.url === m.url) throw e;
      m = { ...next, ...(m.size ? { size: m.size } : {}) };
      abort = new AbortController();
      return open(m, abort);
    });
    const length = Number(response.headers.get('content-length'));
    const size = !response.headers.has('content-encoding') && Number.isSafeInteger(length) && length > 0 ? length : undefined;
    if (size && m.size && size !== m.size) throw new Error('The video changed. Reload the page, play it and try again.');
    const reader = response.body!.getReader();
    const { head, ended } = await readHead(reader);
    if (size && ended && head.length < size) throw new Error('The connection ended early. Try again.');
    const print = size ? await fingerprint(size, head) : undefined;
    if (print) await options.onFile?.(print);
    options.signal?.throwIfAborted();
    const reply = await native.request({
      type: 'browserMedia', action: 'begin', title, pageUrl: pageUrl.split('#')[0]!, mime, size, ...(m.quality ? { quality: m.quality } : {}),
      ...(size ? { resumable: true } : {}), ...(options.unattended ? { unattended: true } : {}), ...(options.replaces ? { replaces: options.replaces } : {}),
    }, { timeoutMs: 15000 });
    const session = reply.session;
    if (!session) throw new Error('This Prism version has no Browser assist. Install the custom build.');
    const etag = response.headers.get('etag') ?? undefined;
    const resumable = !!size && reply.resumable === true;
    if (resumable) options.onResumable?.({ session, mime, size, ...(etag ? { etag } : {}), ...(print ? { print } : {}) });
    const done = transfer({ reader, head, offset: 0, resumable }, session, { url: m.url, mime, size, etag, print }, options);
    return { session, done, size, print };
  } catch (e) {
    abort.abort();
    throw e;
  } finally {
    options.signal?.removeEventListener('abort', cancel);
  }
}

/**
 * Goes on with a transfer that was paused, or that ended with the browser. Undefined when Prism
 * no longer has it: it must start over.
 */
export async function resumeAssist(url: string | undefined, resume: Resume, options: AssistOptions = {}): Promise<{ done: Promise<void> } | undefined> {
  const { session, ...file } = resume;
  let offset: number;
  try {
    await native.request({ type: 'browserMedia', action: 'resume', session, mime: file.mime, size: file.size }, { timeoutMs: 18000, noLaunch: true });
  } catch (e) {
    // Refused: an older Prism that never let go of it, or one that doesn't have it any more.
    if (!(e instanceof NativeError) || e.code !== 'browser_media') throw new Interrupted('', 'away');
  }
  try {
    offset = await whenReady(session, options.signal);
  } catch (e) {
    if (options.signal?.aborted) throw e;
    // Its last block may have arrived just before the browser closed.
    const state = (await ask('result', session).catch(() => {
      throw new Interrupted('', 'away');
    })).state;
    return state === 'saved' || state === 'working' ? { done: Promise.resolve() } : undefined;
  }
  options.onProgress?.(offset);
  return { done: transfer({ offset, resumable: true }, session, { ...file, url: url ?? '' }, options) };
}

export interface Problem {
  error: string;
  /** It doesn't play, and Prism is set to fetch such videos again. */
  again: boolean;
}

/** After the last block: undefined once the file is saved and plays, else what is wrong with it. */
export async function savedProblem(session: string): Promise<Problem | undefined> {
  for (let wait = 500; ; wait = Math.min(wait * 1.5, 10000)) {
    const r = await ask('result', session).catch(() => undefined);
    if (r?.state === 'working') {
      await sleep(wait);
      continue;
    }
    // An app that can't tell: as before, its own list shows how it ended.
    return r?.state === 'failed' ? { error: r.error ?? 'Prism could not save the file', again: r.damaged === true && r.repair === true } : undefined;
  }
}
