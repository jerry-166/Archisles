import assert from 'node:assert/strict';
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seed } from '../tests/dashboard-fixture.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const build = path.join(root, 'dist', version, 'ActionWorkbench-win32-x64');
const dev = process.argv.includes('--dev');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effect-acceptance-'));
const env = { ...process.env, CLIENT_DATA_DIR: dir, CLIENT_TESTING: '1', WORKBENCH_DB_PATH: seed(path.join(dir, 'workbench.db')),
  WORKBENCH_WEB_DB_PATH: path.join(dir, 'missing.db'), CLIENT_PLUGIN_STORE_URL: 'http://127.0.0.1:1/index.json' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'CLIENT_PLUGIN_IDS', 'CLIENT_USER_PLUGINS_DIR', 'CLIENT_PLUGINS_DIR', 'CLIENT_NATIVE_PROBE']) delete env[key];

const app = await electron.launch({ ...(dev ? { args: [path.resolve(root)] } : { executablePath: path.join(build, 'ActionWorkbench.exe'), args: [] }),
  env, timeout: 30000 });
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  await page.waitForLoadState('load');
  const hostListeners = () => app.evaluate(({ session }) => session.defaultSession.listenerCount('will-download'));
  const initial = await hostListeners();
  const run = (command, payload) => page.evaluate(({ command, payload }) =>
    window.workbench.run('celebration', command, payload), { command, payload });
  const create = id => page.evaluate(id => window.workbench.effectFrame({ id, level: 'item', payload: { level: 'item' } }), id);
  const source = path.join(dir, 'sample.mjs');
  fs.writeFileSync(source, "export const meta = {name:'临时效果',level:'item'};\n" + ' '.repeat(70000) +
    `export default (ctx) => {
      const topLevel = window.top === window && window.parent === window;
      if (!ctx.assetUrl('asset_builtin_crane').startsWith('data:image/png;base64,')) throw new Error('未读取素材');
      ctx.root.textContent = JSON.stringify({ topLevel, workbench: typeof window.workbench, require: typeof window.require, process: typeof window.process });
    };`);
  await assert.rejects(run('effect.import', { path: source }), /明确启用/);
  await run('celebration.settings', { allow_code_plugins: true });
  const effect = await run('effect.import', { path: source });
  const created = await create(effect.id);
  assert.match(created.url, /^celebration:\/\/[0-9a-f-]+\/index\.html$/);
  await page.waitForTimeout(800);
  const result = await app.evaluate(async ({ BrowserWindow, session }, url) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url);
    if (!win) return { found: false };
    const details = await win.webContents.executeJavaScript(`(async () => ({
      text: document.getElementById('root')?.textContent,
      workbench: typeof window.workbench,
      require: typeof window.require,
      process: typeof window.process,
      state: window.__effectState,
      origin: location.origin,
      fetchDenied: await fetch('https://example.com').then(() => false, () => true),
    }))()`);
    return { found: true, visible: win.isVisible(), isolated: win.webContents.session !== session.defaultSession, ...details };
  }, created.url);
  assert.equal(result.found, true);
  assert.equal(result.visible, true);
  assert.equal(result.isolated, true);
  assert.equal(result.state, 'ready');
  assert.equal(result.workbench, 'undefined');
  assert.equal(result.require, 'undefined');
  assert.equal(result.process, 'undefined');
  assert.equal(result.origin, 'celebration://' + created.token);
  assert.equal(result.fetchDenied, true);
  assert.deepEqual(JSON.parse(result.text), { topLevel: true, workbench: 'undefined', require: 'undefined', process: 'undefined' });
  await page.evaluate((token) => window.workbench.releaseEffectFrame(token), created.token);
  await page.waitForTimeout(200);
  assert.equal(await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL() === url), created.url), false);
  fs.writeFileSync(source, "export const meta = {name:'错误模块',level:'item'}; export default 0;");
  const invalid = await run('effect.import', { path: source });
  await assert.rejects(create(invalid.id), /本地效果初始化失败/);
  await run('celebration.settings', { allow_code_plugins: false });
  await assert.rejects(create(effect.id), /未启用/);
  console.log('超过 64 KB 的本地效果、内置素材与关闭代码开关后拒绝播放通过');
  assert.equal(await hostListeners(), initial);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .some(w => w.webContents.getURL().startsWith('celebration:'))), false);
  console.log('错误模块拒绝、临时会话和宿主监听器数量不变通过');
  console.log('本地庆祝效果子窗口：独立 origin、无宿主桥接、无 Node、无网络，关闭释放通过');
} finally {
  await app.close();
  if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('effect-acceptance-')) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}