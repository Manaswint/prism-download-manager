import { describe, expect, it } from 'vitest';
import { latestLinks, playerEndpoint, playingMedia } from '../src/background/player';
import { optionHeight, preferredOption } from '../src/shared/quality';
import type { MediaItem } from '../src/shared/media';
import type { VideoOption } from '../src/shared/messages';

const player = 'https://player.example/get_video/42/?quality=720';
const item = (url: string, extra: Partial<MediaItem> = {}): MediaItem => ({ key: url, url, kind: 'video', streamKind: 'direct', mime: 'video/mp4', size: 5000000, name: 'v', ts: 1, ...extra });

describe('the media behind a player address', () => {
  it('knows player addresses, also on translated pages', () => {
    for (const u of [player, 'https://player.example/fr/get_video/42/', 'https://player.example/pt-br/get_video/42/']) expect(playerEndpoint(u)).toBe(true);
    for (const u of ['https://player.example/videos/get_video/', 'https://cdn.example/remote_control.php', 'http://player.example/get_video/1']) expect(playerEndpoint(u)).toBe(false);
  });
  it('takes the latest of several signed links to one file', () => {
    const links = [1, 3, 2].map((ts) => item(`https://cdn.example/r.php?sig=${ts}`, { originalUrl: player, ts }));
    expect(playingMedia(links, player)?.ts).toBe(3);
    expect(latestLinks([...links, item('https://cdn.example/other.mp4')]).map((m) => m.ts)).toEqual([3, 1]);
    expect(playingMedia(links, `${player}&range=1-2`)?.ts).toBe(3);
  });
  it('does not choose between files that differ or whose size is unknown', () => {
    const a = item('https://cdn.example/a', { originalUrl: player });
    expect(playingMedia([a, item('https://cdn.example/b', { originalUrl: player, size: 6000000 })], player)).toBeUndefined();
    expect(playingMedia([a, item('https://cdn.example/b', { originalUrl: player, mime: 'video/webm' })], player)).toBeUndefined();
    const { size: _, ...unknown } = a;
    expect(playingMedia([unknown, { ...unknown, url: 'https://cdn.example/b' }], player)).toBeUndefined();
    expect(playingMedia([a], player.replace('720', '480'))).toBeUndefined();
  });
});

describe('preferred quality', () => {
  const opt = (label: string, group: VideoOption['group'] = 'element'): VideoOption => ({ id: label, label, group });
  const list = [opt('1080p60 · MP4'), opt('720p · MP4'), opt('480p · MP4'), opt('2160p · MP4', 'stream'), opt('Audio · M4A', 'audio')];
  it('takes that quality, else the next lower one, else the lowest', () => {
    expect(preferredOption(list, 1080)?.label).toBe('1080p60 · MP4');
    expect(preferredOption(list, 2160)?.label).toBe('1080p60 · MP4');
    expect(preferredOption(list, 360)?.label).toBe('480p · MP4');
    expect(optionHeight(opt('Video · MP4'))).toBe(0);
  });
  it('picks nothing without a preference, without known qualities, or from other streams', () => {
    expect(preferredOption(list, 0)).toBeUndefined();
    expect(preferredOption([opt('Video · MP4')], 720)).toBeUndefined();
    expect(preferredOption([opt('720p', 'stream')], 720)).toBeUndefined();
  });
});
