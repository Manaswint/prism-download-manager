import { tabVideoTitle } from './page-title';
import { eligible } from './assist';
import { enqueueAssist } from './assist-queue';
import type { StreamChoice } from './assist-stream';
import { ASSIST_KEY, normalizeAssist } from '../shared/assist-settings';
import { subtitlesFor } from './page-player';
import { type SentRef } from '../shared/messages';
import { rememberRoute, rememberSent, routeFor, sentAt } from './memory';
import { t } from '../shared/i18n';
/** Floating video button + popup media actions. */
import type { NativeError } from '../shared/correlator';
import { type ElementSource, type MediaItem, elementMedia, mediaDetail, mediaLabel, visibleMedia } from '../shared/media';
import type { VideoOption, VideoOptionsResult } from '../shared/messages';
import type { VideoRequest, VideoStream } from '../shared/protocol';
import { isExcluded, isVideoSite, locksAccount } from '../shared/rules';
import { variantOptions } from '../shared/variants';
import { permalinkTitle, videoTitle } from '../shared/titles';
import { actionTimeout, cookieHeaderFor, tabInfo, userAgent } from './context';
import { native } from './native';
import { playerEndpoint, playingMedia } from './player';
import { getTabMedia } from './sniffer';
import { api } from '../shared/api';
import { QUALITY_KEY, normalizeQuality, preferredOption } from '../shared/quality';
import { getState } from './state';

