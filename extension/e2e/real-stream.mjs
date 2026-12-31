// The real app, host and extension in a real browser (Linux): a site that serves only browsers,
// with a stream, a video in two qualities and a list page. Everything is served locally.
//
//   npm run build && cargo build -p prism-app -p prism-native-host --features tauri/custom-protocol
//   node e2e/real-stream.mjs      (needs ffmpeg, openssl and Xvfb; as root, for port 443 and /etc/hosts)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const extDir = process.env.PRISM_E2E_EXTENSION ?? join(repo, 'extension/build/chromium');
const bin = (n) => join(repo, 'target/debug', n);
const shots = process.env.PRISM_E2E_SHOTS;
const tmp = mkdtempSync(join(tmpdir(), 'prism-real-'));
const home = join(tmp, 'home');
const downloads = join(home, 'Downloads');
const profile = join(tmp, 'profile');
for (const d of [downloads, join(profile, 'NativeMessagingHosts'), join(tmp, 'hls'), join(tmp, 'data')]) mkdirSync(d, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOST = 'watch.player.test';
const SITE = `https://${HOST}`;

const hosts = readFileSync('/etc/hosts', 'utf8');
if (!hosts.includes(HOST)) appendFileSync('/etc/hosts', `127.0.0.1 ${HOST}\n`);
const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
run('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Prism test', '-keyout', join(tmp, 'ca.key'), '-out', join(tmp, 'ca.pem'));
run('openssl', 'req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${HOST}`, '-keyout', join(tmp, 'key.pem'), '-out', join(tmp, 'req.pem'));
writeFileSync(join(tmp, 'ext'), `subjectAltName=DNS:${HOST}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
run('openssl', 'x509', '-req', '-in', join(tmp, 'req.pem'), '-CA', join(tmp, 'ca.pem'), '-CAkey', join(tmp, 'ca.key'), '-CAcreateserial', '-days', '2', '-extfile', join(tmp, 'ext'), '-out', join(tmp, 'cert.pem'));
const film = (h, seconds, ...out) => run('ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${(h * 16) / 9}x${h}:r=15:d=${seconds}`, '-f', 'lavfi', '-i', `sine=d=${seconds}`, '-shortest', ...out);
for (const h of [360, 720]) film(h, 24, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(tmp, 'hls', `${h}-%d.ts`), join(tmp, 'hls', `${h}.m3u8`));
for (const h of [360, 720]) film(h, 95, '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '300k', '-c:a', 'libopus', join(tmp, `${h}.webm`));
writeFileSync(join(tmp, 'hls/master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n360.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\n720.m3u8\n');

const refused = [];
const hits = [];
let slow = 0;
/** Milliseconds between blocks of 64 KB, and where each such answer began. */
let throttle = 0;
const ranges = [];
/** Signed links given, and up to which of them they stopped working. */
let signed = 0;
let expired = 0;
let startsWith = 720;
const server = createServer({ key: readFileSync(join(tmp, 'key.pem')), cert: readFileSync(join(tmp, 'cert.pem')) }, async (req, res) => {
  const path = new URL(req.url, SITE).pathname;
  const html = (body, title = 'A Walk in the Hills') => res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'visitor=1; Secure; SameSite=None; Path=/' }).end(`<!doctype html><title>${title}</title>${body}`);
  hits.push(path);
  // Only browsers send these; the app is turned away as such sites do.
  if (!req.headers['sec-fetch-mode'] && !/^\/(?:open|signed)\//.test(path)) return res.writeHead(403, { 'Content-Type': 'text/html' }).end('no');
  if (path === '/stream/') return html('<video id="v" width="640" height="360" muted></video><script>fetch("/hls/master.m3u8").then(r=>r.text())</script>');
  if (path.startsWith('/w/')) return html(`<video id="v" width="640" height="360" muted preload="metadata"><source src="/v/360.webm?${path}" type="video/webm" label="360p"><source src="/v/720.webm?${path}" type="video/webm" label="720p"></video>`, `Film ${path.split('/')[2]}`);
  if (path === '/list/') return html(['1', '2', '3'].map((n) => `<a href="/w/${n}/"><img width="220" height="124" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a>`).join(' '), 'List');
  // Links that stop working. The player's script names every quality and starts with one of them; each address
  // leads to a newly signed link, for the page only.
  if (path === '/later/') return html(`<div id="p"></div><script>const t1x = { video_url: '${SITE}/get/360.webm/', video_url_text: '360p', video_alt_url: '${SITE}/get/720.webm/', video_alt_url_text: '720p' };
    document.getElementById('p').innerHTML = '<video id="v" width="640" height="360" muted src="' + ${startsWith === 720 ? 't1x.video_alt_url' : 't1x.video_url'} + '"></video>'</script>`, 'A Late One');
  if (path.startsWith('/get/')) {
    if (req.headers.referer !== `${SITE}/later/`) return res.writeHead(403, { 'Content-Type': 'text/html' }).end('no');
    return res.writeHead(302, { Location: `/signed/${++signed}/${path.split('/')[2]}`, 'Cache-Control': 'no-store' }).end();
  }
  const [, sig, name] = /^\/signed\/(\d+)\/(.+)$/.exec(path) ?? [];
  if (sig && Number(sig) <= expired) return res.writeHead(403, { 'Content-Type': 'text/html' }).end('expired');
  const file = sig ? join(tmp, name) : path.startsWith('/hls/') ? join(tmp, path) : /^\/(?:v|open)\//.test(path) ? join(tmp, path.split('/')[2]) : undefined;
  if (!file) return res.writeHead(404).end();
  if (path.startsWith('/hls/') && (!req.headers.referer?.startsWith(SITE) || !req.headers.cookie?.includes('visitor=1'))) {
    refused.push(`${path} referer=${req.headers.referer} cookie=${req.headers.cookie}`);
    return res.writeHead(403).end();
  }
  if (path.endsWith('.ts')) await sleep(slow);
  // Each film is a file of its own.
  const body = Buffer.concat([readFileSync(file), Buffer.alloc(req.url.includes('/w/2') ? 1000 : 0)]);
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  const from = m ? Number(m[1]) : 0;
  const to = m?.[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
  res.writeHead(m ? 206 : 200, { 'Content-Type': path.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : path.endsWith('.ts') ? 'video/mp2t' : 'video/webm', 'Accept-Ranges': 'bytes', ETag: `"${body.length}"`, 'Content-Length': to - from + 1, ...(m ? { 'Content-Range': `bytes ${from}-${to}/${body.length}` } : {}) });
  if (!throttle || (req.headers['sec-fetch-dest'] === 'video')) return res.end(body.subarray(from, to + 1));
  ranges.push(`${req.headers.range ?? 'all'}`);
  for (let at = from; at <= to && !res.destroyed; at += 64_000) {
    if (sig && Number(sig) <= expired) return res.destroy();
    res.write(body.subarray(at, Math.min(at + 64_000, to + 1)));
    await sleep(throttle);
  }
  res.end();
});
await new Promise((r, no) => server.on('error', no).listen(443, '127.0.0.1', r));

const display = ':97';
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PRISM_DATA_DIR: join(tmp, 'data'), DISPLAY: display, SSL_CERT_FILE: join(tmp, 'ca.pem'), NO_PROXY: `${process.env.NO_PROXY ?? ''},${HOST},127.0.0.1`, no_proxy: `${process.env.no_proxy ?? ''},${HOST},127.0.0.1` };
const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x820x24'], { stdio: 'ignore' });
await sleep(700);
const log = createWriteStream(join(tmp, 'app.log'));
const start = () => {
  const p = spawn(bin('prism'), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.pipe(log, { end: false }); p.stderr.pipe(log, { end: false });
  return p;
};
let app = start();
// Without its question before each download.
await sleep(4000);
// Asks every window called Prism to close (WM_DELETE_WINDOW); nothing installed here can.
const CLOSE = `
import ctypes as c, sys
x = c.CDLL('libX11.so.6')
L, P = c.c_ulong, c.c_void_p
class E(c.Structure):
    _fields_ = [('type', c.c_int), ('serial', L), ('send', c.c_int), ('d', P), ('w', L), ('kind', L), ('format', c.c_int), ('l', c.c_long * 5), ('pad', c.c_long * 24)]
x.XOpenDisplay.restype = P
x.XDefaultRootWindow.restype = x.XInternAtom.restype = L
x.XDefaultRootWindow.argtypes = [P]
x.XInternAtom.argtypes = [P, c.c_char_p, c.c_int]
x.XQueryTree.argtypes = [P, L, c.POINTER(L), c.POINTER(L), c.POINTER(c.POINTER(L)), c.POINTER(c.c_uint)]
x.XFetchName.argtypes = [P, L, c.POINTER(c.c_char_p)]
x.XSendEvent.argtypes = [P, L, c.c_int, c.c_long, P]
x.XSync.argtypes = [P, c.c_int]
d = x.XOpenDisplay(sys.argv[1].encode())
protocols, delete = (x.XInternAtom(d, n, 0) for n in (b'WM_PROTOCOLS', b'WM_DELETE_WINDOW'))
root, parent, kids, n = L(), L(), c.POINTER(L)(), c.c_uint()
x.XQueryTree(d, x.XDefaultRootWindow(d), root, parent, kids, n)
for w in kids[:n.value]:
    name = c.c_char_p()
    if x.XFetchName(d, w, name) and name.value.startswith(b'Prism'):
        e = E(type=33, w=w, kind=protocols, format=32)
        e.l[0] = delete
        x.XSendEvent(d, w, 0, 0, c.byref(e))
x.XSync(d, 0)
`;
const gone = async (p) => { p.kill(); while (p.exitCode === null && p.signalCode === null) await sleep(100); };
await gone(app);
run('python3', '-c', `
import sqlite3, json, sys
f = sys.argv[1] + '/prism.db'
d = sqlite3.connect(f)
s = json.loads(d.execute("select value from settings where key='settings'").fetchone()[0])
s['general']['showCaptureDialog'] = False
s['general']['closeToTray'] = False
s['downloads']['continueOnStart'] = True
d.execute("update settings set value=? where key='settings'", (json.dumps(s),)); d.commit()`, join(tmp, 'data'));
app = start();
writeFileSync(join(profile, 'NativeMessagingHosts/dev.prism.host.json'), JSON.stringify({ name: 'dev.prism.host', description: 'x', type: 'stdio', path: bin('prism-native-host'), allowed_origins: ['chrome-extension://mmcdeiglkbfbicdjboocmhehodogilfl/'] }));

let failed = 0;
const until = async (fn, what, ms = 25000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
};
const height = (f) => Number(run('ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=height', '-of', 'csv=p=0', f).trim().split(/\s|,/)[0]);
const seconds = (f) => Math.round(Number(run('ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f)));
const files = () => readdirSync(downloads, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !/\.prismpart/.test(join(e.parentPath, e.name))).map((e) => join(e.parentPath, e.name));

let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    ...(process.env.PRISM_E2E_CHROME_PATH ? { executablePath: process.env.PRISM_E2E_CHROME_PATH } : { channel: 'chromium' }),
    ignoreHTTPSErrors: true, env,
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, '--ignore-certificate-errors', '--no-proxy-server', `--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`],
  });
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 10000 }));
  await sw.evaluate(() => {
    globalThis.__alerts = [];
    const real = chrome.notifications.create.bind(chrome.notifications);
    chrome.notifications.create = (id, o) => { __alerts.push([o.title, o.message]); return real(id, o); };
  });
  const ask = (m) => sw.evaluate((x) => __prism.native.request(x).catch((e) => ({ failed: e.message })), m);
  const jobs = () => sw.evaluate(() => __prism.assistJobs());
  const only = process.env.PRISM_E2E_ONLY && new RegExp(process.env.PRISM_E2E_ONLY);
  const step = async (name, fn) => {
    if (only && !only.test(name)) return;
    try {
      const info = await fn();
      console.log(`  ✔ ${name}${info ? ` — ${info}` : ''}`);
    } catch (e) {
      failed++;
      if (shots) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-video_size', '1280x820', '-i', display, '-frames:v', '1', join(shots, `failed-${failed}.png`)], { stdio: 'ignore' });
      console.log(`  ✘ ${name}\n    ${e.message}\n    jobs ${JSON.stringify(await jobs())}\n    files ${files()}\n    refused ${refused.slice(-3)}\n    ranges ${ranges}\n    hits ${hits.splice(0).slice(-25)}`);
    }
  };
  const extId = new URL(sw.url()).host;
  const tabOf = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '*' }))[0]?.id, url);
  const popupFor = async (url) => {
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 368, height: 420 });
    await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${await tabOf(url)}`);
    return popup;
  };

  await step('the extension reaches the app', async () => {
    await until(async () => (await ask({ type: 'freeSpace' })).ok, 'the app');
    const { free } = await ask({ type: 'freeSpace' });
    assert.ok(free > 1e9);
    return `${Math.round(free / 1e9)} GB free`;
  });

  const page = await context.newPage();
  await step('a stream only the browser can open is saved whole', async () => {
    await page.goto(`${SITE}/stream/`);
    await until(async () => (await sw.evaluate((id) => __prism.getTabMedia(id), await tabOf(`${SITE}/stream`))).length, 'the stream to be found');
    const popup = await popupFor(`${SITE}/stream`);
    await popup.locator('.media').first().waitFor();
    if (shots) await popup.screenshot({ path: join(shots, 'popup-stream.png') });
    await popup.locator('.media button').first().click();
    await until(async () => files().length && !(await jobs()).length, 'the file', 40000);
    const f = files()[0];
    assert.equal(seconds(f), 24);
    await popup.close();
    return `${f.split('/').pop()}, ${height(f)}p, ${seconds(f)} s`;
  });

  await step('it pauses and goes on', async () => {
    slow = 1500;
    await sw.evaluate(() => chrome.storage.local.remove(['prism.sent']));
    const before = files().length;
    const popup = await popupFor(`${SITE}/stream`);
    await popup.locator('.media button').first().click();
    const row = popup.locator('.job');
    await row.locator('[data-act=job-pause]').click({ timeout: 15000 });
    await row.locator('[data-act=job-retry]').waitFor();
    await sleep(2500);
    assert.equal(files().length, before);
    slow = 0;
    await row.locator('[data-act=job-retry]').click();
    await until(() => files().length === before + 1, 'the file', 40000);
    await until(async () => !(await jobs()).length, 'the job to end');
    await popup.close();
    assert.ok(files().every((f) => seconds(f) === 24));
  });

  await step('picked videos come in the wanted quality; those that are here are marked', async () => {
    await sw.evaluate(() => chrome.storage.local.set({ 'prism.preferredQuality': 720 }));
    const before = files();
    await page.goto(`${SITE}/list/`);
    const pick = async () => {
      const popup = await popupFor(`${SITE}/list`);
      await popup.locator('[data-act=pick]').click();
      await page.bringToFront();
      await page.locator('[data-prism-picker] .bar').waitFor();
      return page.locator('[data-prism-picker]');
    };
    let ui = await pick();
    await page.locator('a').nth(0).click();
    await page.locator('a').nth(1).click();
    await ui.locator('.add').click();
    await until(async () => files().length === before.length + 2 && !(await jobs()).length, 'both files', 60000);
    const got = files().filter((f) => !before.includes(f));
    assert.deepEqual(got.map(height), [720, 720]);
    await page.reload();
    ui = await pick();
    await until(async () => (await ui.locator('.owned').count()) === 2, 'the marks');
    if (shots) await page.screenshot({ path: join(shots, 'picker.png') });
    return got.map((f) => f.split('/').pop()).join(', ');
  });

  await step('a preview shows in the popup', async () => {
    await page.goto(`${SITE}/w/3/`);
    await page.waitForFunction(() => document.getElementById('v').readyState >= 2 || document.getElementById('v').play());
    await sleep(800);
    const popup = await popupFor(`${SITE}/w/3`);
    await popup.locator('.media .thumb img').first().waitFor({ timeout: 5000 });
    if (shots) await popup.screenshot({ path: join(shots, 'popup-preview.png') });
    await popup.close();
  });

  await step('alerts tell what is through', async () => {
    const seen = await sw.evaluate(() => __alerts);
    assert.ok(seen.length >= 3, JSON.stringify(seen));
    return JSON.stringify(seen);
  });
  await step('buffering reaches the app', async () => {
    const r = await ask({ type: 'buffering' });
    assert.equal(r.ok, true);
    return JSON.stringify(r);
  });
  // As its close button does it; `kill` instead is a crash.
  const quit = async () => {
    run('python3', '-c', CLOSE, display);
    await until(() => app.exitCode !== null, 'Prism to quit', 15000);
  };
  const reopen = async (stop) => {
    await stop(app);
    rmSync(join(tmp, 'data/ipc.json'), { force: true });
    app = start();
    // Asked earlier, the host would open a second Prism: without D-Bus nothing stops that here.
    await until(() => existsSync(join(tmp, 'data/ipc.json')), 'the app');
    await until(async () => (await ask({ type: 'freeSpace' })).ok, 'the app again');
  };
  const same = (f, g) => readFileSync(f).equals(readFileSync(g));
  await step('a link that stops working is replaced by itself', async () => {
    const before = files();
    // Not known yet as a site that only answers browsers.
    await sw.evaluate(() => chrome.storage.local.remove('prism.routes'));
    await page.goto(`${SITE}/later/`);
    const popup = await popupFor(`${SITE}/later`);
    throttle = 600;
    ranges.length = 0;
    await popup.locator('[data-act=media]').first().click();
    await until(() => ranges.length > 3, 'the download');
    await sleep(3000);
    await page.goto('about:blank');
    expired = signed;
    startsWith = 360;
    const pages = hits.filter((h) => h === '/later/').length;
    const asked = ranges.length;
    await until(() => signed > expired, 'the page to be asked again', 60000);
    await until(() => ranges.length > asked, 'it to go on', 40000);
    throttle = 0;
    await until(() => files().length === before.length + 1, 'the file', 40000);
    const from = ranges.slice(asked);
    assert.ok(same(files().find((x) => !before.includes(x)), join(tmp, '720.webm')), 'the file differs');
    assert.ok(!from.includes('bytes=0-'), 'from the start');
    assert.equal(hits.filter((h) => h === '/later/').length, pages + 1, 'asked more than once');
    return `answers began at ${from}`;
  });
  for (const [how, stop] of [['was closed', quit], ['crashed', gone]]) {
    await step(`a download Prism makes goes on after Prism ${how}`, async () => {
      // The same file twice would open Prism's question about that.
      const film = stop === quit ? '720.webm' : '360.webm';
      throttle = 600;
      ranges.length = 0;
      const before = files();
      const r = await ask({ type: 'download', url: `${SITE}/open/${film}`, filename: `${film}`, source: 'contextMenu', userAgent: 'x', incognito: false, cookies: '' });
      await sleep(3000);
      assert.equal(files().length, before.length, 'through before Prism was closed');
      const asked = ranges.length;
      await reopen(stop);
      await until(() => ranges.length > asked, 'it to go on by itself');
      const from = ranges.slice(asked);
      throttle = 0;
      await until(() => files().length === before.length + 1, 'the file', 40000);
      const f = files().find((x) => !before.includes(x));
      assert.ok(same(f, join(tmp, film)), 'the file differs');
      assert.ok(!from.includes('bytes=0-'), 'from the start');
      return `answers began at ${from}`;
    });
    await step(`a download the browser makes goes on after Prism ${how}`, async () => {
      ranges.length = 0;
      await sw.evaluate(() => chrome.storage.local.remove(['prism.sent', 'prism.files']));
      const before = files();
      // From a list, so that Prism doesn't ask first.
      await page.goto(`${SITE}/list/`);
      const popup = await popupFor(`${SITE}/list`);
      await popup.locator('[data-act=pick]').click();
      await page.bringToFront();
      await page.locator('[data-prism-picker] .bar').waitFor();
      await page.locator('a').nth(2).click();
      throttle = 200;
      await page.locator('[data-prism-picker] .add').click();
      await until(async () => (await jobs())[0]?.received > 200_000, 'a part of it');
      const had = (await jobs())[0].received;
      await reopen(stop);
      await until(async () => (await jobs())[0]?.received > had + 500_000, 'it to go on by itself', 30000);
      throttle = 0;
      await until(async () => files().length === before.length + 1 && !(await jobs()).length, 'the file', 60000);
      const f = files().find((x) => !before.includes(x));
      assert.ok(same(f, join(tmp, '360.webm')) || same(f, join(tmp, '720.webm')), 'the file differs');
      throttle = 0;
      return `had ${had}, answers began at ${ranges}`;
    });
  }
  if (shots) execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-video_size', '1280x820', '-i', display, '-frames:v', '1', join(shots, 'app.png')], { stdio: 'ignore' });
} finally {
  await context?.close();
  app.kill();
  await sleep(500);
  xvfb.kill();
  server.close();
  if (process.env.PRISM_E2E_LOG) copyFileSync(join(tmp, 'app.log'), process.env.PRISM_E2E_LOG);
  if (failed) console.log(readFileSync(join(tmp, 'app.log'), 'utf8').split('\n').slice(-25).join('\n'));
  writeFileSync('/etc/hosts', hosts);
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
