import { tabVideoTitle } from './page-title';
import { eligible } from './assist';
/**
 * Background entry (Chromium service worker / Firefox event page).
 * All listeners are registered synchronously at top level.
 */
import { IS_FIREFOX, api } from '../shared/api';
import type { NativeError } from '../shared/correlator';
import type { ActionResult, InternalMessage, PopupState } from '../shared/messages';
import { streamRowCount, visibleMedia } from '../shared/media';
import { initLanguage, onLanguageChange, t } from '../shared/i18n';
import { PROTOCOL_VERSION } from '../shared/protocol';
import { normalizeSettings } from '../shared/settings';
import { reflectConnection, setTabCount } from './badge';
import { bypass, initChromiumCapture, initFirefoxCapture, lastCapture } from './capture';
import { collectAndSend } from './collect';
import { EXTENSION_VERSION, actionTimeout, detectBrowser, tabInfo, userAgent } from './context';
import { createMenus, handleMenuClick, initMenus, sendSingleLink } from './menus';
import { native } from './native';
import { initRequestTracking } from './requests';
import { clearTab, getTabMedia, initSniffer, onTabMediaChanged } from './sniffer';
import { applyAppSettings, getConnection, getState, markConnected, markFailure, onConnectionChange, updateState } from './state';
import { latestLinks } from './player';
import { isAllowedSender } from './sender';
import { downloadPlayingVideo, initShortcut } from './shortcut';
import { initAlerts } from './alerts';
import { ownedPages, spaceMissing } from './picked';
import { tabPreviews } from './previews';
import { reconnectTabs } from './reconnect';
import { visiting } from './visit';
import { assistJobs, cancelAssist, easeAssist, enqueuePages, initAssistQueue, onAssistChanged, pauseAssist, pickedPages, retryAssist, runQueue } from './assist-queue';
import { forgetAll, sentAt } from './memory';
import { downloadMedia, sendPickedPage, sendVideo, videoOptions } from './video';

export { isAllowedSender };

// ---- wiring -------------------------------------------------------------------

native.onResult((ok, err, reply) => {
  if (ok) {
    const app = reply?.app as { version?: string } | undefined;
    markConnected(app?.version);
  } else if (err) {
    markFailure(err);
  }
});
onConnectionChange(reflectConnection);
onLanguageChange(() => {
  void createMenus();
  reflectConnection(getConnection());
});
void initLanguage();

initRequestTracking();
initSniffer();
// An open popup follows the page: streams arriving while it's open, a navigation clearing the list.
onTabMediaChanged((tabId) => {
  api.runtime.sendMessage({ kind: 'mediaChanged', tabId }).catch(() => {});
});
if (IS_FIREFOX) initFirefoxCapture();
else {
  initChromiumCapture();
  void reconnectTabs().catch((e: Error) => console.debug('[prism] open tabs:', e.message));
}
initMenus();
initShortcut();
initAssistQueue(sendPickedPage);
initAlerts(retryAssist);
onAssistChanged(() => {
  api.runtime.sendMessage({ kind: 'assistChanged', jobs: assistJobs() }).catch(() => {});
});

// ---- hello / watchdog -----------------------------------------------------------

let installTypeOnce: Promise<string | undefined> | undefined;
/** `management.getSelf()` needs no permission (Chromium and Firefox). */
function installType(): Promise<string | undefined> {
  installTypeOnce ??= Promise.resolve()
    .then(() => api.management?.getSelf?.())
    .then((self) => self?.installType, () => undefined);
  return installTypeOnce;
}

async function hello(noLaunch = true, forceSettings = false): Promise<void> {
  const kind = await installType();
  const reply = await native.request(
    { type: 'hello', protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION, browser: detectBrowser(), userAgent: userAgent(), ...(kind ? { installType: kind } : {}) },
    { noLaunch, timeoutMs: noLaunch ? 4000 : 12000 },
  );
  await applyAppSettings(reply.settings, reply.app?.version, forceSettings, reply.language);
}

function helloQuietly(): void {
  hello().catch((e: NativeError) => console.debug('[prism] hello failed:', e.code, e.message));
}

api.runtime.onInstalled.addListener(() => {
  void createMenus();
  helloQuietly();
});
api.runtime.onStartup.addListener(() => {
  void createMenus();
  helloQuietly();
});
api.alarms?.create('prism-watchdog', { periodInMinutes: 1 });
api.alarms?.onAlarm.addListener((a) => {
  if (a.name !== 'prism-watchdog') return;
  helloQuietly();
  void runQueue();
});
// Worker (re)start: open the port right away so the first capture is warm.
helloQuietly();

// ---- internal messages ------------------------------------------------------------

