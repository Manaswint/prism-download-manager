/** Tick several videos on a list page; their pages join the browser downloads. */
import { sendInternal } from '../shared/api';
import { t } from '../shared/i18n';
import type { ActionResult, PickedPage } from '../shared/messages';
import { videoTitle } from '../shared/titles';

const MAX = 100;
const CSS = `
  :host { all: initial; }
  .mark { position: fixed; box-sizing: border-box; border: 3px solid #5b6cff; border-radius: 8px; pointer-events: none; background: #5b6cff22; }
  .mark i { position: absolute; top: 6px; left: 6px; width: 24px; height: 24px; border-radius: 50%; background: #5b6cff; color: #fff; font: 700 15px/24px system-ui; text-align: center; }
  .mark.off { border: 1px dashed #5b6cffaa; background: none; }
  .mark.off i { background: #0008; }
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

  const draw = () => {
    list = tiles();
    marks.replaceChildren(...list.flatMap(({ a, url }) => {
      const r = boxOf(a);
      if (!r || r.bottom < 0 || r.top > innerHeight) return [];
      const m = document.createElement('div');
      m.className = picked.has(url) ? 'mark' : 'mark off';
      m.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
      const tick = document.createElement('i');
      tick.textContent = picked.has(url) ? '✓' : '';
      m.append(tick);
      return [m];
    }));
    label.textContent = picked.size ? t('videosPicked', String(picked.size)) : t('pickHint');
    add.disabled = !picked.size;
  };
  const toggle = ({ a, url }: Tile, on = !picked.has(url)) => {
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
    const on = list.some((x) => !picked.has(x.url));
    for (const x of list) toggle(x, on);
    draw();
  });
  close.addEventListener('click', () => stop?.());
  add.addEventListener('click', async (e) => {
    if (!e.isTrusted) return;
    add.disabled = true;
    const r = await sendInternal<ActionResult>({ kind: 'queuePages', pages: [...picked.values()] });
    if (r?.ok) {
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
