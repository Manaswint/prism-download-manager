import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '../src/shared/media';

/** A stand-in for Prism: sessions with their bytes, as the app keeps them. */
const app = vi.hoisted(() => ({
  sessions: new Map<string, { bytes: number[]; size: number; done?: boolean; paused?: boolean }>(),
  begun: [] as Array<Record<string, unknown>>,
  sent: [] as Array<Record<string, unknown>>,
  damaged: false,
  repair: false,
  /** What a stream still needs, in Prism's order. */
  work: [] as Array<{ n: number; url: string; range?: [number, number]; cookies: boolean }>,
  answers: [] as Array<Record<string, any>>,
  closed: false,
  wanted: [] as string[],
  onResult: (_ok: boolean) => {},
  request: async (m: Record<string, any>) => {
    if (app.closed) throw new Error('Prism is not running');
    app.sent.push(m);
    if (m.type !== 'browserMedia') return { ok: true };
    if (m.action === 'begin' || m.action === 'stream') {
      app.begun.push(m);
      const session = `s${app.begun.length}`;
      app.sessions.set(session, { bytes: [], size: m.size ?? 0 });
      if (m.action === 'stream') return { ok: true, session };
      return { ok: true, session, resumable: m.resumable };
    }
    const s = app.sessions.get(m.session);
    if (m.action === 'sync') return { ok: true, wanted: app.wanted.splice(0) };
    if (m.action === 'result') return { ok: true, state: !s ? 'gone' : s.paused ? 'paused' : !s.done ? 'working' : app.damaged ? 'failed' : 'saved', error: app.damaged ? 'The video is damaged' : undefined, ...(app.damaged ? { damaged: true, repair: app.repair } : {}) };
    if (!s) throw new Error('expired');
    if (m.action === 'pause') s.paused = true;
    if (m.action === 'resume') s.paused = false;
    if (m.action === 'data' && s.paused) throw new Error('expired');
    if (m.action === 'work') return { ok: true, work: app.work.splice(0), downloaded: s.bytes.length, state: s.paused ? 'paused' : s.done ? 'saved' : 'working' };
    if (m.action === 'answer') {
      app.answers.push(m);
      if (m.data) for (const c of atob(m.data)) s.bytes.push(c.charCodeAt(0));
      if (m.end && m.n === 2) s.done = true;
      return { ok: true, wanted: true };
    }
    if (m.action === 'ready') return { ok: true, ready: true, offset: s.bytes.length };
    if (m.action === 'abort') app.sessions.delete(m.session);
    if (m.action === 'finish') s.done = true;
    if (m.action === 'data') {
      if (m.offset !== s.bytes.length) throw new Error('gap');
      for (const c of atob(m.data)) s.bytes.push(c.charCodeAt(0));
    }
    return { ok: true };
  },
}));
vi.mock('../src/background/native', () => ({ native: { request: app.request, connected: true, onResult: (cb: (ok: boolean) => void) => void (app.onResult = cb) } }));

const stored: Record<string, unknown> = {};
const change: Array<(c: Record<string, { newValue: unknown }>, area: string) => void> = [];
const event = { addListener: () => {} };
const local = {
  get: async (k: string | string[]) => structuredClone(Object.fromEntries([k].flat().filter((x) => x in stored).map((x) => [x, stored[x]]))),
  set: async (v: Record<string, unknown>) => {
    for (const [k, newValue] of Object.entries(v)) {
      stored[k] = JSON.parse(JSON.stringify(newValue));
      for (const cb of change) cb({ [k]: { newValue } }, 'local');
    }
  },
  remove: async (k: string | string[]) => { for (const x of [k].flat()) delete stored[x]; },
};
const alerts: Array<{ id: string; title: string; message: string }> = [];
vi.stubGlobal('chrome', {
  notifications: { create: async (id: string, o: { title: string; message: string }) => void alerts.push({ id, title: o.title, message: o.message }) },
  runtime: { id: 'prism', getURL: (s: string) => s, getManifest: () => ({ version: '0' }), onMessage: event },
  i18n: { getMessage: (k: string) => k, getUILanguage: () => 'en' },
  storage: { local, onChanged: { addListener: (cb: never) => change.push(cb) } },
  tabs: { query: async () => [], sendMessage: async () => undefined, onRemoved: event },
  webNavigation: { getAllFrames: async () => [], onDOMContentLoaded: event },
  windows: { create: async () => { throw new Error('no window in tests'); } },
});

