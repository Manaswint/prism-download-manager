/**
 * Browser-assisted downloads, one after another: the browser fetches one file at a time and the
 * rest wait. The list outlives the browser; what Prism already has of a file is kept, too.
 */
import { api } from '../shared/api';
import { ASSIST_KEY, type AssistSettings, clock, inHours, normalizeAssist } from '../shared/assist-settings';
import type { MediaItem } from '../shared/media';
import type { AssistJob, PickedPage } from '../shared/messages';
import type { SubtitleFile } from '../shared/protocol';
import { t } from '../shared/i18n';
import { isExcluded } from '../shared/rules';
import { Interrupted, PAUSE, type Resume, assist, dropSession, eligible, resumeAssist, savedProblem, wantedByApp } from './assist';
import { type StreamChoice, assistStream, resumeStream } from './assist-stream';
import { alertDone, alertFailed } from './alerts';
import { freshMedia, preferredMedia } from './fresh';
import { renewLinks } from './renew';
import { fileSavedAt, rememberFile, rememberPage, rememberSent, routeFor } from './memory';
import { QUALITY_KEY, normalizeQuality } from '../shared/quality';
import { native } from './native';
import { subtitlesFor } from './page-player';
import { tabVideoTitle } from './page-title';
import { playingMedia } from './player';
import { getTabMedia } from './sniffer';
import { getState } from './state';
import { visitPage } from './visit';

const QUEUE_KEY = 'prism.queue';

interface Job extends Omit<AssistJob, 'canPause' | 'startsAt'> {
  /** Missing until a page picked from a list has been opened. */
  media?: MediaItem;
  /** The address of the page the video is on. */
  page: string;
  /** Started by hand: the hours don't matter. */
  now?: boolean;
  /** Nobody waits for it: no window in Prism asks to confirm. */
  unattended?: boolean;
  resume?: Resume;
  // From here on only while the browser runs.
  tabId?: number;
  abort: AbortController;
  /** Asked for early: the page may be gone when the download's turn comes. */
  subtitles?: Promise<SubtitleFile[]>;
  onDone?: () => void;
  /** Wanted although this file was downloaded before. */
  again?: boolean;
  /** Which quality of a stream. */
  choice?: StreamChoice;
  /** Its first copy didn't play: that one in Prism, which the next replaces. */
  damaged?: string;
}

/** Sends what a picked page plays when the browser can't fetch it itself (video.ts). */
type PageSender = (media: MediaItem | undefined, page: string, title: string, tab?: chrome.tabs.Tab) => Promise<boolean>;
let sendPage: PageSender = async () => false;

const jobs: Job[] = [];
let settings: AssistSettings = normalizeAssist(undefined);
const listeners = new Set<() => void>();
let announced = 0;

export function onAssistChanged(cb: () => void): void {
  listeners.add(cb);
}

/** Progress comes with every block: tell the popup at most twice a second, state changes at once. */
function changed(now = true): void {
  if (now) save();
  else if (Date.now() - announced < 500) return;
  announced = Date.now();
  for (const cb of listeners) cb();
}

// ---- kept over a restart --------------------------------------------------------------------

let saving: Promise<unknown> = Promise.resolve();

/** Everything but links: signed ones expire, and are asked for again. */
function save(): void {
  const kept = jobs.filter((j) => j.state !== 'checking').map(({ id, title, state, received, size, error, media, page, now, unattended, resume, again, choice, damaged }) => ({
    id, title, state, received, size, error, page, now, unattended, resume, again, choice, damaged,
    ...(media ? { media: { ...media, url: '', key: '', headers: undefined, frameUrl: undefined } } : {}),
  }));
  saving = saving.then(() => (kept.length ? api.storage.local.set({ [QUEUE_KEY]: kept }) : api.storage.local.remove(QUEUE_KEY)))
    .catch((e) => console.debug('[prism] queue not saved:', e));
}

