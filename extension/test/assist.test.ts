import { afterEach, describe, expect, it, vi } from 'vitest';
import { assist, eligible } from '../src/background/assist';
import type { MediaItem } from '../src/shared/media';

const request = vi.hoisted(() => vi.fn());
vi.mock('../src/background/native', () => ({ native: { request } }));
const page = 'https://player.example/watch';
const item: MediaItem = { key: 'test', name: 'movie.mp4', kind: 'video', streamKind: 'direct', mime: 'video/mp4', url: 'https://media.example/movie.mp4', ts: Date.now() };
afterEach(() => { vi.unstubAllGlobals(); request.mockReset(); });

it('restricts browser assistance to videos and streams in ordinary tabs', () => {
  const tab = { id: 8, url: page, incognito: false } as chrome.tabs.Tab;
  expect(eligible(item, page, tab, [])).toBe(true);
  expect(eligible(item, page, { ...tab, incognito: true }, [])).toBe(false);
  expect(eligible(item, page, tab, ['media.example'])).toBe(false);
  expect(eligible({ ...item, streamKind: 'hls', mime: undefined }, page, tab, [])).toBe(true);
  expect(eligible({ ...item, streamKind: 'hls', url: 'http://media.example/a.m3u8' }, page, tab, [])).toBe(false);
  expect(eligible({ ...item, mime: 'text/html' }, page, tab, [])).toBe(false);
});

it.each([403, 206, 200])('rejects challenges, partial files and HTML (%i)', async status => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('error', { status, headers: { 'Content-Type': status === 200 ? 'text/html' : 'video/mp4' } })));
  await expect(assist(item, 'movie', page)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it('streams binary blocks in order without passing browser credentials or the signed URL to Prism', async () => {
  const bytes = Uint8Array.from({ length: 510123 }, (_, i) => i % 251);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(bytes.length) } })));
  request.mockResolvedValue({ session: 'test', ready: true });
  await assist(item, 'movie', page);
  await vi.waitFor(() => expect(request.mock.calls.at(-1)?.[0].action).toBe('finish'));
  const calls = request.mock.calls.map(c => c[0]);
  expect(JSON.stringify(calls)).not.toContain(item.url);
  const blocks = calls.filter(c => c.action === 'data');
  expect(blocks.map(c => c.offset)).toEqual([0, 196608, 393216]);
  const result = blocks.map(c => atob(c.data)).join('');
  expect(result.length).toEqual(bytes.length);
  expect(bytes.every((v, i) => result.charCodeAt(i) === v)).toBe(true);
});

describe('a connection that drops', () => {
  const bytes = Uint8Array.from({ length: 500000 }, (_, i) => i % 249);
  const broken = (from: number, to: number, headers: Record<string, string>, status = 200) => {
    let sent = false;
    return new Response(new ReadableStream({
      pull(c) {
        if (sent) return c.error(new TypeError('network error'));
        sent = true;
        c.enqueue(bytes.slice(from, to));
      },
    }), { status, headers });
  };
  const head = { 'Content-Type': 'video/mp4', 'Content-Length': '500000', ETag: '"a"' };
  const received = () => request.mock.calls.map(c => c[0]).filter(c => c.action === 'data').map(c => atob(c.data)).join('');

  it('continues with the rest of the same file', async () => {
    const fetched = vi.fn()
      .mockResolvedValueOnce(broken(0, 200001, head))
      .mockResolvedValueOnce(new Response(bytes.slice(200001), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 200001-499999/500000', ETag: '"a"' } }));
    vi.stubGlobal('fetch', fetched);
    request.mockResolvedValue({ session: 'test', ready: true });
    const { done } = await assist(item, 'movie', page);
    await done;
    expect(fetched.mock.calls[1]?.[1].headers).toEqual({ Range: 'bytes=200001-' });
    const all = received();
    expect(all.length).toBe(bytes.length);
    expect(bytes.every((v, i) => all.charCodeAt(i) === v)).toBe(true);
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ action: 'finish', offset: 500000 });
  });

  it('never joins a different file, and aborts instead', async () => {
    vi.useFakeTimers();
    const other = () => new Response(bytes.slice(200001), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 200001-499999/500000', ETag: '"b"' } });
    vi.stubGlobal('fetch', vi.fn(async () => other()).mockResolvedValueOnce(broken(0, 200001, head)));
    request.mockResolvedValue({ session: 'test', ready: true });
    const { done } = await assist(item, 'movie', page);
    const failed = expect(done).rejects.toThrow('cannot continue');
    await vi.runAllTimersAsync();
    await failed;
    vi.useRealTimers();
    expect(received().length).toBe(200001);
    expect(request.mock.calls.at(-1)?.[0].action).toBe('abort');
  });
});

it('says what to do when the link is refused', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })));
  await expect(assist(item, 'movie', page)).rejects.toThrow('expired or the site refused it (HTTP 403)');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } })));
  await expect(assist(item, 'movie', page)).rejects.toThrow('check your browser');
});
