/**
 * Tiny cross-browser shim. Firefox exposes promise-based `browser.*`; Chromium
 * MV3 `chrome.*` returns promises too, so both are used through one handle
 * typed as `chrome`. Feature differences are checked at the call sites
 * (e.g. `downloads.onDeterminingFilename` is Chromium-only).
 */
declare const __TARGET__: 'chromium' | 'firefox';

const g = globalThis as unknown as { browser?: typeof chrome; chrome?: typeof chrome };

export const api: typeof chrome = (g.browser ?? g.chrome) as typeof chrome;

/** Build target (esbuild `define`); falls back to runtime detection. */
export const TARGET: 'chromium' | 'firefox' =
  typeof __TARGET__ !== 'undefined' ? __TARGET__ : g.browser ? 'firefox' : 'chromium';

export const IS_FIREFOX = TARGET === 'firefox';

/** The extension was updated, reloaded or removed: this page's script belongs to the old one. */
export function outdated(): boolean {
  try {
    return !api.runtime?.id;
  } catch {
    return true;
  }
}

/** For a question that may be asked twice: once more when the background was just (re)starting. */
export async function askTwice<T>(msg: unknown, waitMs = 700): Promise<T | undefined> {
  const first = await sendInternal<T>(msg);
  if (first !== undefined || outdated()) return first;
  await new Promise((r) => setTimeout(r, waitMs));
  return sendInternal<T>(msg);
}

/** Promise wrapper for `runtime.sendMessage` that never throws "receiving end does not exist". */
export async function sendInternal<T>(msg: unknown): Promise<T | undefined> {
  try {
    return (await api.runtime.sendMessage(msg)) as T;
  } catch (e) {
    unanswered = e instanceof Error ? e.message : String(e);
    return undefined;
  }
}

let unanswered = '';
/** Why the last question got no answer, in the browser's words. */
export const whyUnanswered = (): string => unanswered;
