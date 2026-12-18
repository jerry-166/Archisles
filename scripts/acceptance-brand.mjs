import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { devExecutable } from './start-branded.mjs';
import { seed } from '../tests/dashboard-fixture.js';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
const out = path.resolve(process.env.PACKAGE_OUT || path.join(root, 'dist', version));
const executablePath = process.argv[2] === '--installed' ? process.argv[3] : path.join(out, 'ActionWorkbench-win32-x64', 'ActionWorkbench.exe');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archisles-'));
const env = { ...process.env, CLIENT_DATA_DIR: dir, CLIENT_TESTING: '1', WORKBENCH_DB_PATH: seed(path.join(dir, 'workbench.db')),
  WORKBENCH_WEB_DB_PATH: path.join(dir, 'missing.db'), CLIENT_PLUGIN_STORE_URL: 'http://127.0.0.1:1/index.json' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'CLIENT_PLUGIN_IDS', 'CLIENT_USER_PLUGINS_DIR', 'CLIENT_PLUGINS_DIR', 'CLIENT_NATIVE_PROBE']) delete env[key];
const shots = path.join(root, 'artifacts', process.argv.includes('--dev') ? 'archisles-dev' : 'archisles');
fs.mkdirSync(shots, { recursive: true });
let app;
try {
  app = await electron.launch({ ...(process.argv.includes('--dev') ? { executablePath: await devExecutable(), args: [root] } : { executablePath, args: [] }), env });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.waitForLoadState('load');
  const resize = (width, height) => app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('file:'));
    win.setSize(...size);
    win.showInactive();
  }, [width, height]);
  await resize(1100, 780);
  const click = selector => page.locator(selector + ':visible').first().click();
  const shot = async name => {
    await page.screenshot({ path: path.join(shots, name + '.png') });
  };
  assert.match(await page.title(), /Archisles/);
  const checkLogo = async variant => {
    const logo = page.locator('.app-brand .archisles-logo:visible').first();
    const url = await logo.evaluate(el => getComputedStyle(el).backgroundImage);
    assert.ok(url.includes('lockup-' + variant), url);
    await page.evaluate(async src => { const img = new Image(); img.src = src; await img.decode(); }, url.slice(5, -2));
  };
  await checkLogo('primary');
  await page.waitForSelector('html[data-live-tasks=ready]');
  const empty = page.locator('#page-today .island-empty');
  await empty.locator('img').evaluate(img => img.decode());
  assert.equal(await empty.count(), 1);
  assert.equal(await page.locator('#page-today .stat-value').nth(1).innerText(), '0');
  assert.equal(await page.locator('#page-today .stat-value').nth(3).innerText(), '0');
  await shot('today');
  await empty.locator('button').click();
  await page.waitForSelector('#page-todos [data-todo-input]');
  await click('[data-goto=growth]');
  await shot('growth');
  await click('[data-goto=settings]');
  await click('[data-live-settings-tab=store]');
  await shot('store');
  await click('[data-live-settings-tab=about]');
  await page.locator('.island-about img').evaluate(img => img.decode());
  assert.ok((await page.locator('.island-about').innerText()).includes(version));
  await shot('about');
  await click('[data-theme-toggle]');
  await page.waitForSelector('html[data-theme=dark]');
  await checkLogo('reverse');
  await page.waitForSelector('#global-toast', { state: 'hidden' });
  await shot('dark');
  await resize(680, 600);
  await shot('narrow');
  await click('.island-about button');
  await page.waitForSelector('.settings-nav [data-live-settings-tab=plugins].active');
  assert.deepEqual(errors, []);
  console.log('Archisles', version, shots);
} finally {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
