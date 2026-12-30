import { elementSources } from '../shared/media';
import type { PlayingInfo, PreviewInfo } from '../shared/messages';

const sourceOf = (v: HTMLVideoElement): string => v.currentSrc || v.src || v.querySelector('source')?.src || '';

/** `<source label="720p">`, `size="720"`, `res="720"`: how players name their qualities. */
function qualityNamed(s: Element): string | undefined {
  for (const name of ['label', 'size', 'res', 'data-res', 'data-quality', 'title']) {
    const m = /^\D{0,8}(\d{3,4})(?:p\d*)?\b/i.exec(s.getAttribute(name) ?? '');
    if (m && Number(m[1]) >= 144 && Number(m[1]) <= 4320) return `${Number(m[1])}p`;
  }
  return undefined;
}

function listed(v: HTMLVideoElement) {
  const children = [...v.querySelectorAll('source')];
  const sources = elementSources({
    currentSrc: v.currentSrc, src: v.getAttribute('src') ?? '', dataSources: v.getAttribute('data-sources'),
    sources: children.map((s) => ({ url: s.getAttribute('src') ?? '', type: s.type })),
  }, document.baseURI);
  return sources.map((s) => {
    const el = children.find((c) => c.src === s.url);
    const quality = s.quality ?? (el && qualityNamed(el));
    return quality ? { ...s, quality } : s;
  });
}

const PREVIEW_WIDTH = 192;

/** The picture that is playing; undefined where the site forbids reading it. */
function frameOf(v: HTMLVideoElement): string | undefined {
  if (v.readyState < 2 || !v.videoWidth) return undefined;
  try {
    const c = document.createElement('canvas');
    c.width = PREVIEW_WIDTH;
    c.height = Math.max(1, Math.round((PREVIEW_WIDTH * v.videoHeight) / v.videoWidth));
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  } catch {
    return undefined;
  }
}

/** Pictures of this page's videos. */
export function previews(): PreviewInfo[] {
  return [...document.querySelectorAll('video')].slice(0, 20).flatMap((v) => {
    const poster = v.poster && /^https:/.test(v.poster) ? v.poster : undefined;
    const picture = (v.currentTime > 0 ? frameOf(v) : undefined) ?? poster ?? frameOf(v);
    return picture ? [{ src: sourceOf(v), picture }] : [];
  });
}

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
    sources: listed(v),
    tracks: [...v.querySelectorAll('track')]
      .filter((t) => (t.kind === 'subtitles' || t.kind === 'captions') && t.src)
      .map((t) => ({ url: t.src, lang: t.srclang || t.label })),
  };
}
