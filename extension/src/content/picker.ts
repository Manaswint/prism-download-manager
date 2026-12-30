/** Tick several videos on a list page; their pages join the browser downloads. */
import { sendInternal } from '../shared/api';
import { t } from '../shared/i18n';
import { humanSize } from '../shared/media';
import type { ActionResult, PickedPage } from '../shared/messages';
import { videoTitle } from '../shared/titles';

const MAX = 100;
const CSS = `
  :host { all: initial; }
  .mark { position: fixed; box-sizing: border-box; border: 3px solid #5b6cff; border-radius: 8px; pointer-events: none; background: #5b6cff22; }
  .mark i { position: absolute; top: 6px; left: 6px; width: 24px; height: 24px; border-radius: 50%; background: #5b6cff; color: #fff; font: 700 15px/24px system-ui; text-align: center; }
  .mark.off { border: 1px dashed #5b6cffaa; background: none; }
  .mark.off i { background: #0008; }
  .mark.owned i { width: auto; padding: 0 9px; border-radius: 12px; font-size: 12px; background: #1f8a4c; }
  .bar { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); display: flex; gap: 8px; align-items: center; padding: 10px 12px;
    border-radius: 14px; background: #1d1f2b; color: #fff; font: 14px system-ui; box-shadow: 0 8px 30px #0006; }
  .bar span { padding: 0 6px; }
  button { all: unset; cursor: pointer; padding: 7px 12px; border-radius: 9px; background: #fff2; }
  button:focus-visible { outline: 2px solid #fff; }
  button.primary { background: #5b6cff; }
  button:disabled { opacity: .5; cursor: default; }`;

/** Where the preview is: an inline link is only as tall as a line of text, whatever is in it. */
function boxOf(a: HTMLAnchorElement): DOMRect | undefined {
  const inside = [...a.querySelectorAll('img, video')].map((e) => e.getBoundingClientRect());
  if (!inside.length) return undefined;
  return [a.getBoundingClientRect(), ...inside].reduce((x, y) => (y.width * y.height > x.width * x.height ? y : x));
}

interface Tile { a: HTMLAnchorElement; url: string }

/** Links on this site around a picture big enough to be a video's preview, each page once. */
export function tiles(root: ParentNode = document, here = location.href): Tile[] {
  const page = here.split('#')[0];
  const seen = new Set<string>();
  const found: Tile[] = [];
  for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const url = a.href.split('#')[0]!;
    if (url === page || seen.has(url) || !/^https?:/.test(url) || new URL(url).host !== new URL(here).host) continue;
    const r = boxOf(a);
    if (!r || r.width < 100 || r.height < 56) continue;
    seen.add(url);
    found.push({ a, url });
  }
  return found;
}

const titleOf = (a: HTMLAnchorElement): string =>
  videoTitle(a.title, a.querySelector('img')?.alt, a.textContent ?? undefined, a.getAttribute('aria-label') ?? undefined);

let stop: (() => void) | undefined;

/** Shows the picker (again: hides it). How many videos there are to pick from. */
export function startPicking(): number {
  if (stop) {
    stop();
    return 0;
  }
  let list = tiles();
  if (!list.length) return 0;
  const picked = new Map<string, PickedPage>();
  /** Pages whose video is here already. */
  const owned = new Map<string, boolean>();
  let asking = false;
  /** Already told that they won't fit. */
  let anyway = false;
  let busy = false;
  const host = document.createElement('div');
  host.setAttribute('data-prism-picker', '');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS}</style><div class="marks"></div><div class="bar" role="toolbar" style="pointer-events:auto"><span></span>
    <button class="all"></button><button class="primary add"></button><button class="close"></button></div>`;
  const marks = root.querySelector<HTMLElement>('.marks')!;
  const label = root.querySelector<HTMLElement>('.bar span')!;
  const [all, add, close] = ['all', 'add', 'close'].map((c) => root.querySelector<HTMLButtonElement>(`button.${c}`)!) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
  all.textContent = t('selectAll');
  add.textContent = t('download');
  close.textContent = t('cancel');

  /** Pages that came into view since: whether their videos are here already. */
  const lookUp = async () => {
    const urls = list.map((x) => x.url).filter((u) => !owned.has(u)).slice(0, 300);
    if (asking || !urls.length) return;
    asking = true;
    const r = await sendInternal<boolean[]>({ kind: 'ownedPages', urls });
    asking = false;
    urls.forEach((u, i) => owned.set(u, Array.isArray(r) && r[i] === true));
    if (stop && Array.isArray(r) && r.includes(true)) draw();
  };
  const draw = () => {
    list = tiles();
    void lookUp();
    marks.replaceChildren(...list.flatMap(({ a, url }) => {
      const r = boxOf(a);
      if (!r || r.bottom < 0 || r.top > innerHeight) return [];
      const m = document.createElement('div');
      m.className = picked.has(url) ? 'mark' : owned.get(url) ? 'mark off owned' : 'mark off';
      m.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
      const tick = document.createElement('i');
      tick.textContent = picked.has(url) ? '✓' : owned.get(url) ? t('youHaveIt') : '';
      m.append(tick);
      return [m];
    }));
    if (!anyway && !busy) label.textContent = picked.size ? t('videosPicked', String(picked.size)) : t('pickHint');
    add.disabled = busy || !picked.size;
  };
  const toggle = ({ a, url }: Tile, on = !picked.has(url)) => {
    anyway = false;
    add.textContent = t('download');
    if (on && picked.size < MAX) picked.set(url, { url, title: titleOf(a) });
    else if (!on) picked.delete(url);
  };
  const onClick = (e: MouseEvent) => {
    if (e.composedPath().includes(host)) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    const url = a?.href.split('#')[0];
    const tile = list.find((x) => x.url === url);
    if (!tile) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.isTrusted) return;
    toggle(tile);
    draw();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') stop?.(); };
  const timer = setInterval(draw, 600);
  stop = () => {
    stop = undefined;
    clearInterval(timer);
    host.remove();
    removeEventListener('click', onClick, true);
    removeEventListener('keydown', onKey, true);
    removeEventListener('scroll', draw, true);
    removeEventListener('resize', draw);
  };
  addEventListener('click', onClick, true);
  addEventListener('keydown', onKey, true);
  addEventListener('scroll', draw, { capture: true, passive: true });
  addEventListener('resize', draw);
  all.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    // Those that are here already are left out; a click on one still picks it.
    const wanted = list.filter((x) => !owned.get(x.url));
    const on = wanted.some((x) => !picked.has(x.url));
    for (const x of on ? wanted : list) toggle(x, on);
    draw();
  });
  close.addEventListener('click', () => stop?.());
  add.addEventListener('click', async (e) => {
    if (!e.isTrusted) return;
    add.disabled = true;
    busy = true;
    if (picked.size > 1 && !anyway) label.textContent = t('checkingSpace');
    const r = await sendInternal<ActionResult>({ kind: 'queuePages', pages: [...picked.values()], ...(anyway ? { anyway } : {}) });
    busy = false;
    if (r?.space) {
      anyway = true;
      label.textContent = t('wontFit', [humanSize(r.space.need), humanSize(Math.max(1, r.space.free))]);
      add.textContent = t('downloadAnyway');
      add.disabled = false;
    } else if (r?.ok) {
      label.textContent = t('queued');
      setTimeout(() => stop?.(), 900);
    } else {
      label.textContent = r?.error ?? t('somethingWentWrong');
      add.disabled = false;
    }
  });
  document.documentElement.append(host);
  draw();
  return list.length;
}
