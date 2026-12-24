/**
 * Asks before the tab (or the whole browser) closes while a browser-assisted download is running.
 * Following a link stays silent: the download goes on in the background.
 */
let on = false;
let navigating = 0;

const onBeforeUnload = (e: BeforeUnloadEvent): void => {
  if (Date.now() - navigating < 1000) return;
  e.preventDefault();
};

// Fires for links and page navigations just before `beforeunload`, never for a closing tab.
const onNavigate = (): void => {
  navigating = Date.now();
};

export function setCloseGuard(enable: boolean): void {
  if (enable === on) return;
  on = enable;
  const navigation = (window as { navigation?: EventTarget }).navigation;
  const change = enable ? 'addEventListener' : 'removeEventListener';
  window[change]('beforeunload', onBeforeUnload as EventListener);
  navigation?.[change]('navigate', onNavigate);
}
