// A player whose address redirects to a freshly signed media link on every request, in a real
// browser: `/get_video/<id>` → 302 → `cdn/remote_control.php?time=…`. Seeking makes the player ask
// again, so one video shows up under several addresses. Everything is served locally; the host
// names are mapped to this machine and nothing leaves it.
//
//   npm run build && npm run e2e:player      (needs ffmpeg and openssl)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extDir = process.env.PRISM_E2E_EXTENSION ?? fileURLToPath(new URL('../build/chromium', import.meta.url));
const SITE = 'https://watch.player.test';
const CDN = 'https://cdn.player.test';
const PAGE = `${SITE}/fr/videos/a-walk-in-the-hills/`;
const tmp = mkdtempSync(join(tmpdir(), 'prism-player-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'cert.pem')], { stdio: 'ignore' });
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=15:d=90', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2500k', '-minrate', '2500k', '-maxrate', '2500k', '-g', '30', join(tmp, 'v.webm')]);
const video = readFileSync(join(tmp, 'v.webm'));

let signed = 0;
let dropAt;
let refuse = false;
const hits = [];
const server = createServer({ key: readFileSync(join(tmp, 'key.pem')), cert: readFileSync(join(tmp, 'cert.pem')) }, (req, res) => {
  const url = new URL(req.url, `https://${req.headers.host}`);
  hits.push(`${url.hostname}${url.pathname}`);
  if (url.pathname.includes('/get_video/')) {
    return res.writeHead(302, { Location: `${CDN}/remote_control.php?time=${++signed}&file=42`, 'Cache-Control': 'no-store' }).end();
  }
  if (url.pathname === '/remote_control.php') {
    // Only the extension's own requests: the player's carry a Referer.
    const own = !req.headers.referer;
    if (own && refuse) return res.writeHead(403).end();
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const from = m ? Number(m[1]) : 0;
    const to = m?.[2] ? Number(m[2]) : video.length - 1;
    res.writeHead(m ? 206 : 200, {
      'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, 'Cache-Control': 'no-store',
      ...(m ? { 'Content-Range': `bytes ${from}-${to}/${video.length}` } : {}),
    });
    if (own && dropAt) {
      const part = video.subarray(from, from + dropAt);
      dropAt = undefined;
      return res.write(part, () => setTimeout(() => res.destroy(), 200));
    }
    return res.end(video.subarray(from, to + 1));
  }
  if (url.pathname.startsWith('/fr/videos/')) {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><title>Une promenade</title><video id="v" src="/get_video/42/" width="640" height="360" muted preload="metadata" controls></video>');
  }
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

let failed = 0;
const step = async (name, fn) => {
  try {
    const info = await fn();
    console.log(`  ✔ ${name}${info ? ` — ${info}` : ''}`);
  } catch (e) {
    failed++;
    console.log(`  ✘ ${name}\n    ${e.message}`);
  }
};

let context;
try {
  context = await chromium.launchPersistentContext(join(tmp, 'profile'), {
    ...(process.env.PRISM_E2E_CHROME_PATH ? { executablePath: process.env.PRISM_E2E_CHROME_PATH } : { channel: 'chromium' }),
    headless: process.env.PRISM_E2E_HEADED !== '1',
    ignoreHTTPSErrors: true,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--ignore-certificate-errors', '--no-proxy-server',
      `--host-resolver-rules=MAP watch.player.test:443 127.0.0.1:${port}, MAP cdn.player.test:443 127.0.0.1:${port}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  // Stand in for the app: record what it is asked, refuse direct links as a browser-only site does.
  await sw.evaluate(() => {
    globalThis.__asked = [];
    globalThis.__files = {};
    globalThis.__blockDelay = 0;
    let n = 0;
    globalThis.__prism.native.request = async (msg) => {
      __asked.push({ ...msg, data: msg.data?.length });
      if (msg.type === 'video') return { ok: true, accepted: false, browserOnly: true };
      if (msg.type !== 'browserMedia') return { ok: true };
      if (msg.action === 'begin') {
        const session = `s${++n}`;
        __files[session] = { bytes: 0 };
        return { ok: true, session };
      }
      const f = __files[msg.session];
      if (msg.action === 'data') {
        if (msg.offset !== f.bytes) throw new Error('gap');
        await new Promise((r) => setTimeout(r, __blockDelay));
        f.bytes += atob(msg.data).length;
      }
      if (msg.action === 'finish') f.done = true;
      if (msg.action === 'abort') f.aborted = true;
      return { ok: true, ready: true };
    };
  });
  const asked = () => sw.evaluate(() => __asked.splice(0).filter((m) => ['video', 'browserMedia', 'batch', 'download'].includes(m.type)));
  const files = () => sw.evaluate(() => Object.values(__files));
  const until = async (fn, what, ms = 15000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
    throw new Error(`timed out: ${what}`);
  };
  const settled = () => until(async () => (await files()).every((f) => f.done || f.aborted), 'transfers to end');
  const forget = () => sw.evaluate(() => chrome.storage.local.remove(['prism.sent', 'prism.routes']));
  const page = await context.newPage();
  await page.goto(PAGE);
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'https://watch.player.test/*' }))[0].id);
  const media = () => sw.evaluate((id) => __prism.getTabMedia(id), tabId);
  const play = () => page.waitForFunction(() => document.getElementById('v').readyState >= 1);
  const pill = page.locator('[data-prism-video-button] .pill');
  const menu = page.locator('[data-prism-video-button] .menu');
  const hover = async () => {
    await page.mouse.move(1000, 700);
    await sleep(900); // the button hides
    await page.hover('#v');
    await page.locator('[data-prism-video-button] .wrap.show').waitFor();
    await sleep(200);
  };
  const click = async () => {
    await hover();
    await pill.locator('.label').click();
  };
  /** The messages of one action, which must have sent the whole file through the browser. */
  const sentThroughBrowser = async (act) => {
    await asked();
    const before = (await files()).length;
    await act();
    await until(async () => (await files()).length > before, 'a browser transfer to start', 8000).catch(async (e) => {
      throw new Error(`${e.message}; menu: ${await menu.innerText().catch(() => '')}; asked: ${(await asked()).map((m) => m.type)}`);
    });
    await settled();
    const last = (await files()).at(-1);
    assert.ok(last.done, 'the transfer was aborted');
    assert.equal(last.bytes, video.length);
    const msgs = await asked();
    assert.ok(!JSON.stringify(msgs).includes('/get_video/'), `player address sent: ${msgs.map((m) => m.type)}`);
    return msgs;
  };
  await play();

  await step('one click on the pill sends the whole video through the browser, under its original title', async () => {
    const msgs = await sentThroughBrowser(click);
    assert.equal(msgs.find((m) => m.action === 'begin').title, process.env.PRISM_PERMALINK_TITLE_SITES ? 'A Walk in the Hills' : 'Une promenade');
  });

  await step('the same video again: the button is marked and one click asks first', async () => {
    const before = (await files()).length;
    await sleep(2300);
    await click();
    assert.ok(await pill.evaluate((el) => el.classList.contains('sent')));
    await until(async () => /already sent/.test(await menu.innerText()), 'the note in the menu');
    assert.equal((await files()).length, before);
    await page.keyboard.press('Escape');
    await forget();
  });

  await step('it still works after the player asked for a newly signed link', async () => {
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => document.getElementById('v').load());
      await play();
      await sleep(300);
    }
    const list = await media();
    assert.ok(list.length >= 2, `only ${list.length} address`);
    await sentThroughBrowser(click);
    await forget();
    return `${signed} signed links, ${list.length} in the tab's list`;
  });

  await step('a dropped connection continues where it stopped', async () => {
    dropAt = 5_000_000;
    const before = hits.length;
    await sentThroughBrowser(click);
    await forget();
    assert.equal(dropAt, undefined, 'the connection was never dropped');
    return `${hits.slice(before).filter((h) => h.endsWith('remote_control.php')).length} requests`;
  });

  await step('a refused link says why, in the menu', async () => {
    refuse = true;
    await click();
    await until(async () => /expired or the site refused it \(HTTP 403\)/.test(await menu.innerText()), 'the reason');
    refuse = false;
    await page.keyboard.press('Escape');
    await sleep(2300);
  });

  await step('the keyboard shortcut downloads the playing video', async () => {
    await page.evaluate(() => document.getElementById('v').play());
    await sentThroughBrowser(async () => assert.equal(await sw.evaluate((id) => __prism.downloadPlayingVideo({ id }), tabId), true));
    await page.evaluate(() => document.getElementById('v').pause());
    await forget();
  });

  const contextMenu = () => sw.evaluate(async ([id, srcUrl, pageUrl]) => {
    await __prism.handleMenuClick({ menuItemId: 'prism-link', mediaType: 'video', srcUrl, pageUrl, frameId: 0 }, await chrome.tabs.get(id));
  }, [tabId, `${SITE}/get_video/42/`, PAGE]);

  await step('right-click "Download with Prism" sends the detected media, and the site is remembered', async () => {
    const first = await sentThroughBrowser(contextMenu);
    assert.ok(first.some((m) => m.type === 'video'), 'the direct link is tried first');
    const second = await sentThroughBrowser(contextMenu);
    assert.ok(!second.some((m) => m.type === 'video'), 'not again on a site known to refuse it');
  });

  await step('"All videos" sends the detected media', async () => {
    await sentThroughBrowser(async () => assert.equal(await sw.evaluate((id) => __prism.collectAndSend(id, 'videos'), tabId), 1));
  });

  await step('downloads wait in line, show in the popup and can be cancelled', async () => {
    await sw.evaluate(() => { __blockDelay = 60; });
    const before = (await files()).length;
    await contextMenu();
    await contextMenu();
    await contextMenu();
    assert.equal((await files()).length, before + 1, 'one at a time');
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html?tabId=${tabId}`);
    const rows = popup.locator('.job');
    await until(async () => (await rows.count()) === 3, 'three rows');
    await until(async () => /\d+% · .* \/ /.test(await rows.first().innerText()), 'progress');
    if (process.env.PRISM_E2E_SHOT) await popup.screenshot({ path: process.env.PRISM_E2E_SHOT });
    await rows.last().locator('[data-act=job-cancel]').click();
    await until(async () => (await rows.count()) === 2, 'the cancelled row to go');
    await rows.first().locator('[data-act=job-cancel]').click();
    await until(async () => (await files()).length === before + 2, 'the next one to start');
    assert.ok((await files())[before].aborted, 'the running one was not aborted');
    await popup.close();
  });

  await step('closing the tab asks first while a download runs, following a link does not', async () => {
    await page.bringToFront();
    await page.mouse.click(1000, 600); // browsers ask only on a page that was used
    let asks = 0;
    page.on('dialog', (d) => { asks++; void d.dismiss(); });
    await page.close({ runBeforeUnload: true });
    await until(() => asks === 1, 'the question');
    await sleep(1100);
    await page.evaluate(() => { location.href = '/fr/videos/another-walk/'; });
    await page.waitForURL('**/another-walk/');
    assert.equal(asks, 1);
    await page.waitForLoadState();
    await sleep(300);
    await page.mouse.click(1000, 600);
    await page.close({ runBeforeUnload: true });
    await until(() => asks === 2, 'the question on the next page');
    await sw.evaluate(() => { __blockDelay = 0; });
    await settled();
    await sleep(500);
    await page.close({ runBeforeUnload: true });
    await until(() => page.isClosed(), 'the tab to close without a question');
    assert.equal(asks, 2);
  });
} finally {
  await context?.close();
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exitCode = failed ? 1 : 0;