/** Reads the list once, before anything else happens to it. */
let loading: Promise<void> | undefined;
function loaded(): Promise<void> {
  return (loading ??= (async () => {
    const r = await api.storage.local.get([QUEUE_KEY, ASSIST_KEY]).catch(() => ({}) as Record<string, unknown>);
    settings = normalizeAssist(r[ASSIST_KEY]);
    const kept = Array.isArray(r[QUEUE_KEY]) ? (r[QUEUE_KEY] as Job[]) : [];
    for (const j of kept) {
      if (!j || typeof j.id !== 'string' || typeof j.page !== 'string') continue;
      // It was running when the browser closed: next in line.
      const state = j.state === 'running' ? 'waiting' : j.state;
      jobs.push({ ...j, state, unattended: true, abort: new AbortController(), ...(j.state === 'running' ? { now: true } : {}) });
    }
  })());
}

// ---- the list -------------------------------------------------------------------------------

const due = (j: Job) => j.state === 'waiting' && (!!j.now || inHours(settings));

export function assistJobs(): AssistJob[] {
  return jobs.map((j) => ({
    id: j.id, title: j.title, state: j.state, received: j.received,
    ...(j.size ? { size: j.size } : {}), ...(j.error ? { error: j.error } : {}),
    ...(j.state === 'running' && j.resume ? { canPause: true } : {}),
    ...(j.state === 'waiting' && !due(j) ? { startsAt: clock(settings.from) } : {}),
  }));
}

const busy = () => jobs.some((j) => j.state === 'running');

function remove(job: Job): void {
  const i = jobs.indexOf(job);
  if (i >= 0) jobs.splice(i, 1);
}

/** Starts one job; resolves once Prism has it, and goes on with the next when its file is through. */
async function start(job: Job): Promise<void> {
  job.state = 'running';
  delete job.error;
  job.abort = new AbortController();
  const { signal } = job.abort;
  if (!job.resume) job.received = 0;
  changed();
  try {
    const { done, session, print } = (await goOn(job, signal)) ?? (await begin(job, signal));
    changed();
    void done.then(() => finished(job, session, print), (e: Error) => fail(job, e)).finally(next);
  } catch (e) {
    fail(job, e as Error);
    next();
    throw e;
  }
}

interface Running {
  done: Promise<void>;
  session?: string;
  print?: string;
}

function optionsFor(job: Job, signal: AbortSignal) {
  // The page is opened once at most: if its link is refused as well, more of them won't help. Not
  // for a click that is still waiting for its answer: there the user can reload the page.
  let opened = false;
  return {
    signal,
    limit: () => {
      const own = settings.limit * 1024;
      return Date.now() < easedUntil ? Math.min(own || Infinity, EASED_RATE) : own;
    },
    ...(job.damaged ? { replaces: job.damaged } : {}),
    onProgress: (n: number, size?: number) => {
      job.received = n;
      if (size) job.size = size;
      changed(false);
    },
    fresh: async () => {
      const mayOpen = !opened && (!!job.unattended || !!job.resume);
      opened ||= mayOpen;
      const wanted = { media: job.media!, page: job.page, mayOpen, ...(job.tabId !== undefined ? { tabId: job.tabId } : {}) };
      const m = await freshMedia(wanted, signal);
      if (!m) return undefined;
      const { originalUrl } = job.media!;
      return (job.media = { ...m, ...(originalUrl ? { originalUrl } : {}) });
    },
  };
}

/** With what Prism already has of the file, if it still does. */
async function goOn(job: Job, signal: AbortSignal): Promise<Running | undefined> {
  const { resume, media } = job;
  if (!resume || !media) return undefined;
  const r = await (resume.stream ? resumeStream(resume, media, job.page, optionsFor(job, signal)) : resumeAssist(media.url, resume, optionsFor(job, signal)));
  if (r) return { ...r, session: resume.session, ...(resume.print ? { print: resume.print } : {}) };
  delete job.resume;
  job.received = 0;
  return undefined;
}

/** Files of which the user has been told that they have them: the next attempt is meant. */
const warned = new Set<string>();

