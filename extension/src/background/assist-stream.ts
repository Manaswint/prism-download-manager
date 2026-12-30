/**
 * Streams (HLS, DASH) that only the browser can open. Prism reads the playlists and puts the video
 * together; the requests for it are made here, with the browser's own session.
 */
import { api } from '../shared/api';
import { NativeError } from '../shared/correlator';
import type { MediaItem } from '../shared/media';
import type { StreamWork } from '../shared/protocol';
import { type AssistOptions, Interrupted, PAUSE, type Resume, dropSession, encode } from './assist';
import { native } from './native';

const BLOCK = 196608;
const READ_TIMEOUT_MS = 30_000;
const PIECE_TIMEOUT_MS = 20_000;
/** A link that ran out, as opposed to a piece that failed on its way. */
const REFUSED = new Set([401, 403, 404, 410]);

/** Never a device in the user's own network, whatever a playlist says. */
export function isPublicHttps(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (u.protocol !== 'https:' || u.username || u.password || !host.includes('.') || host.startsWith('[')) return false;
  if (/(?:^|\.)(?:localhost|local|lan|internal|home|home\.arpa)$/.test(host)) return false;
  if (!/^\d+(?:\.\d+){3}$/.test(host)) return true;
  const [a, b] = host.split('.').map(Number) as [number, number];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168));
}

// ---- the page the requests come from ------------------------------------------------------

const RULE = 1;

/** Sites check which page asks; from here the browser would name none. */
async function askAs(headers: Record<string, string> | undefined, page: string): Promise<void> {
  const own = new URL(page).origin;
  const requestHeaders = [
    { header: 'referer', operation: 'set', value: headers?.Referer ?? `${own}/` },
    ...(headers?.Origin ? [{ header: 'origin', operation: 'set', value: headers.Origin }] : []),
  ];
  const rule = {
    id: RULE,
    action: { type: 'modifyHeaders', requestHeaders },
    condition: { initiatorDomains: [api.runtime.id], tabIds: [-1], resourceTypes: ['xmlhttprequest'] },
  } as unknown as chrome.declarativeNetRequest.Rule;
  await api.declarativeNetRequest?.updateSessionRules({ removeRuleIds: [RULE], addRules: [rule] })
    .catch((e: Error) => console.debug('[prism] no referrer for the stream:', e.message));
}

const askAsBefore = () => void api.declarativeNetRequest?.updateSessionRules({ removeRuleIds: [RULE] }).catch(() => {});

// ---- the requests -------------------------------------------------------------------------

interface Serving {
  session: string;
  options: AssistOptions;
  /** Ends every request. */
  stop: AbortController;
  /** The site refused a piece: its link has run out. */
  refused?: number;
  /** When the next block may leave, for the speed limit. */
  next: number;
}

type Answer = { status?: number; url?: string; contentRange?: string; length?: number; data?: string; end?: boolean; error?: string };

const answer = (s: Serving, n: number, a: Answer) =>
  native.request({ type: 'browserMedia', action: 'answer', session: s.session, n, ...a }, { timeoutMs: 20_000, noLaunch: true });

async function atLimit(s: Serving, bytes: number): Promise<void> {
  const rate = s.options.limit?.() ?? 0;
  if (rate <= 0) return;
  const now = Date.now();
  s.next = Math.max(s.next, now) + (bytes / rate) * 1000;
  await new Promise((r) => setTimeout(r, Math.min(s.next - now, 15_000)));
}

async function fetchPiece(s: Serving, w: StreamWork): Promise<void> {
  if (!isPublicHttps(w.url)) throw new Error('This address is not allowed');
  const abort = new AbortController();
  const stop = () => abort.abort();
  s.stop.signal.addEventListener('abort', stop);
  let timer = setTimeout(stop, PIECE_TIMEOUT_MS);
  try {
    const r = await fetch(w.url, {
      credentials: w.cookies ? 'include' : 'omit', cache: 'no-store', signal: abort.signal,
      headers: w.range ? { Range: `bytes=${w.range[0]}-${w.range[1]}` } : {},
    });
    if (!isPublicHttps(r.url || w.url)) throw new Error('This address is not allowed');
    if (REFUSED.has(r.status)) s.refused = r.status;
    const length = Number(r.headers.get('content-length'));
    let head: Answer = {
      status: r.status, url: r.url || w.url,
      ...(r.headers.get('content-range') ? { contentRange: r.headers.get('content-range')! } : {}),
      ...(length > 0 && !r.headers.has('content-encoding') ? { length } : {}),
    };
    if (!r.ok || !r.body) {
      delete head.length;
      await answer(s, w.n, { ...head, end: true });
      return;
    }
    const reader = r.body.getReader();
    const block = new Uint8Array(BLOCK);
    let filled = 0;
    const flush = async (end: boolean) => {
      const reply = await answer(s, w.n, { ...head, ...(filled ? { data: encode(block.subarray(0, filled)) } : {}), ...(end ? { end } : {}) });
      const sent = filled;
      head = {};
      filled = 0;
      if (reply.wanted === false && !end) throw new Error('Not wanted any more');
      await atLimit(s, sent);
    };
    for (;;) {
      clearTimeout(timer);
      timer = setTimeout(stop, READ_TIMEOUT_MS);
      const { done, value } = await reader.read();
      clearTimeout(timer);
      if (done) break;
      for (let i = 0; i < value.length;) {
        const part = value.subarray(i, i + BLOCK - filled);
        block.set(part, filled);
        filled += part.length;
        i += part.length;
        if (filled === BLOCK) await flush(false);
      }
    }
    await flush(true);
  } finally {
    clearTimeout(timer);
    s.stop.signal.removeEventListener('abort', stop);
    abort.abort();
  }
}

