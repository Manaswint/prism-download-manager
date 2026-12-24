/** Asks a tab's pages about their players: which video is the main one, and its subtitles. */
import { api } from '../shared/api';
import type { MediaItem } from '../shared/media';
import type { PlayingInfo } from '../shared/messages';
import type { SubtitleFile } from '../shared/protocol';
import { isExcluded, locksAccount } from '../shared/rules';
import { getState } from './state';
import { tabCaptions } from './sniffer';

/** The answer of the frame with the biggest video. `play`: starts it first, without sound. */
export async function mainVideo(tabId: number, play: boolean, src?: string): Promise<PlayingInfo | undefined> {
  const frames = (await api.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [];
  const answers = await Promise.all(frames.map((f) =>
    (api.tabs.sendMessage(tabId, { kind: 'mainVideo', play, src }, { frameId: f.frameId }) as Promise<PlayingInfo | undefined>).catch(() => undefined)));
  return answers.reduce((a, b) => (b && (!a || b.score > a.score) ? b : a), undefined);
}

const MAX_SUBTITLE = 1_000_000;
const MAX_SUBTITLES = 8;

/** A subtitle file, not a web page, and not the list of preview pictures players also keep as VTT. */
export function subtitleKind(text: string): 'vtt' | 'srt' | undefined {
  if (/#xywh=/i.test(text) || !text.includes('-->')) return undefined;
  const body = text.replace(/^\uFEFF/, '').trimStart();
  if (/^WEBVTT(?:\s|$)/.test(body)) return 'vtt';
  return /^\d+\s*\r?\n\d{1,2}:\d{2}:\d{2},\d{3}\s*-->/.test(body) ? 'srt' : undefined;
}

export function languageTag(raw: string): string {
  const tag = raw.trim().toLowerCase().replace(/_/g, '-');
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(tag) ? tag : 'sub';
}

/** `…/film.en.vtt`, `…/en.vtt`, `…/film-pt-br.srt`: the language in a subtitle file's name. */
function languageIn(url: string): string {
  const name = new URL(url).pathname.split('/').pop()!.replace(/\.\w+$/, '');
  return /(?:^|[._-])([a-z]{2}(?:-[a-z]{2})?)$/i.exec(name)?.[1] ?? '';
}

async function fetchText(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(10000) });
    if (!r.ok || Number(r.headers.get('content-length')) > MAX_SUBTITLE) return undefined;
    const text = await r.text();
    return text.length <= MAX_SUBTITLE ? text : undefined;
  } catch {
    return undefined;
  }
}

/** The subtitles the player offers for this media; never a reason to fail a download. */
export async function subtitlesFor(tab: chrome.tabs.Tab | undefined, media: MediaItem): Promise<SubtitleFile[]> {
  if (tab?.id === undefined || tab.incognito) return [];
  const video = await mainVideo(tab.id, false, media.originalUrl ?? media.url);
  if (!video) return [];
  const found = video.tracks.length || video.videos !== 1 ? video.tracks : tabCaptions(tab.id).map((url) => ({ url, lang: languageIn(url) }));
  const excluded = (await getState()).settings.excludedSites;
  const usable = found.filter((s) => s.url.startsWith('https:') && !isExcluded([s.url], excluded) && !locksAccount(s.url)).slice(0, MAX_SUBTITLES);
  const texts = await Promise.all(usable.map((s) => fetchText(s.url)));
  const names = new Map<string, number>();
  let total = 0;
  return texts.flatMap((text, i) => {
    const ext = text && subtitleKind(text);
    if (!ext || (total += text.length) > 2 * MAX_SUBTITLE) return [];
    const lang = languageTag(usable[i]!.lang);
    const n = (names.get(lang) ?? 0) + 1;
    names.set(lang, n);
    return [{ lang: n > 1 ? `${lang}-${n}` : lang, ext, text }];
  });
}
