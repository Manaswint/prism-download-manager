import { expect, it, vi } from 'vitest';
import { clock, inHours, minutesOf, normalizeAssist } from '../src/shared/assist-settings';
import type { MediaItem } from '../src/shared/media';

vi.stubGlobal('chrome', { runtime: {}, i18n: { getMessage: () => '', getUILanguage: () => 'en' }, storage: { onChanged: { addListener: () => {} } } });
const { languageTag, subtitleKind } = await import('../src/background/page-player');
const { received } = await import('../src/background/visit');

it('knows the hours, also past midnight', () => {
  const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m);
  const night = normalizeAssist({ scheduled: true, from: minutesOf('23:30'), to: minutesOf('07:00') });
  expect([at(23, 29), at(23, 30), at(3), at(6, 59), at(7)].map((d) => inHours(night, d))).toEqual([false, true, true, true, false]);
  const day = { ...night, from: 60, to: 420 };
  expect([at(0, 59), at(1), at(7)].map((d) => inHours(day, d))).toEqual([false, true, false]);
  expect(inHours({ ...night, scheduled: false }, at(12))).toBe(true);
  expect(clock(65)).toBe('01:05');
  expect(minutesOf('24:00')).toBeUndefined();
  expect(normalizeAssist({ limit: -5, from: 9999 })).toEqual(normalizeAssist(undefined));
});

it('takes real subtitles only', () => {
  const cue = '00:01.000 --> 00:02.000\nHello';
  expect(subtitleKind(`\uFEFFWEBVTT\n\n${cue}`)).toBe('vtt');
  expect(subtitleKind('1\r\n00:00:01,000 --> 00:00:02,000\r\nHello')).toBe('srt');
  expect(subtitleKind('WEBVTT\n\n00:01.000 --> 00:02.000\nsprite.jpg#xywh=0,0,160,90')).toBeUndefined();
  expect(subtitleKind('<!doctype html><p>--></p>')).toBeUndefined();
  expect(['en', 'pt_BR', 'English', '../x'].map(languageTag)).toEqual(['en', 'pt-br', 'sub', 'sub']);
});

it('takes a picked page’s stream only when it is the only one', () => {
  const m = (url: string, kind: 'hls' | 'video'): MediaItem => ({ key: url, name: '', url, kind, streamKind: kind === 'hls' ? 'hls' : 'direct', ts: 1 });
  const playing = { src: 'blob:x', score: 1, duration: 100, videos: 1, tracks: [] };
  const hls = m('https://a.test/one/master.m3u8', 'hls');
  expect(received([hls, m('https://a.test/ad.mp4', 'video')], playing)).toBe(hls);
  expect(received([hls, m('https://a.test/two/master.m3u8', 'hls')], playing)).toBeUndefined();
  expect(received([hls], { ...playing, videos: 2 })).toBeUndefined();
  expect(received([m('https://a.test/ad.mp4', 'video')], { ...playing, src: 'https://a.test/film.mp4' })).toBeUndefined();
});
