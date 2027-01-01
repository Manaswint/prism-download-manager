// Tabs that were open while the extension was reloaded: the button answers without a refresh.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extDir = fileURLToPath(new URL('../build/chromium', import.meta.url));
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(req.url === '/' ? '<body style="margin:0"><iframe src="/player" style="border:0;width:700px;height:500px"></iframe>' : '<body style="margin:0;padding:80px 10px"><video src="/v.mp4" style="width:500px;height:300px"></video>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const profile = mkdtempSync(join(tmpdir(), 'prism-reconnect-'));
const chromePath = process.env.PRISM_E2E_CHROME_PATH;
const context = await chromium.launchPersistentContext(profile, {
  ...(chromePath ? { executablePath: chromePath } : { channel: 'chromium' }),
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});
try {
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const frame = page.frameLocator('iframe');
  const pill = frame.locator('[data-prism-video-button] .wrap.show .pill');
  const answer = async () => {
    await page.mouse.move(690, 10);
    await frame.locator('video').hover();
    await pill.waitFor();
    await pill.locator('.chev').click();
    const menu = frame.locator('[data-prism-video-button] .menu.open');
    await menu.locator('.item, .empty, .note').first().waitFor();
    return menu.innerText();
  };
  assert.match(await answer(), /This video/i);
  await page.keyboard.press('Escape');

  const ext = await context.newPage();
  await ext.goto('chrome://extensions');
  // Without it, Chromium turns an unpacked extension off when it is reloaded.
  await ext.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await ext.evaluate((id) => chrome.developerPrivate.reload(id, { failQuietly: true }), id);
  await ext.waitForTimeout(1500);
  await ext.close();
  await page.bringToFront();
  await page.waitForTimeout(1200);
  const after = await answer();
  assert.match(after, /This video/i, after);
  assert.equal(await frame.locator('[data-prism-video-button]').count(), 1, 'one button, not two');
  console.log('A tab open while the extension was reloaded: its button answers, without a refresh');
} finally {
  await context.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
