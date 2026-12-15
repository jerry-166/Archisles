import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import { extractFile } from '@electron/asar';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seed } from '../tests/dashboard-fixture.js';
import { openCommunityStorage } from '../core/community-storage.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const build = path.join(root, 'dist', version, 'ActionWorkbench-win32-x64');
const dev = process.argv.includes('--dev');
const archive = path.join(build, 'resources', 'app.asar');
const assets = ['core/community-resources.js', 'core/community-storage.js', 'desktop/community.js',
  'desktop/community-preload.cjs', 'renderer/community.js', 'renderer/community.css', 'renderer/prototype.js',
  ...['manifest.json', 'runtime.js', 'ui/app.js', 'ui/style.css', 'ui/index.html'].map((f) => 'samples/focus-counter/' + f)];
if (!dev) for (const file of assets) {
  assert.ok(fs.readFileSync(path.join(root, file)).equals(extractFile(archive, path.normalize(file))), file);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-acceptance-'));
const env = { ...process.env, CLIENT_DATA_DIR: dir, CLIENT_TESTING: '1', WORKBENCH_DB_PATH: seed(path.join(dir, 'workbench.db')),
  WORKBENCH_WEB_DB_PATH: path.join(dir, 'missing.db'), CLIENT_PLUGIN_STORE_URL: 'http://127.0.0.1:1/index.json' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'CLIENT_PLUGIN_IDS', 'CLIENT_USER_PLUGINS_DIR', 'CLIENT_PLUGINS_DIR', 'CLIENT_NATIVE_PROBE']) delete env[key];
let traffic = 0;
const server = http.createServer((_, res) => { traffic++; res.end('local fixture'); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = 'http://127.0.0.1:' + server.address().port + '/check';

async function verify(restarted) {
  const app = await electron.launch({ ...(dev ? { args: [path.resolve(root)] } : { executablePath: path.join(build, 'ActionWorkbench.exe'), args: [] }),
    env, timeout: 30000 });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.waitForLoadState('load');
    // 让 Chromium 完成跨进程 iframe 的实际合成与命中测试，不抢前台焦点。
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('file:')).showInactive());
    await page.locator('[data-goto=settings]:visible').first().click();
    await page.locator('.settings-nav [data-live-settings-tab=plugins]:visible').first().click();
    await page.locator('[data-community-demo]:visible').click();
    const frame = page.frameLocator('#page-community iframe');
    const waitValue = (value) => frame.locator('#count').filter({ hasText: new RegExp('^' + value + '$') }).waitFor();
    await waitValue(restarted ? 1 : 0);
    await page.screenshot({ path: path.join(root, 'artifacts', 'p1-initial.png') });
    if (restarted) {
      await frame.locator('#clear').click();
      await page.locator('.community-confirm [value=no]').click();
      await waitValue(1);
      await frame.locator('#clear').click();
      await page.locator('.community-confirm [value=yes]').click();
      await waitValue(0);
      console.log('跨启动读取及宿主确认取消、清空通过');
      return;
    }
    const child = page.frames().find((f) => f.url().startsWith('plugin://focus-counter/'));
    assert.ok(child);
    const edge = await child.evaluate(async (url) => {
      let parentReadable = false;
      try { parentReadable = !!parent.document.body; } catch {}
      const fetchDenied = await fetch(url).then(() => false, () => true);
      const otherDenied = await import('plugin://other/ui/app.js').then(() => false, () => true);
      let storageDenied = false;
      try { localStorage.setItem('page-test', 'private'); } catch { storageDenied = true; }
      let idbDenied = false;
      try { indexedDB.open('page-test'); } catch { idbDenied = true; }
      let cookieDenied = false;
      try { void document.cookie; } catch { cookieDenied = true; }
      return [typeof window.require, typeof window.process, typeof window.workbench, typeof window.pluginRuntime,
        parentReadable, fetchDenied, otherDenied, storageDenied, idbDenied, cookieDenied, window.origin, location.origin];
    }, address);
    assert.deepEqual(edge, ['undefined', 'undefined', 'undefined', 'undefined', false, true, true, true, true, true, 'null', 'plugin://focus-counter']);
    const runtime = await app.evaluate(async ({ BrowserWindow }, url) => {
      const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('file:'));
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === 'plugin://focus-counter/runtime.html');
      const contents = win.webContents;
      const details = await contents.executeJavaScript(`(async () => [
        typeof window.process, typeof window.require, typeof window.workbench, typeof window.pluginRuntime,
        localStorage.getItem('page-test'), await fetch(${JSON.stringify(url)}).then(() => false, () => true),
        await pluginRuntime.call('unregistered', {}).then(() => false, () => true)
      ])()`);
      return [win.isVisible(), main.webContents.session !== contents.session, ...details];
    }, address);
    assert.deepEqual(runtime, [false, true, 'undefined', 'undefined', 'undefined', 'object', null, true, true]);
    console.log('前台和后台能力、来源、存储分区与网络限制通过');
    const stateFile = path.join(dir, 'state.json');
    const prior = fs.statSync(stateFile).mtimeMs;
    await frame.locator('#add').click();
    try { await waitValue(1); }
    catch (error) {
      console.log(await child.evaluate(() => document.body.innerText), errors);
      await page.screenshot({ path: path.join(root, 'artifacts', 'p1-failure.png') });
      throw error;
    }
    await page.getByText('专注计数 · 记录已保存', { exact: true }).first().waitFor();
    assert.equal(fs.statSync(stateFile).mtimeMs, prior);
    const record = await page.evaluate(async () => window.workbench.community({
      type: 'call', id: 'invalid', instanceId: 'expired', method: 'storage.get', params: { key: 'count' },
    }));
    assert.equal(record.error.code, 'FORBIDDEN');
    await page.locator('#page-community [data-theme-toggle]').click();
    await frame.locator('html[data-theme=dark]').waitFor();
    assert.equal(await child.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), 'rgb(35, 38, 32)');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().startsWith('file:')).setSize(700, 600));
    await page.waitForFunction(() => window.innerWidth < 750);
    assert.ok(await child.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(root, 'artifacts', 'p1-counter.png') });
    await page.locator('#page-community .app-page-head [data-goto=settings]').click();
    await page.locator('#page-community iframe').waitFor({ state: 'detached' });
    assert.equal(traffic, 0);
    assert.deepEqual(errors, []);
    console.log('页面命令、写入、提示、失效实例、深色窄窗、离开销毁均通过');
  } finally { await app.close(); }
}
try {
  await verify(false);
  const store = openCommunityStorage(dir);
  const identity = { id: 'focus-counter', publisherId: 'workbench-demo' };
  try {
    assert.equal(store.run(identity, 'storage.get', { key: 'count' }), 1);
    assert.equal(store.logs(identity)[0].message, '专注次数已保存');
  } finally { store.close(); }
  await verify(true);
  assert.equal(traffic, 0);
} finally {
  server.close();
  if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('p1-acceptance-')) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
