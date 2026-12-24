/**
 * Browser-assisted downloads, one after another: the browser fetches one file at a time and the
 * rest wait. The list lives as long as the browser does, as the transfers themselves do.
 */
import { api } from '../shared/api';
import type { MediaItem } from '../shared/media';
import type { AssistJob } from '../shared/messages';
import { assist } from './assist';
import { playingMedia } from './player';
import { getTabMedia } from './sniffer';

interface Job extends AssistJob {
  media: MediaItem;
  pageUrl: string;
  tabId?: number;
  abort: AbortController;
  onDone?: () => void;
}

const jobs: Job[] = [];
let counter = 0;
const listeners = new Set<() => void>();
let announced = 0;

export function onAssistChanged(cb: () => void): void {
  listeners.add(cb);
}

/** Progress comes with every block: tell the popup at most twice a second, state changes at once. */
function changed(now = true): void {
  if (!now && Date.now() - announced < 500) return;
  announced = Date.now();
  for (const cb of listeners) cb();
}

export function assistJobs(): AssistJob[] {
  return jobs.map(({ id, title, state, received, size, error }) => ({ id, title, state, received, ...(size ? { size } : {}), ...(error ? { error } : {}) }));
}

const busy = () => jobs.some((j) => j.state === 'running');
export const assistBusy = (): boolean => jobs.some((j) => j.state !== 'failed');

function remove(job: Job): void {
  const i = jobs.indexOf(job);
  if (i >= 0) jobs.splice(i, 1);
}

/** Starts one job; resolves once Prism has it, and goes on with the next when its file is through. */
async function start(job: Job): Promise<void> {
  job.state = 'running';
  delete job.error;
  job.received = 0;
  job.abort = new AbortController();
  changed();
  try {
    // The link may have been signed again while the job waited.
    if (job.tabId !== undefined && job.media.originalUrl) {
      job.media = playingMedia(await getTabMedia(job.tabId), job.media.originalUrl) ?? job.media;
    }
    const { done, size } = await assist(job.media, job.title, job.pageUrl, {
      signal: job.abort.signal,
      onProgress: (n) => {
        job.received = n;
        changed(false);
      },
    });
    job.size = size;
    changed();
    void done.then(
      () => {
        remove(job);
        job.onDone?.();
      },
      (e: Error) => fail(job, e),
    ).finally(next);
  } catch (e) {
    fail(job, e as Error);
    next();
    throw e;
  }
}

function fail(job: Job, e: Error): void {
  if (job.abort.signal.aborted) return remove(job);
  job.state = 'failed';
  job.error = e.message;
}

function next(): void {
  const waiting = busy() ? undefined : jobs.find((j) => j.state === 'waiting');
  if (waiting) void start(waiting).catch(() => {});
  else changed();
}

/** Resolves true when the download waits for others, false when it has started. Throws if it can't start. */
export async function enqueueAssist(media: MediaItem, title: string, pageUrl: string, tabId?: number, onDone?: () => void): Promise<boolean> {
  const job: Job = {
    id: `a${++counter}`, title, state: 'waiting', received: 0, media, pageUrl, abort: new AbortController(),
    ...(tabId !== undefined ? { tabId } : {}), ...(onDone ? { onDone } : {}),
  };
  // A failed attempt at the same file is replaced, not listed twice.
  for (const j of jobs.filter((j) => j.state === 'failed' && j.title === title)) remove(j);
  jobs.push(job);
  if (busy()) {
    changed();
    return true;
  }
  try {
    await start(job);
  } catch (e) {
    // Said where it was clicked; the list keeps only failures nobody was told about.
    remove(job);
    changed();
    throw e;
  }
  return false;
}

export function cancelAssist(id: string): void {
  const job = jobs.find((j) => j.id === id);
  if (!job) return;
  const running = job.state === 'running';
  job.abort.abort();
  if (!running) remove(job);
  changed();
}

export async function retryAssist(id: string): Promise<void> {
  const job = jobs.find((j) => j.id === id && j.state === 'failed');
  if (!job) return;
  job.state = 'waiting';
  if (busy()) changed();
  else await start(job);
}

// ---- warning before the browser closes ----------------------------------------------------

let guarded: number | undefined;

const setGuard = (tabId: number, on: boolean) => api.tabs.sendMessage(tabId, { kind: 'assistGuard', on }, { frameId: 0 }).catch(() => {});

/** The transfers end with the browser: one tab asks before it closes while any is running. */
async function updateGuard(): Promise<void> {
  if (!assistBusy()) {
    if (guarded !== undefined) void setGuard(guarded, false);
    guarded = undefined;
    return;
  }
  if (guarded !== undefined) return;
  guarded = jobs.find((j) => j.state !== 'failed' && j.tabId !== undefined)?.tabId;
  if (guarded === undefined) guarded = (await api.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (guarded !== undefined) void setGuard(guarded, true);
}

export function initAssistQueue(): void {
  onAssistChanged(() => void updateGuard());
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