async function begin(job: Job, signal: AbortSignal): Promise<Running> {
  if (!job.media && (await findVideo(job, signal))) return { done: Promise.resolve() };
  // The link may have been signed again while the job waited.
  if (job.tabId !== undefined && job.media!.originalUrl) {
    job.media = playingMedia(await getTabMedia(job.tabId), job.media!.originalUrl) ?? job.media;
  }
  const options = optionsFor(job, signal);
  if (!job.media!.url && !(await options.fresh())) throw new Error('The page gave no link to the video. Open it, play the video and download it there.');
  if (job.media!.streamKind !== 'direct') {
    const { session, done } = await assistStream(job.media!, job.title, job.page, job.choice ?? {}, {
      ...options,
      ...(job.unattended ? { unattended: true } : {}),
      onResumable: (resume) => {
        job.resume = resume;
      },
    });
    void giveSubtitles(job, session);
    return { done, session };
  }
  const { session, done, size, print } = await assist(job.media!, job.title, job.page, {
    ...options,
    ...(job.unattended ? { unattended: true } : {}),
    onFile: async (file) => {
      const at = job.again || warned.has(file) ? undefined : await fileSavedAt(file);
      if (at === undefined) return;
      warned.add(file);
      throw new Error(t('sameFile', new Date(at).toLocaleDateString()));
    },
    onResumable: (resume) => {
      job.resume = resume;
    },
  });
  job.size = size;
  await giveSubtitles(job, session);
  return { done, session, ...(print ? { print } : {}) };
}

/** An app that doesn't know them saves the video alone. */
async function giveSubtitles(job: Job, session: string): Promise<void> {
  const files = (await job.subtitles) ?? [];
  if (files.length) void native.request({ type: 'subtitles', session, files }, { timeoutMs: 10000, noLaunch: true }).catch(() => {});
}

/** Opens a picked page and takes its video. True when Prism downloads it by itself. */
async function findVideo(job: Job, signal: AbortSignal): Promise<boolean> {
  if (await sendPage(undefined, job.page, job.title)) return true;
  const preferred = normalizeQuality((await api.storage.local.get(QUALITY_KEY).catch(() => ({}) as Record<string, unknown>))[QUALITY_KEY]);
  return visitPage(job.page, signal, async ({ media: playing, tab, sources }) => {
    const st = await getState();
    job.title = (await tabVideoTitle(tab)) || job.title;
    // Prism fetches a stream itself where the site lets it.
    if (playing.streamKind !== 'direct' && (await routeFor(job.page)) !== 'assist' && (await sendPage(playing, job.page, job.title, tab))) return true;
    const media = await preferredMedia(playing, sources, preferred, signal);
    if (media.streamKind !== 'direct' && preferred) job.choice = { maxHeight: preferred };
    if (!eligible(media, job.page, tab, st.settings.excludedSites)) {
      if (await sendPage(media, job.page, job.title, tab)) return true;
      throw new Error('This video can’t be downloaded from a list. Open its page and download it there.');
    }
    job.media = media;
    job.onDone = () => void rememberSent({ page: tab.url ?? job.page, title: job.title, src: media.originalUrl ?? media.url });
    if (settings.subtitles) {
      job.subtitles = subtitlesFor(tab, media).catch(() => []);
      await job.subtitles;
    }
    changed();
    return false;
  });
}

/** Prism has every byte: the next one can start while it looks whether the video plays. */
async function finished(job: Job, session?: string, print?: string): Promise<void> {
  if (session) {
    job.state = 'checking';
    changed();
    void savedProblem(session).then((problem) => {
      if (problem === undefined) {
        if (print) void rememberFile(print);
        void rememberPage(job.page);
        remove(job);
        job.onDone?.();
        alertDone(job.id, job.title, jobs.some((j) => j.state === 'running' || due(j)));
      } else {
        delete job.resume;
        job.received = 0;
        if (problem.again && !job.damaged) {
          // Damaged on its way, most likely: once more, before anyone has to ask.
          job.damaged = session;
          job.again = true;
          job.unattended = true;
          job.now = true;
          job.state = 'waiting';
          return next();
        }
        if (problem.again) job.damaged = session;
        job.state = 'failed';
        job.error = problem.error;
        alertFailed(job.id, job.title, problem.error);
      }
      changed();
    });
  } else {
    remove(job);
    job.onDone?.();
  }
}

