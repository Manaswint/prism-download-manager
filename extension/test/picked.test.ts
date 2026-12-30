import { afterEach, describe, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn());
vi.mock('../src/background/native', () => ({ native: { request } }));
const event = { addListener: () => {} };
vi.stubGlobal('chrome', { runtime: { onMessage: event, getURL: (s: string) => s }, storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: event }, tabs: { onRemoved: event }, webNavigation: { onDOMContentLoaded: event } });
const { ownedPages, spaceMissing, videoFiles } = await import('../src/background/picked');
const { matchPreviews } = await import('../src/background/previews');
const { preferredMedia } = await import('../src/background/fresh');
const { isPublicHttps } = await import('../src/background/assist-stream');
type Media = import('../src/shared/media').MediaItem;

afterEach(() => { request.mockReset(); });
const GB = 1_000_000_000;

describe('picked videos', () => {
  it('finds the files a page names, never local ones', () => {
    const html = `<video src="/v/1.mp4?a=1&amp;b=2"></video><source src='https://cdn.test/2.mp4' label="720p">
      <meta property="og:video" content="https://cdn.test/3.mp4"><script>x = {"file":"https:\\/\\/cdn.test\\/4.mp4"}; y = "https://192.168.1.4/a.mp4"</script>`;
    expect(videoFiles(html.replace(/\\\//g, '/'), 'https://site.test/w/1')).toEqual(['https://site.test/v/1.mp4?a=1&b=2', 'https://cdn.test/2.mp4', 'https://cdn.test/3.mp4', 'https://cdn.test/4.mp4']);
    expect(['https://a.test/x', 'http://a.test/x', 'https://10.0.0.2/x', 'https://printer.local/x', 'https://[::1]/x', 'https://localhost/x'].map(isPublicHttps)).toEqual([true, false, false, false, false, false]);
  });

  it('warns when they do not fit, and only then', async () => {
    vi.stubGlobal('fetch', async (url: string) => url.includes('/w/')
      ? new Response(`<video src="${url.replace('/w/', '/v/')}.mp4">`, { headers: { 'Content-Type': 'text/html' } })
      : new Response('x', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes 0-0/${2 * GB}` } }));
    const pages = [1, 2, 3, 4].map((n) => ({ url: `https://site.test/w/${n}`, title: '' }));
    request.mockResolvedValue({ ok: true, free: 6 * GB });
    expect(await spaceMissing(pages)).toEqual({ need: 8 * GB, free: 6 * GB, read: 4 });
    request.mockResolvedValue({ ok: true, free: 60 * GB });
    expect(await spaceMissing(pages)).toBeUndefined();
    request.mockRejectedValue(new Error('closed'));
    expect(await spaceMissing(pages)).toBeUndefined();
  });

  it('marks the ones Prism has', async () => {
    request.mockResolvedValue({ ok: true, have: [false, true] });
    expect(await ownedPages(['https://a.test/1', 'https://a.test/2'])).toEqual([false, true]);
    request.mockRejectedValue(new Error('closed'));
    expect(await ownedPages(['https://a.test/1'])).toEqual([false]);
  });
});

const item = (key: string, url: string, more: Partial<Media> = {}): Media => ({ key, name: key, kind: 'video', streamKind: 'direct', mime: 'video/mp4', url, ts: 1, ...more });

it('gives each video its own picture', () => {
  const media = [item('a', 'https://c.test/a.mp4'), item('b', 'https://c.test/b.mp4'), item('h', 'https://c.test/h.m3u8', { kind: 'hls', streamKind: 'hls' })];
  expect(matchPreviews(media, [{ src: 'https://c.test/b.mp4', picture: 'B' }, { src: 'blob:x', picture: 'H' }])).toEqual({ b: 'B', h: 'H' });
  expect(matchPreviews(media, [{ src: 'blob:x', picture: '1' }, { src: 'blob:y', picture: '2' }])).toEqual({});
});

it('takes the wanted quality where the player lists it, else what plays', async () => {
  const playing = item('p', 'https://c.test/360.mp4', { quality: '360p' });
  const sources = ['360p', '720p', '1080p'].map((quality) => ({ url: `https://c.test/${parseInt(quality)}.mp4`, quality }));
  const signal = new AbortController().signal;
  const reply = (type: string) => vi.stubGlobal('fetch', async (url: string) => {
    const r = new Response('x', { status: 206, headers: { 'Content-Type': type, 'Content-Range': 'bytes 0-0/99' } });
    Object.defineProperty(r, 'url', { value: url });
    return r;
  });
  reply('video/mp4');
  expect(await preferredMedia(playing, sources, 720, signal)).toMatchObject({ url: 'https://c.test/720.mp4', quality: '720p', size: 99 });
  expect(await preferredMedia(playing, sources, 0, signal)).toBe(playing);
  reply('text/html');
  expect(await preferredMedia(playing, sources, 1080, signal)).toBe(playing);
});