const SIZE = 900_000;
const film = (seed: number) => Uint8Array.from({ length: SIZE }, (_, i) => (i * seed + (i >> 8)) % 251);
let file = film(7);
/** Links the site still honours; the player's address leads to the newest. */
let valid = '';
let signed = 0;
const PLAYER = 'https://site.test/get_video/1/';
const sign = () => (valid = `https://cdn.test/f?sig=${++signed}`);
/** Waits here before every piece of the file. */
let gate: () => Promise<void> = async () => {};

vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
  let redirected = false;
  if (url === PLAYER) {
    url = sign();
    redirected = true;
  }
  if (url.startsWith('https://stream.test/')) {
    const r = new Response(file.slice(0, 300_000), { status: url.includes('refused') ? 403 : 200 });
    Object.defineProperty(r, 'url', { value: url });
    return r;
  }
  if (url !== valid) return new Response('', { status: 403 });
  const m = /bytes=(\d+)-(\d*)/.exec((init.headers as Record<string, string>).Range ?? '');
  const from = m ? Number(m[1]) : 0;
  const to = m?.[2] ? Number(m[2]) + 1 : SIZE;
  let at = from;
  const body = new ReadableStream({
    async pull(c) {
      await gate();
      if (init.signal?.aborted) return c.error(new Error('aborted'));
      if (url !== valid) return c.error(new TypeError('network error'));
      if (at >= to) return c.close();
      c.enqueue(file.slice(at, Math.min(to, at + 50_000)));
      at += 50_000;
    },
  }, { highWaterMark: 0 });
  const r = new Response(body, { status: m ? 206 : 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(to - from), ...(m ? { 'Content-Range': `bytes ${from}-${to - 1}/${SIZE}` } : {}) } });
  Object.defineProperty(r, 'redirected', { value: redirected });
  Object.defineProperty(r, 'url', { value: url });
  return r;
});

const media = (): MediaItem => ({ key: 'k', name: 'f', kind: 'video', streamKind: 'direct', mime: 'video/mp4', size: SIZE, url: sign(), originalUrl: PLAYER, ts: 1 });
const PAGE = 'https://site.test/watch/1';

/** A browser that has just started: nothing but what was stored. */
async function browser() {
  vi.resetModules();
  change.length = 0;
  const q = await import('../src/background/assist-queue');
  q.initAssistQueue(async () => false);
  await q.runQueue();
  return q;
}
const same = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.from(a).every((x, i) => x === b[i]);
const whole = (session: string) => same(app.sessions.get(session)!.bytes, file);

beforeEach(() => {
  for (const k of Object.keys(stored)) delete stored[k];
  app.sessions.clear();
  app.begun.length = 0;
  app.sent.length = 0;
  app.damaged = app.repair = app.closed = false;
  app.work = [];
  app.answers = [];
  alerts.length = 0;
  app.wanted = [];
  file = film(7);
  gate = async () => {};
});