export function streamOf(m: MediaItem): VideoStream {
  return {
    url: m.url,
    kind: m.streamKind,
    ...(m.mime ? { mime: m.mime } : {}),
    ...(m.size ? { size: m.size } : {}),
    ...(m.quality ? { quality: m.quality } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
  };
}

const rank = (m: MediaItem) => (m.kind === 'hls' || m.kind === 'dash' ? 0 : m.kind === 'video' ? 1 : 2);

/** With the quality the player shows, when it is known: the address may name another or none. */
const named = (m: MediaItem | undefined, quality: string | undefined): MediaItem | undefined => (m && quality ? { ...m, quality } : m);

const option = (m: MediaItem, group: VideoOption['group'], title?: string): VideoOption => ({ id: `s:${m.key}`, label: mediaLabel(m), detail: mediaDetail(m, title), group, stream: streamOf(m) });

/** At most this many manifests are read for their qualities per menu, each for at most this long:
 *  the menu waits for them, and a slow or failing one keeps its single entry. */
const EXPAND_MAX = 4;
const EXPAND_TIMEOUT_MS = 3000;

/**
 * A sniffed HLS/DASH manifest is one request, but it can declare several qualities, of which the
 * player fetches one. The app reads the manifest and the menu lists them all; on any failure the
 * stream keeps its single entry.
 */
async function expandStream(m: MediaItem, group: VideoOption['group'], pageUrl: string, incognito: boolean): Promise<VideoOption[]> {
  const base = option(m, group);
  if (m.kind !== 'hls' && m.kind !== 'dash') return [base];
  try {
    const reply = await native.request(
      {
        type: 'probeStream',
        url: m.url,
        kind: m.kind,
        ...(m.headers ? { headers: m.headers } : {}),
        // Opening the menu is not picking this stream: as for a captured download, no SameSite=Strict
        // cookie unless the page that loaded the manifest is on the manifest's own host.
        cookies: await cookieHeaderFor(m.url, incognito, undefined, { initiator: m.frameUrl ?? m.headers?.Referer }),
        pageUrl,
        userAgent: userAgent(),
      },
      { timeoutMs: EXPAND_TIMEOUT_MS },
    );
    return variantOptions(base, m.kind, reply.variants ?? []) ?? [base];
  } catch {
    // Timeout, an older app without probeStream, or a manifest the app declined (live, DRM).
    return [base];
  }
}

function noticeFor(err: NativeError): string {
  switch (err.code) {
    case 'host_missing':
    case 'host_forbidden':
      return t('videoIntegrationMissing');
    case 'app_not_running':
    case 'app_unreachable':
      return t('videoPrismNotRunning');
    case 'timeout':
      return t('videoProbeTimeout');
    case 'not_a_video_page':
      return err.message;
    default:
      // yt-dlp's own text is long and technical ("please report this issue…"): console only.
      console.debug('[prism] probeVideo failed:', err.message);
      if (/couldn't read the cookies/i.test(err.message)) {
        return t('videoCookiesFailed');
      }
      if (/sign in|log in|logged-in|login required|private/i.test(err.message)) {
        return t('videoLoginRequired');
      }
      // Prism 1.0.6+ already answers in plain words; older apps pass yt-dlp's text through.
      if (err.code === 'app_error' && !/yt-dlp/i.test(err.message) && err.message.length < 200) return err.message;
      return t('videoFormatsFailed');
  }
}

/** The menu entry that asks for a direct download even where the site is known to refuse them. */
const DIRECT_LABEL = 'Direct first · ';

export async function videoOptions(
  msg: { pageUrl: string; title: string; sources?: ElementSource[]; postUrl?: string; quick?: boolean; quickSrc?: string },
  tab: chrome.tabs.Tab | undefined,
): Promise<VideoOptionsResult> {
  const st = await getState();
  const preferred = msg.quick ? normalizeQuality((await api.storage.local.get(QUALITY_KEY))[QUALITY_KEY]) : 0;
  const picked = (options: VideoOption[]) => {
    const pick = preferredOption(options, preferred);
    return pick ? { pickId: pick.id } : {};
  };
  // "Never capture on these sites" covers the video button too: no yt-dlp, no manifests, no cookies.
  if (isExcluded([msg.pageUrl, msg.postUrl, tab?.url], st.settings.excludedSites)) {
    return { source: 'sniffed', options: [], notice: t('videoSiteExcluded') };
  }
  // Only an exact match for the playing element may skip the chooser. A tab can
  // contain unrelated ads and other players. Never guess based on size or order.
  if (msg.quickSrc && tab?.id !== undefined) {
    const media = visibleMedia(await getTabMedia(tab.id));
    const playing = named(playingMedia(media, msg.quickSrc), msg.sources?.find((s) => s.url === msg.quickSrc)?.quality);
    if (playing && eligible(playing, msg.pageUrl, tab, st.settings.excludedSites)) {
      // Another quality only if the player itself lists it and the browser has seen it as media.
      const own = preferred ? (msg.sources ?? []).flatMap((s) => named(playingMedia(media, s.url), s.quality) ?? []) : [];
      const usable = own.filter((m) => eligible(m, msg.pageUrl, tab, st.settings.excludedSites));
      const best = preferredOption(usable.map((m) => option(m, 'element')), preferred);
      const hit = usable.find((m) => `s:${m.key}` === best?.id) ?? playing;
      // Where the app gets the file itself, that is better: it can be paused and resumed.
      const direct = (await routeFor(tab.url ?? msg.pageUrl)) === 'direct';
      return { source: 'sniffed', matchedSource: msg.quickSrc, options: [{ ...option(hit, 'element'), ...(direct ? {} : { browserAssist: true }) }] };
    }
  }
  let notice: string | undefined;
  if (isVideoSite(msg.pageUrl, st.settings.videoSites) || isVideoSite(tab?.url, st.settings.videoSites)) {
    // On a feed / profile / listing the hovered post, not the page (which yt-dlp can't read or
    // reads as some other video).
    const pageUrl =
      msg.postUrl && isVideoSite(msg.postUrl, st.settings.videoSites) ? msg.postUrl : isVideoSite(msg.pageUrl, st.settings.videoSites) ? msg.pageUrl : tab!.url!;
    // Feeds and profiles of sites that read single posts only (LinkedIn, Instagram) are refused by
    // the app at once (`not_a_video_page`), without running yt-dlp.
    try {
      const reply = await native.request(
        { type: 'probeVideo', pageUrl, cookies: await cookieHeaderFor(pageUrl, !!tab?.incognito), userAgent: userAgent() },
        { timeoutMs: 60_000 },
      );
      const options: VideoOption[] = (reply.formats ?? []).map((f) => ({
        id: `fmt:${f.id}`,
        label: f.label,
        group: f.kind === 'audio' ? 'audio' : 'video',
        formatId: f.id,
        ...(f.note ? { detail: f.note } : {}),
      }));
      if (options.length) return { source: 'probe', pageUrl, ...(reply.title ? { title: reply.title } : {}), options, ...picked(options) };
      notice = t('videoNoFormats');
    } catch (e) {
      notice = noticeFor(e as NativeError);
    }
  }
  const media = tab?.id !== undefined ? visibleMedia(await getTabMedia(tab.id)) : [];
  // The hovered video first: on a feed the tab also holds other posts' and autoplaying ads'
  // streams, and the largest of those is rarely the one the user pointed at.
  const sources = (msg.sources ?? []).map(source => {
    const hit = playingMedia(media, source.url);
    return hit ? { ...source, url: hit.url } : source;
  });
  // An unobserved player endpoint is not a downloadable file.
  const usable = sources.filter(s => !playerEndpoint(s.url) || media.some(m => m.url === s.url));
  if (usable.length !== sources.length) {
    notice = media.length ? 'Select the detected video by size. The player link could not be matched.' :
      'Play the video for a few seconds, then reopen this menu.';
  }
  const own = elementMedia(usable, media, msg.pageUrl);
  const ownKeys = new Set(own.map((m) => m.key));
  const rest = media.filter((m) => !ownKeys.has(m.key)).sort((a, b) => rank(a) - rank(b) || (b.size ?? 0) - (a.size ?? 0));
  const incognito = !!tab?.incognito;
  let budget = EXPAND_MAX;
  const entries = (m: MediaItem, group: VideoOption['group']) =>
    (m.kind === 'hls' || m.kind === 'dash') && !locksAccount(m.url, m.frameUrl, msg.pageUrl, tab?.url) && budget-- > 0
      ? expandStream(m, group, msg.pageUrl, incognito) : Promise.resolve([option(m, group, permalinkTitle(tab?.url) || permalinkTitle(msg.pageUrl) || videoTitle(msg.title, tab?.title))]);
  const expanded = await Promise.all([...own.map((m) => entries(m, 'element')), ...rest.map((m) => entries(m, 'stream'))]);
  // Streams through the browser: at the end, for when Prism's own try fails later on.
  const streams: VideoOption[] = [];
  const options = expanded.flat().flatMap(o => {
    const hit = media.find(m => m.url === o.stream?.url);
    if (!hit || !eligible(hit, msg.pageUrl, tab, st.settings.excludedSites)) return [o];
    if (hit.streamKind !== 'direct') {
      streams.push({ ...o, id: 'assist:' + o.id, label: 'Browser assist · ' + o.label, detail: 'Start in Prism • keep browser open', group: 'stream', browserAssist: true });
      return [o];
    }
    return [{ ...o, id: 'assist:' + o.id, label: 'Browser assist · ' + o.label, detail: 'Start in Prism • keep browser open', browserAssist: true }, { ...o, label: DIRECT_LABEL + o.label }];
  });
  options.push(...streams);
  return { source: 'sniffed', options, ...(notice ? { notice } : {}), ...picked(options) };
}

/** The quality picked in the menu, else the one for one click. */
async function choiceOf(o: VideoOption): Promise<StreamChoice> {
  const quality = o.stream?.quality ? { quality: o.stream.quality } : {};
  if (o.stream?.variantIndex !== undefined) return { variantIndex: o.stream.variantIndex, ...quality };
  const preferred = normalizeQuality((await api.storage.local.get(QUALITY_KEY))[QUALITY_KEY]);
  return preferred ? { maxHeight: preferred } : {};
}

/** The app may have to start (8 s) and then tries the link for up to 10 s before it answers. */
const DIRECT_FIRST_TIMEOUT_MS = 25_000;
const PLAY_FIRST = 'Play the video for a few seconds, then try again.';

export async function sendVideo(pageUrl: string, title: string, option: VideoOption, tab: chrome.tabs.Tab | undefined, popupMedia?: MediaItem, sent?: SentRef): Promise<{ queued?: boolean }> {
  const incognito = !!tab?.incognito;
  const page = tab?.url ?? pageUrl;
  const done = () => void (incognito ? undefined : rememberSent(sent));
  // Known to be sent before, and chosen all the same: don't ask a second time.
  const again = !incognito && !!sent && (await sentAt(sent)) !== undefined;
  const throughBrowser = async (m: MediaItem) => ({ queued: await enqueueAssist(m, title, pageUrl, { onDone: done, again, ...(tab ? { tab } : {}), ...(m.streamKind === 'direct' ? {} : { choice: await choiceOf(option) }) }) });
  title = permalinkTitle(tab?.url) || permalinkTitle(pageUrl) || videoTitle(title) || await tabVideoTitle(tab) || title;
  if (option.browserAssist) {
    const hit = tab?.id === undefined ? undefined : (await getTabMedia(tab.id)).find(m => m.url === option.stream?.url);
    if (!hit || !eligible(hit, pageUrl, tab, (await getState()).settings.excludedSites)) throw new Error('Reload the player and try again');
    return throughBrowser(hit);
  }
  if (!popupMedia && !option.formatId && option.stream && incognito && playerEndpoint(option.stream.url)) throw new Error(PLAY_FIRST);
  // Playback may redirect after the floating menu has already been rendered.
  // Resolve only the selected source, never another rendition or an ad.
  if (!popupMedia && !option.formatId && option.stream?.kind === 'direct' && tab?.id !== undefined && !incognito) {
    const source = option.stream.url;
    const excluded = (await getState()).settings.excludedSites;
    const lookup = async () => playingMedia(visibleMedia(await getTabMedia(tab.id!)), source);
    let hit = await lookup();
    const playerLink = playerEndpoint(source);
    for (let i = 0; playerLink && !hit && i < 6; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      hit = await lookup();
    }
    if (!hit && playerLink) throw new Error(PLAY_FIRST);
    if (hit && (playerLink || eligible(hit, pageUrl, tab, excluded))) {
      option = { ...option, stream: streamOf(named(hit, option.stream.quality)!) };
      if (eligible(hit, pageUrl, tab, excluded)) popupMedia = hit;
    }
  }
  // A stream chosen in the page's menu: the browser fetches it if the site refuses the app.
  if (!popupMedia && !option.formatId && option.stream && option.stream.kind !== 'direct' && tab?.id !== undefined && !incognito) {
    const hit = (await getTabMedia(tab.id)).find((m) => m.url === option.stream!.url);
    if (hit && eligible(hit, pageUrl, tab, (await getState()).settings.excludedSites)) popupMedia = hit;
  }
  // Known to refuse the app: don't make the user wait for the same answer again.
  if (popupMedia && !option.label.startsWith(DIRECT_LABEL) && (await routeFor(page)) === 'assist') {
    try {
      return await throughBrowser(popupMedia);
    } catch (e) {
      await rememberRoute(page, undefined);
      throw e;
    }
  }
  const msg: VideoRequest = option.formatId
    ? {
        type: 'video',
        pageUrl,
        title,
        formatId: option.formatId,
        formatLabel: option.label,
        streams: [],
        cookies: await cookieHeaderFor(pageUrl, incognito),
        userAgent: userAgent(),
        incognito,
      }
    : {
        type: 'video',
        pageUrl,
        title,
        streams: option.stream ? [option.stream] : [],
        cookies: option.stream ? await cookieHeaderFor(option.stream.url, incognito) : '',
        userAgent: userAgent(),
        incognito,
      };
  if (popupMedia) {
    msg.popupAssist = true;
    void sendSubtitles(popupMedia, tab);
  }
  const reply = await native.request(msg, { timeoutMs: popupMedia ? DIRECT_FIRST_TIMEOUT_MS : actionTimeout() });
  if (popupMedia && reply.accepted === false && reply.browserOnly === true) {
    const r = await throughBrowser(popupMedia);
    await rememberRoute(page, 'assist');
    return r;
  }
  if (reply.accepted === false) throw new Error(t('videoDeclined'));
  if (popupMedia && reply.verified) await rememberRoute(page, 'direct');
  done();
  return {};
}

/** For a file the app fetches itself; it keeps them until the video is there. */
async function sendSubtitles(m: MediaItem, tab: chrome.tabs.Tab | undefined): Promise<void> {
  try {
    if (!normalizeAssist((await api.storage.local.get(ASSIST_KEY))[ASSIST_KEY]).subtitles) return;
    const files = await subtitlesFor(tab, m);
    if (files.length) await native.request({ type: 'subtitles', url: m.url, files }, { timeoutMs: 10000 });
  } catch (e) {
    console.debug('[prism] no subtitles:', e);
  }
}

/**
 * A page picked from a list, as far as the app can fetch its video itself: by the page's address on
 * the sites it knows, else by the stream found on the opened page. False: not without the browser.
 */
export async function sendPickedPage(media: MediaItem | undefined, page: string, title: string, tab?: chrome.tabs.Tab): Promise<boolean> {
  if (media) {
    if (media.streamKind === 'direct') return false;
    const preferred = normalizeQuality((await api.storage.local.get(QUALITY_KEY))[QUALITY_KEY]);
    // The manifest's own list of qualities: the app reads it.
    const options = preferred ? await expandStream(media, 'element', page, false) : [option(media, 'stream', title)];
    await sendVideo(page, title, preferredOption(options, preferred) ?? options[0]!, tab);
    return true;
  }
  if (!isVideoSite(page, (await getState()).settings.videoSites)) return false;
  const res = await videoOptions({ pageUrl: page, title, quick: true }, undefined);
  const pick = res.options.find((o) => o.id === res.pickId) ?? res.options.find((o) => o.group === 'video');
  if (!pick) throw new Error(res.notice ?? t('videoNoFormats'));
  await sendVideo(res.pageUrl ?? page, res.title ?? title, pick, undefined);
  return true;
}

const sentRef = (m: MediaItem, page: string, title = ''): SentRef => ({ page, title, src: m.originalUrl ?? m.url });

/**
 * The media the browser received for a page's `<video src>`, sent like the video button does (direct
 * first, then through the browser). False when the tab has none for it: the caller sends the address
 * itself, unless it is only a player address, which can never be downloaded.
 */
export async function sendPlayingMedia(src: string, pageUrl: string, tab: chrome.tabs.Tab | undefined): Promise<boolean> {
  const hit = tab?.id === undefined ? undefined : playingMedia(visibleMedia(await getTabMedia(tab.id)), src);
  if (!hit) {
    if (playerEndpoint(src)) throw new Error(PLAY_FIRST);
    return false;
  }
  const fallback = eligible(hit, pageUrl, tab, (await getState()).settings.excludedSites) ? hit : undefined;
  await sendVideo(pageUrl, tab?.title ?? '', option(hit, 'element'), tab, fallback, sentRef(hit, tab?.url ?? pageUrl, tab?.title));
  return true;
}

/** Popup "Download" on a sniffed media item. */
export async function downloadMedia(tabId: number, key: string, browserAssist = false): Promise<{ queued?: boolean }> {
  const tab = await tabInfo(tabId);
  const m = (await getTabMedia(tabId)).find((x) => x.key === key);
  if (!m) throw new Error(t('mediaGone'));
  // The tab's title without "(3) " and " | Facebook"; the stream's name when the tab names only the site (#321).
  const title = videoTitle(await tabVideoTitle(tab), m.name) || m.name;
  const page = tab?.url ?? m.frameUrl ?? '';
  const fallback = eligible(m, page, tab, (await getState()).settings.excludedSites) ? m : undefined;
  return sendVideo(page, title, { browserAssist, id: `s:${m.key}`, label: mediaLabel(m), group: 'stream', stream: streamOf(m) }, tab, fallback, sentRef(m, page, title));
}
