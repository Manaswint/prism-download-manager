import { describe, expect, it } from 'vitest';
import { permalinkTitle, bestTitle, cleanTitle, isPlaceholderTitle } from '../src/shared/titles';

// #321: Facebook and Douyin videos were named after their IDs.
describe('video titles', () => {
  it("knows yt-dlp's names for a video it found no title for", () => {
    for (const t of ['Facebook video #1234567890123456', 'douyin video #7301234567890123456', 'TikTok video #7301234567890123456', 'Video #12345']) {
      expect(isPlaceholderTitle(t), t).toBe(true);
    }
  });

  it('knows a bare ID and a tab named after the site', () => {
    for (const t of ['1234567890123456', '7301234567890123456_n.mp4', '456789123_1234567890_n', 'Facebook', 'facebook', 'Watch', 'Reels', '抖音', '抖音-记录美好生活', '', '  ', undefined]) {
      expect(isPlaceholderTitle(t), String(t)).toBe(true);
    }
  });

  it('leaves real titles alone, digits and all', () => {
    for (const t of ['Sunset over Prague', 'iPhone15 review', 'Top 10 goals of 2024', '2024', 'Ep. 12345678 of a long series', 'Video of the day', '日落 #旅行']) {
      expect(isPlaceholderTitle(t), t).toBe(false);
    }
  });

  it('drops notification counters and the site name from tab titles', () => {
    expect(cleanTitle('(3) Sunset over Prague - YouTube')).toBe('Sunset over Prague');
    expect(cleanTitle('(12+) Sunset over Prague | Facebook')).toBe('Sunset over Prague');
    expect(cleanTitle('日落时分的布拉格 - 抖音')).toBe('日落时分的布拉格');
    expect(cleanTitle('My clip - TikTok')).toBe('My clip');
    expect(cleanTitle('Line one\n\n  line two ')).toBe('Line one line two');
    // Only a site's name, and only after a spaced separator.
    expect(cleanTitle('Foo - Bar')).toBe('Foo - Bar');
    expect(cleanTitle('my-youtube')).toBe('my-youtube');
  });

  it('keeps a long post text to a file-name length, at a word', () => {
    const long = `${'word '.repeat(60)}end`;
    const s = cleanTitle(long);
    expect(s.length).toBeLessThanOrEqual(151);
    expect(s.endsWith('word…')).toBe(true);
  });

  it("picks the first that names the video: yt-dlp's, the post's text, the tab's", () => {
    expect(bestTitle('Facebook video #1234567890123456', 'Our trip to the mountains 🏔️', '(2) Facebook')).toBe('Our trip to the mountains 🏔️');
    expect(bestTitle(undefined, '日落时分的布拉格 - 抖音')).toBe('日落时分的布拉格');
    expect(bestTitle('A real yt-dlp title', 'post text')).toBe('A real yt-dlp title');
    expect(bestTitle('Facebook video #1234567890123456', '(2) Facebook')).toBe('');
    expect(bestTitle()).toBe('');
  });
});

import { namedVideo, videoTitle } from '../src/shared/titles';

it('falls back from player IDs to readable titles', () => {
  expect(videoTitle('123456.mp4 (1920×1080)', 'Video Player', 'Morning walk.mp4')).toBe('Morning walk');
  expect(videoTitle('e9a56bb5-8d13-404a-9eaa-aaaaaaaaaaaa.mp4', '日落')).toBe('日落');
  expect(videoTitle('https://example.org/123.mp4', '2024')).toBe('2024');
});

it('keeps the original format and leaves unrelated names alone', () => {
  expect(namedVideo('12345.ts', '../Trip: part 1')).toBe('Trip part 1.ts');
  expect(namedVideo('12345.mp4', 'Trip.mp4')).toBe('Trip.mp4');
  expect(namedVideo('12345.mp4', 'Player')).toBe('12345.mp4');
  expect(namedVideo('12345.pdf', 'Trip')).toBe('12345.pdf');
  expect(namedVideo('Holiday.mov', 'Trip')).toBe('Holiday.mov');
});

describe('localized video permalinks', () => {
  const sites = ['player.example'];
  it('uses the original words and ignores tracking parameters', () => {
    expect(permalinkTitle('https://www.player.example/fr/videos/jane-watches-a-bbc-show-for-christmas/?source=test', sites))
      .toBe('Jane Watches a BBC Show for Christmas');
  });
  it('preserves the regular title for unrelated pages and unsafe or opaque slugs', () => {
    for (const path of ['fr/categories/example-page/', 'videos/example-title/', 'fr/videos/123-456/', 'fr/videos/a%2Fb-title/']) {
      expect(permalinkTitle('https://player.example/' + path, sites)).toBe('');
    }
    expect(permalinkTitle('https://player.example.example.org/fr/videos/another-title', sites)).toBe('');
    expect(permalinkTitle('https://player.example/fr/videos/another-title/')).toBe('');
  });
});

it('takes the number a site gives its files for no name', () => {
  for (const n of ['9136_1440p.mp4', '9136.mp4', '9136_hd.mp4', 'remote_control.mp4']) expect(namedVideo(n, 'A Walk in the Hills')).toBe('A Walk in the Hills.mp4');
  for (const n of ['Trailer_1080p.mp4', 'Apollo 13.mp4']) expect(namedVideo(n, 'A Walk in the Hills')).toBe(n);
});