function fail(job: Job, e: Error): void {
  const paused = job.abort.signal.aborted && job.abort.signal.reason === PAUSE;
  if (job.abort.signal.aborted && !paused) {
    // Cancelled while it was between two states: Prism may still hold it.
    if (job.resume) void dropSession(job.resume.session);
    return remove(job);
  }
  if (e instanceof Interrupted && e.why !== 'lost') {
    // Paused in Prism, or Prism was closed: it goes on when it is started there again.
    if (e.why === 'away') away = true;
    job.state = 'paused';
    return;
  }
  if (!(e instanceof Interrupted) && !paused) delete job.resume;
  job.state = paused ? 'paused' : 'failed';
  if (paused) return;
  job.error = e.message;
  // One that was just clicked says so there.
  if (job.unattended || job.resume) alertFailed(job.id, job.title, e.message);
}

/** A video in the browser waits for its data: until then the downloads here go slowly. */
let easedUntil = 0;
const EASED_RATE = 150 * 1024;
export function easeAssist(ms: number): void {
  easedUntil = Date.now() + ms;
}

/** Prism was closed: the next in line must not open it again. */
let away = false;

/** Paused here, started again in Prism: goes on. */
async function syncWithApp(): Promise<void> {
  const held = jobs.filter((j) => j.resume && j.state !== 'running' && j.state !== 'checking');
  const { wanted, links } = await wantedByApp(held.map((j) => j.resume!.session)).catch(() => ({ wanted: [] as string[], links: [] }));
  if (links.length) void renewLinks(links);
  for (const j of held) if (wanted.includes(j.resume?.session ?? '')) await goOnNow(j).catch(() => {});
}

function next(): void {
  const waiting = busy() || away ? undefined : jobs.find(due);
  if (waiting) void start(waiting).catch(() => {});
  else changed();
}

/** Starts what is due: every minute, and when the browser starts. */
export async function runQueue(): Promise<void> {
  await loaded();
  await syncWithApp();
  if (!busy() && jobs.some(due)) next();
}

const newId = () => `a${crypto.randomUUID().slice(0, 8)}`;

export interface AssistRequest {
  tab?: chrome.tabs.Tab;
  onDone?: () => void;
  again?: boolean;
  choice?: StreamChoice;
}

/** Resolves true when the download waits for others, false when it has started. Throws if it can't start. */
export async function enqueueAssist(media: MediaItem, title: string, pageUrl: string, { tab, onDone, again, choice }: AssistRequest = {}): Promise<boolean> {
  await loaded();
  const job: Job = {
    id: newId(), title, state: 'waiting', received: 0, media, page: tab?.url ?? pageUrl, abort: new AbortController(),
    ...(tab?.id !== undefined ? { tabId: tab.id } : {}), ...(onDone ? { onDone } : {}), ...(again ? { again } : {}), ...(choice ? { choice } : {}),
  };
  // A failed attempt at the same file is replaced, not listed twice.
  for (const j of jobs.filter((j) => j.state === 'failed' && j.title === title)) cancelJob(j);
  jobs.push(job);
  if (settings.subtitles) job.subtitles = subtitlesFor(tab, media).catch(() => []);
  if (busy() || !due(job)) {
    job.unattended = true;
    changed();
    return true;
  }
  try {
    await start(job);
  } catch (e) {
    // Said where it was clicked; the list keeps only failures nobody was told about.
    if (job.state !== 'paused') remove(job);
    changed();
    throw e;
  }
  return false;
}

/** Pages picked from a list: each is opened when its turn comes. */
export async function enqueuePages(pages: PickedPage[]): Promise<number> {
  await loaded();
  const fresh = pages.filter((p) => !jobs.some((j) => j.page === p.url));
  for (const p of fresh) {
    jobs.push({ id: newId(), title: p.title || new URL(p.url).pathname, state: 'waiting', received: 0, page: p.url, unattended: true, abort: new AbortController() });
  }
  changed();
  next();
  return fresh.length;
}