/** Makes the requests Prism asks for until the download ends or stops. */
async function serve(session: string, media: MediaItem | undefined, page: string, options: AssistOptions): Promise<void> {
  const { signal, onProgress } = options;
  const s: Serving = { session, options, stop: new AbortController(), next: 0 };
  let wake = () => {};
  signal?.addEventListener('abort', () => wake());
  let running = 0;
  let lost = 0;
  try {
    await askAs(media?.headers, page);
    for (;;) {
      if (signal?.aborted) {
        if (signal.reason !== PAUSE) {
          await dropSession(session);
          signal.throwIfAborted();
        }
        await native.request({ type: 'browserMedia', action: 'pause', session }, { timeoutMs: 18_000, noLaunch: true }).catch(() => {});
        throw new Interrupted('');
      }
      const r = await native.request({ type: 'browserMedia', action: 'work', session }, { timeoutMs: 8000, noLaunch: true }).catch(() => undefined);
      if (!r) {
        // Prism was closed: a second look tells it from a hiccup.
        if (++lost > 2) throw new Interrupted('', 'away');
      } else {
        lost = 0;
        if (r.downloaded !== undefined) onProgress?.(r.downloaded, r.size ?? undefined);
        if (r.state === 'saved') return;
        if (r.state === 'gone') throw new Error('The download was closed in Prism.');
        if (r.state === 'paused') throw new Interrupted('', 'paused');
        if (r.state === 'failed') {
          // With a link that ran out only a new one helps; else it goes on where it stopped.
          if (s.refused) throw new Error(`The video link expired or the site refused it (HTTP ${s.refused}). Reload the page, play the video and try again.`);
          throw new Interrupted(r.error ?? 'Prism could not save the stream');
        }
        for (const w of r.work ?? []) {
          running++;
          void fetchPiece(s, w)
            .catch((e: Error) => (s.stop.signal.aborted ? undefined : answer(s, w.n, { error: e.message }).then(() => {}, () => {})))
            .finally(() => {
              running--;
              wake();
            });
        }
      }
      // Until a piece is through: then Prism wants the next one.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, running ? 1000 : 250);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        if (signal?.aborted) wake();
      });
    }
  } finally {
    s.stop.abort();
    askAsBefore();
  }
}

export interface StreamChoice {
  /** The quality picked from the menu. */
  variantIndex?: number;
  /** Else the most lines wanted; 0 = the best. */
  maxHeight?: number;
  quality?: string;
}

/** Starts a stream's download in Prism and fetches it for it. */
export async function assistStream(m: MediaItem, title: string, page: string, choice: StreamChoice, options: AssistOptions & { replaces?: string } = {}): Promise<{ session: string; done: Promise<void> }> {
  const reply = await native.request({
    type: 'browserMedia', action: 'stream', url: m.url, kind: m.streamKind, title, pageUrl: page, ...choice,
    ...(options.unattended ? { unattended: true } : {}), ...(options.replaces ? { replaces: options.replaces } : {}),
  }, { timeoutMs: 15_000 });
  const session = reply.session;
  if (!session) throw new Error('This Prism version can’t download streams through the browser. Install the custom build.');
  options.onResumable?.({ session, mime: '', size: 0, stream: true });
  return { session, done: serve(session, m, page, options) };
}

/** Goes on with a stream; Prism still has its pieces and its address. Undefined: it must start over. */
export async function resumeStream(resume: Resume, media: MediaItem | undefined, page: string, options: AssistOptions = {}): Promise<{ done: Promise<void> } | undefined> {
  try {
    await native.request({ type: 'browserMedia', action: 'resume', session: resume.session }, { timeoutMs: 18_000, noLaunch: true });
  } catch (e) {
    if (e instanceof NativeError && e.code === 'browser_media') return undefined;
    throw new Interrupted('', 'away');
  }
  return { done: serve(resume.session, media, page, options) };
}
