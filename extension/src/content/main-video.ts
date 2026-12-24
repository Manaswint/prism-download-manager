import type { PlayingInfo } from '../shared/messages';

const sourceOf = (v: HTMLVideoElement): string => v.currentSrc || v.src || v.querySelector('source')?.src || '';

/** The page's main video: the one playing `src` if there is one, else the biggest. `play` starts it, muted. */
export function mainVideo({ play, src }: { play?: boolean; src?: string }): PlayingInfo | undefined {
  const videos = [...document.querySelectorAll('video')]
    .map((v) => ({ v, r: v.getBoundingClientRect() }))
    .filter(({ r }) => r.width >= 160 && r.height >= 90)
    .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
  const exact = src ? videos.find(({ v }) => sourceOf(v) === src) : undefined;
  const best = exact ?? videos[0];
  if (!best) return undefined;
  const { v, r } = best;
  if (play && v.paused && !v.ended) {
    v.muted = true;
    // Players that wait for a click before they load anything.
    v.play().catch(() => { if (!sourceOf(v)) v.click(); });
  }
  return {
    src: sourceOf(v),
    score: r.width * r.height * (exact ? 1e6 : 1),
    duration: Number.isFinite(v.duration) ? v.duration : 0,
    videos: videos.length,
    tracks: [...v.querySelectorAll('track')]
      .filter((t) => (t.kind === 'subtitles' || t.kind === 'captions') && t.src)
      .map((t) => ({ url: t.src, lang: t.srclang || t.label })),
  };
}
