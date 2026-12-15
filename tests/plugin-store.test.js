import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { zipSync } from 'fflate';
import { createHost } from '../core/host.js';
import { openPluginLedger } from '../core/plugin-ledger.js';
import { sha256 as hash, signingBytes, treeHash } from '../core/plugin-trust.js';
import { fetchPluginIndex, installPluginFromIndex } from '../core/plugin-store.js';

async function writePlugin(directory, id, version = '1.0.0') {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({
    id, name: `测试插件 ${id}`, version, apiVersion: 1,
    runtime: 'runtime.js', ui: 'ui.js',
    pages: [{ id, title: `页面 ${id}`, icon: '◇' }],
    commands: [`${id.replace(/-/g, '.')}.ping`], config: {},
  }));
  await writeFile(path.join(directory, 'runtime.js'), `export async function createPlugin() { return { commands: { '${id.replace(/-/g, '.')}.ping': () => 'pong' }, snapshot: () => ({ id: '${id}' }) }; }\n`);
  await writeFile(path.join(directory, 'ui.js'), 'export function mount() {}\n');
}

async function packageOf(directory) {
  const files = {};
  for (const name of ['manifest.json', 'runtime.js', 'index.html']) files[name] = new Uint8Array(await readFile(path.join(directory, name)));
  return Buffer.from(zipSync(files, { level: 9 }));
}

test('用户旧包仅可查看与删除，重扫、重装、手动启用均不执行', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'client-user-plugins-'));
  const builtin = path.join(dir, 'builtin'); const user = path.join(dir, 'user');
  await mkdir(builtin, { recursive: true });
  await writePlugin(path.join(user, 'demo-one'), 'demo-one');
  const host = await createHost({ dataDir: path.join(dir, 'state'), pluginsDir: builtin, userPluginsDir: user });
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true }); });
  let plugins = (await host.snapshot()).plugins;
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].origin, 'user');
  assert.equal(plugins[0].status, 'disabled');
  assert.equal(plugins[0].quarantined, true);
  assert.equal(plugins[0].uiUrl, null);
  await assert.rejects(host.invoke('demo-one', 'demo.one.ping'), /未启用/);
  await assert.rejects(host.setEnabled('demo-one', true), /不启用/);
  await assert.rejects(host.reinstall('demo-one'), /不启用/);

  await writePlugin(path.join(user, 'demo-two'), 'demo-two');
  await host.reloadPlugins();
  plugins = (await host.snapshot()).plugins;
  assert.deepEqual(plugins.map((plugin) => plugin.id).sort(), ['demo-one', 'demo-two']);

  await host.uninstall('demo-one');
  assert.equal(existsSync(path.join(user, 'demo-one')), false);
  plugins = (await host.snapshot()).plugins;
  assert.deepEqual(plugins.map((plugin) => plugin.id), ['demo-two']);
  const state = await host.exportState();
  assert.equal(state.plugins['demo-one'].uninstalled, true);

  await writePlugin(path.join(user, 'demo-one'), 'demo-one');
  await host.reloadPlugins();
  plugins = (await host.snapshot()).plugins;
  assert.ok(plugins.some((plugin) => plugin.id === 'demo-one' && plugin.status === 'disabled' && plugin.uninstalled));
});

test('插件商店校验索引、sha256 并安装到目录，校验失败不留下文件', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'client-plugin-store-'));
  const packageDir = path.join(dir, 'package');
  await mkdir(packageDir);
  const manifest = { id: 'store-demo', name: '商店示例', version: '1.0.0', apiVersion: 2, runtime: 'runtime.js',
    pages: [{ id: 'home', title: '首页', entry: 'index.html', placement: 'nav' }] };
  await writeFile(path.join(packageDir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(packageDir, 'index.html'), '<p>示例</p>');
  await writeFile(path.join(packageDir, 'runtime.js'), 'throw new Error("不得执行");');
  const key = generateKeyPairSync('ed25519');
  const keys = [{ keyId: 'test', purpose: 'index', publicKey: key.publicKey, from: '2020-01-01', until: '2100-01-01' }];
  const ledger = openPluginLedger(dir);
  t.after(() => { ledger.close(); return rm(dir, { recursive: true, force: true }); });
  const zip = await packageOf(packageDir);
  const item = { id: manifest.id, publisherId: 'demo', name: manifest.name, version: manifest.version,
    package: 'store-demo.zip', sha256: hash(zip), treeHash: await treeHash(packageDir) };
  const index = { version: 2, generatedAt: new Date().toISOString(), keyId: 'test', payload: { sequence: 1, plugins: [item] } };
  const resign = () => { index.signature = sign(null, signingBytes('index', index), key.privateKey).toString('base64'); };
  resign();
  const server = http.createServer((request, response) => {
    if (request.url === '/index.json') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(index)); return; }
    if (request.url === '/store-demo.zip') { response.setHeader('content-type', 'application/zip'); response.end(zip); return; }
    response.statusCode = 404; response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const indexUrl = `${origin}/index.json`;
  await assert.rejects(fetchPluginIndex(indexUrl), /签名校验失败/);
  const loaded = await fetchPluginIndex(indexUrl, { keys, ledger });
  assert.equal(loaded.plugins[0].id, 'store-demo');

  const options = { pluginId: item.id, envelope: loaded.envelope, keys, ledger, confirm: () => true, indexUrl, pluginsDir: path.join(dir, 'installed') };
  const installed = await installPluginFromIndex(options);
  assert.equal(installed.id, item.id);
  assert.ok(existsSync(path.join(installed.dir, 'manifest.json')));
  item.sha256 = '0'.repeat(64);
  index.payload.sequence++;
  resign();
  await assert.rejects(installPluginFromIndex({ ...options, envelope: index }), /同一版本/);
  item.version = '1.1.0';
  index.payload.sequence++;
  resign();
  await assert.rejects(installPluginFromIndex({ ...options, envelope: index }), /校验失败/);
  assert.equal(ledger.current(item.id).sha256, hash(zip));
  assert.ok(existsSync(path.join(installed.dir, 'manifest.json')));
});

test('授权账本损坏时保留原文件，内置插件可用，拒绝用户包管理与授权恢复', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'client-damaged-ledger-'));
  const builtin = path.join(dir, 'builtin');
  const user = path.join(dir, 'user');
  const file = path.join(dir, 'plugins.db');
  await writeFile(file, 'damaged-ledger');
  await writePlugin(path.join(builtin, 'demo'), 'demo');
  await writePlugin(path.join(user, 'old'), 'old');
  const host = await createHost({ dataDir: dir, pluginsDir: builtin, userPluginsDir: user });
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true }); });
  assert.match((await host.snapshot()).ledgerError, /账本不可用/);
  assert.equal(await host.invoke('demo', 'demo.ping'), 'pong');
  await assert.rejects(host.uninstall('old'), /账本不可用/);
  await assert.rejects(host.resetApprovals(), /账本不可用/);
  assert.equal(await readFile(file, 'utf8'), 'damaged-ledger');
});

test('内置目录与用户目录存在同 ID 时以内置为准', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'client-plugin-duplicate-'));
  const builtin = path.join(dir, 'builtin'); const user = path.join(dir, 'user');
  await writePlugin(path.join(builtin, 'same-id'), 'same-id', '1.0.0');
  await writePlugin(path.join(user, 'same-id'), 'same-id', '2.0.0');
  const host = await createHost({ dataDir: path.join(dir, 'state'), pluginsDir: builtin, userPluginsDir: user });
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true }); });
  const plugins = (await host.snapshot()).plugins;
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].version, '1.0.0');
  assert.equal(plugins[0].origin, 'builtin');
});
