/** A video the user watches stops to load: Prism's downloads make room for it. */
import { sendInternal } from '../shared/api';

const PATIENCE_MS = 1200;
const AGAIN_MS = 8000;

export function watchForBuffering(): void {
  const waiting = new WeakSet<HTMLVideoElement>();
  document.addEventListener('waiting', (e) => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || waiting.has(v)) return;
    waiting.add(v);
    // Not yet at its start, or after a jump: every video loads there.
    const since = v.seeking || v.currentTime < 1 ? PATIENCE_MS * 3 : PATIENCE_MS;
    const look = () => {
      if (v.isConnected && !v.paused && !v.ended && v.readyState < 3 && !document.hidden) {
        void sendInternal({ kind: 'buffering' });
        setTimeout(look, AGAIN_MS);
      } else waiting.delete(v);
    };
    setTimeout(look, since);
  }, true);
}