describe('browser downloads', () => {
  it('pause keeps what is there and resume goes on from it', async () => {
    const q = await browser();
    let pieces = 0;
    gate = async () => { if (++pieces === 8) await q.pauseAssist(q.assistJobs()[0]!.id); };
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()[0]?.state).toBe('paused'));
    const kept = app.sessions.get('s1')!.bytes.length;
    expect(kept).toBeGreaterThan(200_000);
    expect(kept).toBeLessThan(SIZE);
    await q.retryAssist(q.assistJobs()[0]!.id);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(app.begun.length).toBe(1);
    expect(whole('s1')).toBe(true);
  });

  it('follows a pause and a start in Prism', async () => {
    const q = await browser();
    let pieces = 0;
    gate = async () => { if (++pieces === 8) app.sessions.get('s1')!.paused = true; };
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()[0]?.state).toBe('paused'), 3000);
    await q.runQueue();
    expect(q.assistJobs()[0]?.state).toBe('paused');
    app.wanted = ['s1'];
    await q.runQueue();
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(app.begun.length).toBe(1);
    expect(whole('s1')).toBe(true);
  });

  it('keeps its place while Prism is closed and starts nothing else', async () => {
    const q = await browser();
    let pieces = 0;
    gate = async () => { if (++pieces === 8) app.closed = true; };
    await q.enqueueAssist(media(), 'Film', PAGE);
    await q.enqueueAssist({ ...media(), url: 'https://cdn.test/other' }, 'Next', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()[0]?.state).toBe('paused'), 3000);
    const asked = app.sent.length;
    await q.runQueue();
    expect(q.assistJobs().map((j) => j.state)).toEqual(['paused', 'waiting']);
    expect(app.sent.length).toBe(asked);
    app.closed = false;
    await q.retryAssist(q.assistJobs()[0]!.id);
    await vi.waitFor(() => expect(whole('s1')).toBe(true), 3000);
    expect(app.begun[0]!.title).toBe('Film');
  });

  it('goes on after the browser was closed, with a fresh link, and stores no signed one', async () => {
    const first = await browser();
    let pieces = 0;
    // The rest never comes: the browser is gone.
    gate = () => (++pieces > 8 ? new Promise(() => {}) : Promise.resolve());
    await first.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(app.sessions.get('s1')!.bytes.length).toBeGreaterThan(190_000));
    await first.enqueueAssist({ ...media(), originalUrl: undefined }, 'Second', PAGE);
    await vi.waitFor(() => expect((stored['prism.queue'] as unknown[]).length).toBe(2));
    expect(JSON.stringify(stored)).not.toContain('sig=');
    gate = async () => {};
    valid = 'expired';
    const second = await browser();
    await vi.waitFor(() => expect(whole('s1')).toBe(true), 3000);
    expect(app.sessions.get('s1')!.done).toBe(true);
    // Its page can't be opened here: it stays in the list, with the reason.
    await vi.waitFor(() => expect(second.assistJobs().map((j) => [j.title, j.state])).toEqual([['Second', 'failed']]), 3000);
  });

  it('never joins a different video found behind a fresh link', async () => {
    const q = await browser();
    let pieces = 0;
    gate = async () => {
      if (++pieces !== 8) return;
      file = film(11);
      valid = 'expired';
    };
    const realTimeout = setTimeout;
    vi.useFakeTimers();
    await q.enqueueAssist(media(), 'Film', PAGE);
    for (let i = 0; i < 100 && q.assistJobs()[0]?.state === 'running'; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      // Hashing takes real time.
      await new Promise((r) => realTimeout(r, 5));
    }
    vi.useRealTimers();
    expect(q.assistJobs()[0]).toMatchObject({ state: 'failed' });
    expect(app.sessions.get('s1')!.done).toBeUndefined();
    const got = app.sessions.get('s1')!.bytes;
    expect(same(got, film(7).subarray(0, got.length))).toBe(true);
  });

  it('asks before the same file is downloaded again, wherever it is', async () => {
    const q = await browser();
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    await vi.waitFor(() => expect(stored['prism.files']).toBeDefined());
    const elsewhere = () => q.enqueueAssist(media(), 'Other name', 'https://site.test/watch/2');
    await expect(elsewhere()).rejects.toThrow('already downloaded');
    expect(app.begun.length).toBe(1);
    await elsewhere();
    expect(app.begun.length).toBe(2);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
  });

  it('keeps a damaged file in the list, to be downloaded from the start', async () => {
    const q = await browser();
    app.damaged = true;
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()[0]).toMatchObject({ state: 'failed', error: 'The video is damaged' }), 3000);
    expect(stored['prism.files']).toBeUndefined();
    app.damaged = false;
    await q.retryAssist(q.assistJobs()[0]!.id);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(app.begun.length).toBe(2);
    expect(whole('s2')).toBe(true);
  });

  it('fetches a damaged file once more by itself, in place of the first', async () => {
    const q = await browser();
    app.damaged = app.repair = true;
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(q.assistJobs()[0]).toMatchObject({ state: 'failed' }), 5000);
    expect(app.begun.map((b) => b.replaces)).toEqual([undefined, 's1']);
    expect(alerts.map((a) => a.title)).toEqual(['Download failed']);
    app.damaged = false;
    await q.retryAssist(q.assistJobs()[0]!.id);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(app.begun[2]!.replaces).toBe('s2');
    expect(whole('s3')).toBe(true);
  });

  it('tells when a download is through, unless that is off', async () => {
    const q = await browser();
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(alerts).toMatchObject([{ title: 'Download finished', message: 'Film' }]), 3000);
    stored['prism.alerts'] = 'off';
    file = film(13);
    await q.enqueueAssist(media(), 'Other', 'https://site.test/watch/9');
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(alerts.length).toBe(1);
  });

  it('knows the pages whose video it saved', async () => {
    const q = await browser();
    const { savedPages } = await import('../src/background/memory');
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(async () => expect(await savedPages([PAGE + '#t=3', 'https://site.test/watch/2'])).toEqual([true, false]), 3000);
    expect(JSON.stringify(stored['prism.pages'])).not.toContain('site.test');
  });

  const stream = (): MediaItem => ({ key: 'h', name: 'v', kind: 'hls', streamKind: 'hls', url: 'https://stream.test/v.m3u8', ts: 1 });

  it('makes the requests of a stream for Prism', async () => {
    const q = await browser();
    app.work = [{ n: 1, url: 'https://stream.test/v.m3u8', cookies: true }, { n: 3, url: 'https://192.168.1.1/admin', cookies: true }, { n: 2, url: 'https://stream.test/1.ts', cookies: false }];
    await q.enqueueAssist(stream(), 'Show', PAGE, { choice: { maxHeight: 720 } });
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 5000);
    expect(app.begun[0]).toMatchObject({ action: 'stream', url: 'https://stream.test/v.m3u8', kind: 'hls', maxHeight: 720, title: 'Show' });
    const of = (n: number) => app.answers.filter((a) => a.n === n);
    expect(of(1)[0]).toMatchObject({ status: 200, url: 'https://stream.test/v.m3u8' });
    expect(same(Array.from(of(2).map((a) => atob(a.data ?? '')).join(''), (c) => c.charCodeAt(0)), file.subarray(0, 300_000))).toBe(true);
    expect(of(3)).toMatchObject([{ error: 'This address is not allowed' }]);
  });

  it('pauses a stream and goes on with it in the same place', async () => {
    const q = await browser();
    await q.enqueueAssist(stream(), 'Show', PAGE);
    const id = q.assistJobs()[0]!.id;
    await q.pauseAssist(id);
    await vi.waitFor(() => expect(q.assistJobs()[0]?.state).toBe('paused'), 3000);
    expect(app.sessions.get('s1')!.paused).toBe(true);
    app.work = [{ n: 2, url: 'https://stream.test/1.ts', cookies: false }];
    await q.retryAssist(id);
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 5000);
    expect(app.begun.length).toBe(1);
  });

  it('waits for the set hours unless it is started by hand', async () => {
    const m = new Date().getHours() * 60 + new Date().getMinutes();
    stored['prism.assist'] = { scheduled: true, from: (m + 120) % 1440, to: (m + 180) % 1440 };
    const q = await browser();
    expect(await q.enqueueAssist(media(), 'Film', PAGE)).toBe(true);
    expect(await q.enqueueAssist(media(), 'Later', PAGE)).toBe(true);
    await q.runQueue();
    expect(app.begun).toEqual([]);
    expect(q.assistJobs()[0]!.startsAt).toMatch(/^\d\d:\d\d$/);
    await q.retryAssist(q.assistJobs()[0]!.id);
    await vi.waitFor(() => expect(q.assistJobs().map((j) => j.title)).toEqual(['Later']), 3000);
    file = film(13);
    await local.set({ 'prism.assist': { scheduled: true, from: (m + 1430) % 1440, to: (m + 60) % 1440 } });
    await vi.waitFor(() => expect(q.assistJobs()).toEqual([]), 3000);
    expect(app.begun.every((b) => b.unattended)).toBe(true);
  });

  it('keeps to the speed limit', async () => {
    stored['prism.assist'] = { limit: 1000 };
    const q = await browser();
    const from = Date.now();
    await q.enqueueAssist(media(), 'Film', PAGE);
    await vi.waitFor(() => expect(app.sessions.get('s1')!.done).toBe(true), 3000);
    const took = Date.now() - from;
    expect(took).toBeGreaterThan(700);
  });

  it('lets a page add only pages of its own site', async () => {
    const q = await browser();
    const tab = { id: 1, url: 'https://site.test/list', incognito: false } as chrome.tabs.Tab;
    const pages = [{ url: 'https://site.test/watch/3', title: 'Three' }, { url: 'https://other.test/x', title: '' }, { url: 'javascript:alert(1)' }, null];
    expect(await q.pickedPages(pages, tab)).toEqual([{ url: 'https://site.test/watch/3', title: 'Three' }]);
    expect(await q.pickedPages(pages, { ...tab, incognito: true })).toEqual([]);
  });
});
