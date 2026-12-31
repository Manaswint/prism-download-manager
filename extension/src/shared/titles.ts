/**
 * Titles for videos sent to the app (#321). On Facebook and Douyin the menu and the file showed
 * the video's ID: yt-dlp, with no title to read, names such a video "Facebook video #<id>", and
 * the tabs themselves are mostly titled just "Facebook" or "抖音-记录美好生活". The page's own
 * words (the post's text, a tab title without the site's name and counters) are used instead.
 */

/** "Facebook video #1234…", "douyin video #73…", "Video #…": yt-dlp's names when it found none. */
const YTDLP_PLACEHOLDER = /^(?:[\p{L}\d.-]+\s+)?(?:video|reel|clip|post)\s*#\s*[\w-]+$/iu;
/** An ID and nothing else: 1234567890123456, 7301234567890123456_n.mp4… (8 digits or more, no space). */
const BARE_ID = /^[\w.-]+$/;
/** Tab titles that name the site, not the video. */
const SITE_TITLES = new Set([
  'facebook',
  'watch',
  'reels',
  'video',
  'videos',
  'douyin',
  '抖音',
  '抖音-记录美好生活',
  '抖音精选',
  'tiktok',
  'instagram',
  'youtube',
]);
const SITE_SUFFIX = /\s+[|\-–—·]\s+(?:facebook|douyin|抖音(?:-记录美好生活)?|tiktok|instagram|youtube)\s*$/i;
const COUNTER = /^\(\d+\+?\)\s*/;

/** A title that says nothing about the video: empty, a placeholder, an ID, the site's name. */
export function isPlaceholderTitle(title: string | undefined): boolean {
  const s = (title ?? '').trim();
  if (!s) return true;
  if (YTDLP_PLACEHOLDER.test(s)) return true;
  if (BARE_ID.test(s) && (s.match(/\d/g)?.length ?? 0) >= 8) return true;
  return SITE_TITLES.has(s.toLowerCase());
}

/** A tab title or post text made fit to name a file: no "(3) " counter, no " | Facebook", one line. */
export function cleanTitle(title: string | undefined): string {
  let s = (title ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(COUNTER, '');
  for (let i = 0; i < 2 && SITE_SUFFIX.test(s); i++) s = s.replace(SITE_SUFFIX, '').trim();
  if (s.length > 150) {
    const cut = s.slice(0, 150);
    const space = cut.lastIndexOf(' ');
    s = `${(space > 80 ? cut.slice(0, space) : cut).trimEnd()}…`;
  }
  return s;
}

/** The first of `candidates` that names the video, cleaned; '' when none does. */
export function bestTitle(...candidates: Array<string | undefined>): string {
  for (const c of candidates) {
    const s = cleanTitle(c);
    if (!isPlaceholderTitle(s)) return s;
  }
  return '';
}

const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|ts|m3u8|mpd)$/i;

export function opaqueVideoName(name: string): boolean {
  const stem = name.replace(VIDEO_EXT, '').trim();
  if (/^(?:remote_control|videoplayback|get_file)$/i.test(stem)) return true;
  return /^(?:(?:video|clip|file)[-_ ]*)?\d+(?:[-_.]\d+)*(?:[-_ ](?:\d+p|hd|sd|fhd|uhd|[24]k))?$/i.test(stem)
    || /^(?:[a-f\d]{16,}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(stem);
}

export function videoTitle(...choices: Array<string | undefined>): string {
  for (const raw of choices) {
    const s = cleanTitle(raw).replace(/\s*\(\d+\s*[×x]\s*\d+\)$/i, '').replace(VIDEO_EXT, '');
    if (/^(?:https?:|blob:|player$|video player$|play$)/i.test(s)) continue;
    if (opaqueVideoName(s) && !/^\d{4}$/.test(s)) continue;
    const safe = s.replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/g, ' ')
      .replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
    if (!isPlaceholderTitle(safe)) return safe;
  }
  return '';
}

export function namedVideo(filename: string, title?: string): string {
  const ext = filename.match(VIDEO_EXT)?.[0];
  const name = videoTitle(title);
  return ext && name && opaqueVideoName(filename) ? name + ext : filename;
}

/** Hosts named at build time (build.mjs: PRISM_PERMALINK_TITLE_SITES or local-sites.json). */
declare const PERMALINK_TITLE_SITES: string[] | undefined;
const permalinkSites: string[] = typeof PERMALINK_TITLE_SITES === 'undefined' ? [] : PERMALINK_TITLE_SITES;

// Localized watch pages keep the original words in the video permalink.
// Ignore query strings and reject IDs, encoded separators and listing pages.
export function permalinkTitle(page?: string, sites = permalinkSites): string {
  if (!page) return '';
  try {
    const url = new URL(page);
    if (url.protocol !== 'https:' || !sites.includes(url.hostname.replace(/^www\./, ''))) return '';
    const slug = url.pathname.match(/^\/[a-z]{2}(?:-[a-z]{2})?\/videos\/([a-z0-9]+(?:-[a-z0-9]+)+)\/?$/i)?.[1];
    if (!slug || slug.length > 200 || !/[a-z]{2}/i.test(slug) || opaqueVideoName(slug)) return '';
    const words = slug.toLowerCase().split('-');
    const acronyms = new Set(['bbc', 'hd', 'uhd', 'usa', 'uk', 'tv', 'vr', 'pov']);
    return videoTitle(words.map((word, i) => {
      if (acronyms.has(word)) return word.toUpperCase();
      if (i && /^(a|an|and|at|by|for|in|of|on|or|the|to|with)$/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    }).join(' '));
  } catch {
    return '';
  }
}
