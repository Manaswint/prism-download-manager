import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '../src/shared/media';

const sent: Array<Record<string, any>> = [];
vi.mock('../src/background/native', () => ({ native: { request: async (m: Record<string, any>) => (sent.push(m), { ok: true }) } }));
vi.mock('../src/background/state', () => ({ getState: async () => ({ settings: { excludedSites: [] } }) }));
vi.mock('../src/background/context', () => ({ cookieHeaderFor: async () => 'a=1', userAgent: () => 'UA' }));
const tabMedia: MediaItem[] = [];
vi.mock('../src/background/sniffer', () => ({ getTabMedia: async () => tabMedia }));
const visit = vi.hoisted(() => ({ opened: [] as string[], page: undefined as unknown }));
vi.mock('../src/background/visit', () => ({
  visitPage: async (url: string, _s: AbortSignal, use: (v: unknown) => Promise<unknown>) => {
    visit.opened.push(url);
    if (!visit.page) throw new Error('No video started on the page.');
    return use(visit.page);
  },
}));
const PAGE = 'https://site.test/videos/7/';
vi.stubGlobal('chrome', { runtime: { id: 'prism' }, tabs: { query: async () => [{ id: 1, url: PAGE, incognito: false }], sendMessage: async () => [] } });

/** What the site still sends, with its size; player addresses lead on to a signed link. */
const site: Record<string, { size: number; to?: string }> = {};
let html = '';
vi.stubGlobal('fetch', async (url: string) => {
  if (url === PAGE) return html ? new Response(html, { headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 503 });
  const f = site[url];
  const r = f ? new Response('x', { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': `bytes 0-0/${f.size}` } }) : new Response('no', { status: 403 });
  Object.defineProperty(r, 'url', { value: f?.to ?? url });
  return r;
});

const { pageFiles } = await import('../src/shared/page-files');
const { renewLinks } = await import('../src/background/renew');
const media = (url: string, size: number): MediaItem => ({ key: url, url, kind: 'direct', streamKind: 'direct', name: 'film.mp4', mime: 'video/mp4', size, ts: 1 }) as unknown as MediaItem;
const old = 'https://cdn.test/f?time=1';
const wanted = { id: 'd1', page: PAGE, url: old, size: 8000, quality: '1080p' };

describe('new links for downloads in Prism', () => {
  beforeEach(() => {
    sent.length = tabMedia.length = visit.opened.length = 0;
    visit.page = undefined;
    html = '';
    for (const k of Object.keys(site)) delete site[k];
  });

  it('takes the link of the open page when that still works', async () => {
    tabMedia.push(media('https://cdn.test/f?time=2', 8000));
    site['https://cdn.test/f?time=2'] = { size: 8000 };
    await renewLinks([wanted]);
    expect(visit.opened).toEqual([]);
    expect(sent).toEqual([{ type: 'browserMedia', action: 'link', downloadId: 'd1', url: 'https://cdn.test/f?time=2', cookies: 'a=1', userAgent: 'UA' }]);
  });

  it('opens the page when its tab is as old as the link', async () => {
    tabMedia.push(media(old, 8000), media('https://cdn.test/f?time=2', 8000));
    visit.page = { media: media('https://cdn.test/f?time=3', 8000), sources: [], tab: { id: 2 } };
    await renewLinks([wanted]);
    expect(visit.opened).toEqual([PAGE]);
    expect(sent[0]!.url).toBe('https://cdn.test/f?time=3');
  });

  it('takes the same quality when the page starts with another one', async () => {
    visit.page = { media: media('https://cdn.test/small?time=3', 900), tab: { id: 2 }, sources: [
      { url: 'https://site.test/get/480.mp4', quality: '480p' }, { url: 'https://site.test/get/1080.mp4', quality: '1080p' }] };
    site['https://site.test/get/480.mp4'] = { size: 900, to: 'https://cdn.test/small?time=4' };
    site['https://site.test/get/1080.mp4'] = { size: 8000, to: 'https://cdn.test/f?time=4' };
    await renewLinks([wanted]);
    expect(sent[0]!.url).toBe('https://cdn.test/f?time=4');
  });

  it('reads the qualities of the page without opening it', async () => {
    html = `<script>var t1a2 = { video_url: 'https:\\/\\/site.test\\/get_file\\/7.mp4\\/', video_url_text: '480p',
      video_alt_url: 'https://site.test/get_file/7_720p.mp4/', video_alt_url_text: '720p', default_slot: '2',
      video_alt_url2: 'https://site.test/get_file/7_big.mp4/?br=1&amp;x=2', video_alt_url2_text: '1080p' };</script>`;
    site['https://site.test/get_file/7_720p.mp4/'] = { size: 900, to: 'https://cdn.test/small?time=5' };
    site['https://site.test/get_file/7_big.mp4/?br=1&x=2'] = { size: 8000, to: 'https://cdn.test/f?time=5' };
    expect(pageFiles(html, PAGE)).toEqual([
      { url: 'https://site.test/get_file/7.mp4/', quality: '480p' }, { url: 'https://site.test/get_file/7_720p.mp4/', quality: '720p' },
      { url: 'https://site.test/get_file/7_big.mp4/?br=1&x=2', quality: '1080p' }]);
    await renewLinks([{ ...wanted, n: 4 }]);
    expect(visit.opened).toEqual([]);
    expect(sent[0]).toMatchObject({ n: 4, url: 'https://cdn.test/f?time=5' });
  });

  it('answers the last question about a download, once', async () => {
    tabMedia.push(media('https://cdn.test/f?time=2', 8000));
    site['https://cdn.test/f?time=2'] = { size: 8000 };
    void renewLinks([{ ...wanted, n: 1 }]);
    await renewLinks([{ ...wanted, n: 2 }]);
    expect(sent.map((m) => m.n)).toEqual([2]);
  });

  it('never passes on another file, and says why', async () => {
    visit.page = { media: media('https://cdn.test/other?time=3', 900), sources: [], tab: { id: 2 } };
    await renewLinks([wanted, { ...wanted, id: 'd2', page: 'javascript:1' }]);
    expect(sent.map((m) => [m.downloadId, m.url])).toEqual([['d1', undefined], ['d2', undefined]]);
    expect(sent[0]!.why).toContain('no file of the same size');
  });
});
