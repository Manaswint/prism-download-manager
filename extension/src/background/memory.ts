/**
 * What the extension remembers between visits, in this browser only: which sites refuse direct
 * downloads, and which videos were already sent. Nothing is kept from private windows.
 */
import { api } from '../shared/api';
import type { SentRef } from '../shared/messages';

const ROUTES_KEY = 'prism.routes';
const SENT_KEY = 'prism.sent';
const FILES_KEY = 'prism.files';
const PAGES_KEY = 'prism.pages';
const ROUTE_DAYS = 30;
const MAX_ROUTES = 200;
const MAX_SENT = 2000;

/** `assist`: the site refused the app and only the browser gets the file; `direct`: the app got it. */
export type Route = 'assist' | 'direct';
type Stored<T> = Record<string, T>;

// One write at a time: two downloads finishing together must not drop each other's entry.
let writing: Promise<unknown> = Promise.resolve();

async function readAll<T>(key: string): Promise<Stored<T>> {
  const v = (await api.storage.local.get(key))[key];
  return v && typeof v === 'object' ? (v as Stored<T>) : {};
}

function change<T>(key: string, max: number, at: (v: T) => number, edit: (all: Stored<T>) => void): Promise<void> {
  const run = writing.then(async () => {
    const all = await readAll<T>(key);
    edit(all);
    const kept = Object.entries(all).sort((a, b) => at(b[1]) - at(a[1])).slice(0, max);
    await api.storage.local.set({ [key]: Object.fromEntries(kept) });
  });
  writing = run.catch(() => {});
  return run.catch((e) => console.debug('[prism] not remembered:', e));
}

const hostOf = (page: string): string | undefined => {
  try {
    return new URL(page).hostname.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
};

export async function routeFor(page: string): Promise<Route | undefined> {
  const host = hostOf(page);
  const hit = host ? (await readAll<{ route: Route; at: number }>(ROUTES_KEY).catch(() => ({}) as Stored<{ route: Route; at: number }>))[host] : undefined;
  return hit && Date.now() - hit.at < ROUTE_DAYS * 86_400_000 ? hit.route : undefined;
}

/** `undefined` forgets the site: the next download tries the direct link first again. */
export async function rememberRoute(page: string, route: Route | undefined): Promise<void> {
  const host = hostOf(page);
  if (!host) return;
  await change<{ route: Route; at: number }>(ROUTES_KEY, MAX_ROUTES, (v) => v.at, (all) => {
    if (route) all[host] = { route, at: Date.now() };
    else delete all[host];
  });
}

/** A hash, not the address: the list says nothing about what was watched. Signed queries are left out. */
async function sentKey(ref: SentRef): Promise<string> {
  const page = ref.page.split('#')[0]!;
  let source = ref.title;
  if (ref.src && /^https?:/i.test(ref.src)) {
    const u = new URL(ref.src);
    source = u.origin + u.pathname;
  }
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${page}\n${source}`));
  return [...new Uint8Array(hash).subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function rememberSent(ref: SentRef | undefined): Promise<void> {
  if (!ref) return;
  const key = await sentKey(ref);
  await change<number>(SENT_KEY, MAX_SENT, (at) => at, (all) => {
    all[key] = Date.now();
  });
}

/** When this video was last sent to Prism (epoch ms). */
export async function sentAt(ref: SentRef): Promise<number | undefined> {
  return (await readAll<number>(SENT_KEY))[await sentKey(ref)];
}

const pageHash = async (url: string): Promise<string> => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.split('#')[0]!));
  return [...new Uint8Array(hash).subarray(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

/** The video of this page was saved. */
export async function rememberPage(page: string): Promise<void> {
  const key = await pageHash(page);
  await change<number>(PAGES_KEY, MAX_SENT, (at) => at, (all) => {
    all[key] = Date.now();
  });
}

/** Which of these pages' videos were saved. */
export async function savedPages(pages: string[]): Promise<boolean[]> {
  const all = await readAll<number>(PAGES_KEY);
  return Promise.all(pages.map(async (p) => (await pageHash(p)) in all));
}

/** A file that was saved, by the hash of its size and first bytes. */
export async function rememberFile(print: string): Promise<void> {
  await change<number>(FILES_KEY, MAX_SENT, (at) => at, (all) => {
    all[print] = Date.now();
  });
}

/** When this very file was saved, wherever it came from (epoch ms). */
export async function fileSavedAt(print: string): Promise<number | undefined> {
  return (await readAll<number>(FILES_KEY))[print];
}

export async function forgetAll(): Promise<void> {
  await writing;
  await api.storage.local.remove([ROUTES_KEY, SENT_KEY, FILES_KEY, PAGES_KEY]);
}
