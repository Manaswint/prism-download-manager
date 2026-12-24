import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '../src/shared/media';

// Instagram and JioHotstar locked accounts after the video button sent their session to yt-dlp
// on its own. No probe for an excluded or account-locking site may read the cookie store; an
// account-locking site's page still goes to yt-dlp, without cookies, as *Add URL* sends it.
const getAll = vi.fn(async () => [{ name: 'sessionid', value: 's1', path: '/' }]);
(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: { getManifest: () => ({ version: '0.0.0' }) },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  cookies: { getAll, getAllCookieStores: async () => [] },
};

const request = vi.fn(async (_msg: { type: string; cookies?: string }) => ({ formats: [{ id: '720p', label: '720p', kind: 'video' }] }));
let media: MediaItem[] = [];
const settings = { videoSites: ['youtube.com', 'instagram.com', 'facebook.com'], excludedSites: ['bank.example'] };
vi.mock('../src/background/native', () => ({ native: { request: (msg: { type: string }) => request(msg) } }));
vi.mock('../src/background/state', () => ({ getState: async () => ({ settings }) }));
vi.mock('../src/background/sniffer', () => ({ getTabMedia: async () => media }));

const { videoOptions, sendVideo } = await import('../src/background/video');
const { cookieHeaderFor } = await import('../src/background/context');

const dash = (url: string, pageUrl: string): MediaItem => ({ key: url, url, kind: 'dash', streamKind: 'dash', name: 'master.mpd', frameUrl: pageUrl, ts: 0 } as MediaItem);
const tab = (url: string) => ({ id: 1, url, incognito: false }) as chrome.tabs.Tab;
const ask = (url: string) => videoOptions({ pageUrl: url, title: 't' }, tab(url));

beforeEach(() => {
  getAll.mockClear();
  request.mockClear();
  media = [];
});

describe('video button probes', () => {
  it('reads a video site with its cookies (the mocks do see a probe)', async () => {
    await ask('https://www.youtube.com/watch?v=x');
    expect(request.mock.calls[0]![0]).toMatchObject({ type: 'probeVideo', cookies: 'sessionid=s1' });
  });

  it('sends nothing for a site on "Never capture on these sites"', async () => {
    media = [dash('https://cdn.bank.example/v.mpd', 'https://bank.example/v')];
    const res = await ask('https://bank.example/v');
    expect(res.options).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
  });

  it('reads Instagram and Facebook with yt-dlp, but without their session (#240)', async () => {
    const res = await ask('https://www.facebook.com/watch/?v=1');
    await ask('https://www.instagram.com/reel/abc/');
    expect(request.mock.calls.map((c) => c[0])).toMatchObject([
      { type: 'probeVideo', pageUrl: 'https://www.facebook.com/watch/?v=1', cookies: '' },
      { type: 'probeVideo', pageUrl: 'https://www.instagram.com/reel/abc/', cookies: '' },
    ]);
    expect(res.source).toBe('probe');
    expect(getAll).not.toHaveBeenCalled();
  });

  it('reads no Hotstar manifest, but still lists the stream', async () => {
    media = [dash('https://hses9.hotstar.com/videos/hotstarint/master.mpd', 'https://www.hotstar.com/in/shows/x')];
    const res = await ask('https://www.hotstar.com/in/shows/x');
    expect(res.options).toHaveLength(1);
    expect(request).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
  });

  it('gives an account-locking site no cookies, not even the browser-sent ones', async () => {
    expect(await cookieHeaderFor('https://i.instagram.com/api/v1/x', false, 'sessionid=s1')).toBe('');
    expect(await cookieHeaderFor('https://www.example.com/a.mp4', false)).toBe('sessionid=s1');
  });
});

describe('one-click browser assist', () => {
  const page = 'https://player.example/watch';
  const direct = (url: string): MediaItem => ({ key: url, url, kind: 'video', streamKind: 'direct', mime: 'video/mp4', name: 'movie.mp4', ts: 1 });
  const click = (quickSrc: string) => videoOptions({ pageUrl: page, title: 'movie', quickSrc }, tab(page));
  it('selects only the active source even with another video in the tab', async () => {
    const movie = direct('https://cdn.example/movie.mp4?quality=720');
    media = [direct('https://cdn.example/ad.mp4'), movie];
    const res = await click(movie.url + '#t=5');
    expect(res.options).toHaveLength(1);
    expect(res.options[0]).toMatchObject({ browserAssist: true, group: 'element', stream: { url: movie.url } });
  });
  it('matches an observed redirect and sends the final media address', async () => {
    const originalUrl = 'https://player.example/get_video/42';
    const movie = { ...direct('https://cdn.example/movie.mp4?quality=720'), originalUrl };
    media = [direct('https://cdn.example/ad.mp4'), movie];
    const res = await click(originalUrl);
    expect(res.matchedSource).toBe(originalUrl);
    expect(res.options[0]).toMatchObject({ browserAssist: true, stream: { url: movie.url } });
    const menu = await videoOptions({ pageUrl: page, title: 'movie', sources: [{ url: originalUrl }] }, tab(page));
    expect(menu.options[0]).toMatchObject({ browserAssist: true, group: 'element', stream: { url: movie.url } });
  });
  it('rechecks the selected link when playback redirects after the menu opened', async () => {
    const url = 'https://player.example/get_video/42';
    // A menu drawn before the player's redirect was seen.
    const stale = { id: 's:x', label: 'Video', group: 'element' as const, stream: { url, kind: 'direct' as const } };
    const movie = { ...direct('https://cdn.example/remote_control.php?file=42'), originalUrl: url };
    media = [direct('https://cdn.example/ad.mp4'), movie];
    await sendVideo(page, 'movie', stale, tab(page));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      popupAssist: true, streams: [expect.objectContaining({ url: movie.url })],
    }));
  });
  it('never offers an unconfirmed player link or silently selects another stream', async () => {
    const url = 'https://player.example/get_video/42';
    media = [direct('https://cdn.example/other.mp4')];
    const menu = await videoOptions({ pageUrl: page, title: 'movie', sources: [{ url }] }, tab(page));
    expect(menu.options.every(o => o.group === 'stream' && o.stream?.url !== url)).toBe(true);
    expect(menu.notice).toContain('size');
  });
  it('matches range variants without mixing different qualities', async () => {
    const originalUrl = 'https://player.example/get_video/42?quality=720';
    media = [{ ...direct('https://cdn.example/movie.mp4'), originalUrl }];
    expect((await click(originalUrl + '&range=1-2')).options[0]?.browserAssist).toBe(true);
    expect((await click(originalUrl.replace('720','480'))).matchedSource).toBeUndefined();
  });
  it('does not auto-select ambiguous redirects or excluded sources', async () => {
    const originalUrl = 'https://player.example/get_video/42';
    media = ['one', 'two'].map(name => ({ ...direct('https://cdn.example/' + name), originalUrl }));
    expect((await click(originalUrl)).matchedSource).toBeUndefined();
    media = [{ ...direct('https://cdn.example/movie'), originalUrl: 'https://bank.example/play' }];
    expect((await click('https://bank.example/play')).matchedSource).toBeUndefined();
  });
  it('keeps the chooser when the active URL differs or the player uses a blob', async () => {
    media = [direct('https://cdn.example/movie.mp4?quality=480')];
    for (const src of ['https://cdn.example/movie.mp4?quality=720', 'blob:https://player.example/abc']) {
      const res = await click(src);
      expect(res.options.length).toBeGreaterThan(1);
      expect(res.options.some(o => o.group === 'element')).toBe(false);
    }
  });
});