async function handle(msg: InternalMessage, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (msg.kind) {
    case 'bypass':
      bypass.record(msg.url, Date.now());
      return { ok: true };
    case 'videoOptions':
      return videoOptions(msg, sender.tab);
    case 'videoDownload':
      return { ok: true, ...(await sendVideo(msg.pageUrl, msg.title, msg.option, sender.tab, undefined, msg.sent)) } satisfies ActionResult;
    case 'videoSent':
      return sender.tab?.incognito ? undefined : sentAt(msg.ref);
    case 'assistCancel':
      await cancelAssist(msg.id);
      return { ok: true } satisfies ActionResult;
    case 'assistPause':
      await pauseAssist(msg.id);
      return { ok: true } satisfies ActionResult;
    case 'queuePages': {
      const pages = await pickedPages(msg.pages, sender.tab);
      if (!pages.length) return { ok: false, error: t('nothingFound') } satisfies ActionResult;
      const space = msg.anyway ? undefined : await spaceMissing(pages);
      if (space) return { ok: false, space } satisfies ActionResult;
      return { ok: true, count: await enqueuePages(pages) } satisfies ActionResult;
    }
    case 'ownedPages':
      return sender.tab?.incognito ? [] : ownedPages(msg.urls);
    case 'buffering': {
      if (sender.tab?.id === undefined || visiting.has(sender.tab.id)) return { ok: true };
      const r = await native.request({ type: 'buffering' }, { timeoutMs: 4000, noLaunch: true });
      if (r.eased) easeAssist(20_000);
      return { ok: true };
    }
    case 'pickVideos': {
      const r = (await api.tabs.sendMessage(msg.tabId, { kind: 'startPicking' }, { frameId: 0 }).catch(() => undefined)) as ActionResult | undefined;
      return r?.count ? r : ({ ok: false, error: t('nothingFound') } satisfies ActionResult);
    }
    case 'assistRetry':
      await retryAssist(msg.id);
      return { ok: true } satisfies ActionResult;
    case 'forgetMemory':
      await forgetAll();
      return { ok: true } satisfies ActionResult;
    case 'popupState': {
      const [state, media, tab] = await Promise.all([getState(), getTabMedia(msg.tabId), tabInfo(msg.tabId)]);
      const visible = latestLinks(visibleMedia(media));
      const previews = visible.length ? await tabPreviews(msg.tabId, visible) : {};
      setTabCount(msg.tabId, streamRowCount(media));
      const assistKeys = visible.filter(m => eligible(m, tab?.url ?? '', tab, state.settings.excludedSites)).map(m => m.key);
      return { connection: getConnection(), media: visible, mediaTitle: visible.length ? await tabVideoTitle(tab) : '', assistKeys, previews, assistJobs: assistJobs(), state, ...(tab?.url ? { tabUrl: tab.url } : {}) } satisfies PopupState;
    }
    case 'refreshStatus':
      try {
        const r = await native.request({ type: 'status' }, { noLaunch: true, timeoutMs: 2500 });
        markConnected(r.app?.version);
        // Also refresh settings in the background.
        helloQuietly();
      } catch {
        /* state already updated by onResult */
      }
      return getConnection();
    case 'downloadMedia':
      return { ok: true, ...(await downloadMedia(msg.tabId, msg.key, msg.browserAssist)) } satisfies ActionResult;
    case 'clearMedia':
      clearTab(msg.tabId);
      return { ok: true } satisfies ActionResult;
    case 'collect': {
      const count = await collectAndSend(msg.tabId, msg.mode, msg.frameId);
      return { ok: true, count } satisfies ActionResult;
    }
    case 'setPaused':
      await updateState({ paused: msg.paused });
      return { ok: true };
    case 'openApp':
      await native.request({ type: 'open', page: msg.page ?? 'main' }, { timeoutMs: 12000 });
      return { ok: true };
    case 'syncSettings':
      await hello(false, true);
      return { ok: true, state: await getState() };
    case 'saveSettings':
      await updateState({ settings: normalizeSettings(msg.settings), settingsSource: 'local' });
      return { ok: true, state: await getState() };
    default:
      return { ok: false, error: 'unknown message' };
  }
}

api.runtime.onMessage.addListener((msg: InternalMessage, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || !('kind' in msg)) return false;
  // Our own broadcast to the popup (Firefox delivers it to the background page too).
  if (['mediaChanged', 'assistChanged'].includes((msg as { kind: string }).kind)) return false;
  if (!isAllowedSender(msg.kind, sender, api.runtime.id, api.runtime.getURL(''))) {
    sendResponse({ ok: false, error: 'unauthorized sender' } satisfies ActionResult);
    return false;
  }
  handle(msg, sender).then(
    (r) => sendResponse(r),
    (e: Error & { code?: string }) => sendResponse({ ok: false, error: e.message, code: e.code } satisfies ActionResult & { code?: string }),
  );
  return true;
});

// ---- debugging / e2e hooks (service worker global) ------------------------------------
Object.assign(globalThis, {
  __prism: {
    native,
    lastCapture,
    bypass,
    getConnection,
    getTabMedia,
    collectAndSend,
    sendSingleLink,
    handleMenuClick,
    downloadPlayingVideo,
    hello,
    actionTimeout,
    runQueue,
    assistJobs,
  },
});