/** What a content script may add: pages of the site it is on. */
export async function pickedPages(pages: unknown, tab: chrome.tabs.Tab | undefined): Promise<PickedPage[]> {
  if (!Array.isArray(pages) || !tab?.url || tab.incognito) return [];
  const host = new URL(tab.url).host;
  const excluded = (await getState()).settings.excludedSites;
  return pages.slice(0, 100).flatMap((p: Partial<PickedPage> | null) => {
    if (typeof p?.url !== 'string' || !URL.canParse(p.url)) return [];
    const u = new URL(p.url);
    if (!/^https?:$/.test(u.protocol) || u.host !== host || isExcluded([u.href], excluded)) return [];
    return [{ url: u.href, title: typeof p.title === 'string' ? p.title.slice(0, 200) : '' }];
  });
}

function cancelJob(job: Job): void {
  const running = job.state === 'running';
  job.abort.abort();
  if (running) return;
  if (job.resume && job.state !== 'checking') void dropSession(job.resume.session);
  remove(job);
}

export async function cancelAssist(id: string): Promise<void> {
  await loaded();
  const job = jobs.find((j) => j.id === id);
  if (job) cancelJob(job);
  changed();
}

export async function pauseAssist(id: string): Promise<void> {
  await loaded();
  const job = jobs.find((j) => j.id === id);
  if (job?.state === 'running' && job.resume) job.abort.abort(PAUSE);
  else if (job?.state === 'waiting') job.state = 'paused';
  changed();
}

/** Again after a failure, on after a pause, or now instead of at the set hour. */
export async function retryAssist(id: string): Promise<void> {
  await loaded();
  const job = jobs.find((j) => j.id === id && (j.state === 'failed' || j.state === 'paused' || j.state === 'waiting'));
  if (!job) return;
  // Asked for by hand: Prism may be opened for it.
  if (job.resume) await native.request({ type: 'status' }, { timeoutMs: 15000 }).catch(() => {});
  await goOnNow(job);
}

async function goOnNow(job: Job): Promise<void> {
  if (!jobs.includes(job) || job.state === 'running' || job.state === 'checking') return;
  job.state = 'waiting';
  job.now = true;
  if (busy()) changed();
  else await start(job);
}

// ---- warning before the browser closes ----------------------------------------------------

let guarded: number | undefined;

const setGuard = (tabId: number, on: boolean) => api.tabs.sendMessage(tabId, { kind: 'assistGuard', on }, { frameId: 0 }).catch(() => {});

/** One that can't go on later ends with the browser: a tab asks before it closes meanwhile. */
async function updateGuard(): Promise<void> {
  if (!jobs.some((j) => j.state === 'running' && !j.resume)) {
    if (guarded !== undefined) void setGuard(guarded, false);
    guarded = undefined;
    return;
  }
  if (guarded !== undefined) return;
  guarded = jobs.find((j) => j.state === 'running' && j.tabId !== undefined)?.tabId;
  if (guarded === undefined) guarded = (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (guarded !== undefined) void setGuard(guarded, true);
}

export function initAssistQueue(sender: PageSender): void {
  sendPage = sender;
  onAssistChanged(() => void updateGuard());
  void runQueue();
  native.onResult((ok) => {
    if (!ok || !away) return;
    away = false;
    void runQueue();
  });
  setInterval(() => {
    if (!away && native.connected) void loaded().then(syncWithApp);
  }, 5000);
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[ASSIST_KEY]) return;
    settings = normalizeAssist(changes[ASSIST_KEY].newValue);
    void runQueue().then(() => changed());
  });
  api.webNavigation?.onDOMContentLoaded.addListener((d) => {
    if (d.frameId === 0 && d.tabId === guarded) void setGuard(d.tabId, true);
  });
  api.tabs.onRemoved.addListener((tabId) => {
    for (const j of jobs) if (j.tabId === tabId) delete j.tabId;
    if (tabId !== guarded) return;
    guarded = undefined;
    void updateGuard();
  });
}
