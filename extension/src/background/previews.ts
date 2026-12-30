/** Pictures for the popup's list of videos, from the page's players. */
import { api } from '../shared/api';
import { type MediaItem, groupStreams } from '../shared/media';
import type { PreviewInfo } from '../shared/messages';
import { playingMedia } from './player';

const usable = (p: PreviewInfo) => typeof p?.src === 'string' && typeof p.picture === 'string' && /^(?:https:|data:image\/jpeg;base64,)/.test(p.picture) && p.picture.length < 200_000;

/** By media key. A stream's player has an address of its own: it counts when there is one of each. */
export function matchPreviews(media: MediaItem[], found: PreviewInfo[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of found) {
    const hit = p.src.startsWith('http') ? playingMedia(media, p.src) : undefined;
    if (hit) out[hit.key] ??= p.picture;
  }
  const streams = groupStreams(media.filter((m) => m.kind === 'hls' || m.kind === 'dash'));
  const own = found.filter((p) => p.src.startsWith('blob:'));
  if (streams.length === 1 && own.length === 1) for (const m of streams[0]!.ordered) out[m.key] ??= own[0]!.picture;
  return out;
}

export async function tabPreviews(tabId: number, media: MediaItem[]): Promise<Record<string, string>> {
  const frames = (await api.webNavigation?.getAllFrames({ tabId }).catch(() => null)) ?? [];
  const late = new Promise<PreviewInfo[]>((r) => setTimeout(() => r([]), 600));
  const found = await Promise.all(frames.slice(0, 20).map((f) =>
    Promise.race([(api.tabs.sendMessage(tabId, { kind: 'previews' }, { frameId: f.frameId }) as Promise<PreviewInfo[] | undefined>).catch(() => []), late])));
  return matchPreviews(media, found.flatMap((x) => (Array.isArray(x) ? x : [])).filter(usable));
}
