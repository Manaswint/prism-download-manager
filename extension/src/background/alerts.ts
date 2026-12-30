/** Tells in the browser when a download is through or failed, with a button to try again. */
import { api } from '../shared/api';
import { ALERTS_KEY, normalizeAlerts } from '../shared/alerts';
import { t } from '../shared/i18n';
import { native } from './native';

const PREFIX = 'prism';
const POLL_MS = 10_000;

async function show(from: 'job' | 'app', what: string, ok: boolean, name: string, message = ''): Promise<void> {
  const want = normalizeAlerts((await api.storage.local.get(ALERTS_KEY).catch(() => ({}) as Record<string, unknown>))[ALERTS_KEY]);
  if (want === 'off' || (ok && want === 'failed')) return;
  const id = [PREFIX, ok ? 'ok' : 'bad', from, what].join(':');
  const buttons = ok ? [{ title: t('openPrism') }] : [{ title: t('retry') }, { title: t('openPrism') }];
  const options = { type: 'basic', iconUrl: api.runtime.getURL('icons/icon-128.png'), title: ok ? t('alertDone') : t('alertFailed'), message: name, contextMessage: message.slice(0, 200) } as const;
  // Firefox has no buttons and refuses them.
  await Promise.resolve(api.notifications?.create(id, { ...options, buttons }))
    .catch(() => api.notifications?.create(id, options))
    .catch((e: Error) => console.debug('[prism] no alert:', e.message));
}

/** Finished while others wait: told together at the end. */
let through = 0;

export function alertDone(id: string, title: string, moreWait: boolean): void {
  through++;
  if (moreWait) return;
  const n = through;
  through = 0;
  void show('job', id, true, n > 1 ? t('alertManyDone', String(n)) : title);
}

export function alertFailed(id: string, title: string, error: string): void {
  void show('job', id, false, title, error);
}

// ---- downloads Prism makes itself ---------------------------------------------------------

/** Where Prism's list of finished downloads was read up to. */
let last: number | undefined;

export async function lookForOutcomes(): Promise<void> {
  const r = await native.request({ type: 'outcomes', ...(last === undefined ? {} : { since: last }) }, { timeoutMs: 4000, noLaunch: true }).catch(() => undefined);
  if (r?.last === undefined) return;
  // Prism was started again and counts from the beginning.
  const fresh = last !== undefined && r.last >= last ? (r.outcomes ?? []) : [];
  last = r.last;
  const own = fresh.filter((o) => !o.assist);
  const done = own.filter((o) => o.ok);
  if (done.length) void show('app', done[0]!.id, true, done.length > 1 ? t('alertManyDone', String(done.length)) : done[0]!.name);
  for (const o of own.filter((x) => !x.ok).slice(-3)) void show('app', o.id, false, o.name, o.error ?? '');
}

export function initAlerts(retryJob: (id: string) => Promise<void>): void {
  setInterval(() => {
    if (native.connected) void lookForOutcomes();
  }, POLL_MS);
  const act = async (id: string, button?: number) => {
    const [prefix, state, from, ...what] = id.split(':');
    if (prefix !== PREFIX) return;
    void api.notifications.clear(id);
    if (state !== 'bad' || button !== 0) await native.request({ type: 'open', page: 'main' }, { timeoutMs: 12_000 });
    else if (from === 'job') await retryJob(what.join(':'));
    else await native.request({ type: 'retry', downloadId: what.join(':') }, { timeoutMs: 12_000 });
  };
  const quietly = (id: string, button?: number) => void act(id, button).catch((e: Error) => console.debug('[prism] alert:', e.message));
  api.notifications?.onClicked.addListener((id) => quietly(id));
  api.notifications?.onButtonClicked?.addListener(quietly);
}
