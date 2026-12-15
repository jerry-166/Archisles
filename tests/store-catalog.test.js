import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storeFixture } from './store-fixture.js';
import { createCatalog, verifiedRelease } from '../core/store-catalog.js';
import { openPluginLedger } from '../core/plugin-ledger.js';
import { installPluginFromIndex } from '../core/plugin-store.js';

function setup(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'test-store-'));
  const ledger = openPluginLedger(dir);
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  const fixture = storeFixture();
  const fetchImpl = async url => {
    const bytes = fixture.response(url);
    return new Response(bytes, { status: bytes ? 200 : 503 });
  };
  const start = () => createCatalog({ url: 'https://store.example/index.json', ledger, fetchImpl, keys: fixture.keys });
  return { fixture, ledger, start, dir, fetchImpl };
}

test('没有封禁清单时只表示无法判断封禁，不把已安装插件判为 blocked', () => {
  const catalog = createCatalog({ ledger: null, url: 'https://store.example/index.json', keys: [] });
  assert.equal(catalog.reason({ id: 'focus-counter', sha256: 'a'.repeat(64) }), '');
});

test('仅索引有效、封禁清单签名无效时不误判封禁，仍拒绝安装', async t => {
  const { fixture, start } = setup(t);
  fixture.blocks.signature = 'invalid';
  const catalog = start();
  const result = await catalog.refresh();
  assert.equal(result.online, false);
  assert.equal(result.plugins[0].reason, '');
  assert.throws(() => catalog.permit(fixture.item.id), /有效索引与封禁清单/);
});

test('原发布者卸载后换作者也要求签名条目包含转让标记', t => {
  const { fixture, ledger } = setup(t);
  const item = fixture.item;
  ledger.commit(item, null, []);
  ledger.uninstall(item.id);
  const successor = { ...item, publisherId: 'another', version: '2.0.0', sha256: 'e'.repeat(64) };
  assert.throws(() => ledger.commit(successor, null, []), /转让标记/);
  assert.equal(ledger.current(item.id), null);
  ledger.commit({ ...successor, transferredFrom: item.publisherId }, null, []);
  assert.equal(ledger.publisher(item.id), successor.publisherId);
  assert.deepEqual(ledger.list(item.id), []);
});

test('离线只读缓存，过期清单、旧序号和签名损坏禁止新安装，独立处理最新封禁', async t => {
  const { fixture, start } = setup(t);
  const catalog = start();
  const id = fixture.item.id;
  assert.equal((await catalog.refresh()).online, true);
  fixture.update(2, '1.1.0', { blocked: [{ id, reason: '暂停' }] });
  fixture.index.payload.plugins[0].name = '修改过的条目';
  const result = await catalog.refresh();
  assert.equal(result.online, false);
  assert.equal(result.plugins[0].version, '1.0.0');
  assert.equal(result.plugins[0].reason, '暂停');
  fixture.update(1, '1.0.0');
  assert.equal((await catalog.refresh()).online, false);
  assert.throws(() => catalog.permit(id));
  fixture.update(3, '1.2.0', { time: Date.now() - 8 * 86400000 });
  assert.match((await catalog.refresh()).warning, /较旧/);
  fixture.offline = true;
  const cached = start();
  assert.equal((await cached.refresh()).plugins[0].version, '1.2.0');
  assert.throws(() => cached.permit(id));
});

test('已安装凭据独立于最新索引，安装指针和发布者必须与原始签名一致', async t => {
  const { fixture, ledger, start, dir, fetchImpl } = setup(t);
  const catalog = start();
  const item = fixture.item;
  await catalog.refresh();
  const provider = { enabled: true, id: 'mail-workflow', publisherId: 'official', version: '1', sha256: '1',
    manifest: { exports: { 'company.summary': { kind: 'query', fields: ['id'], command: 'public', description: '摘要' } } } };
  await installPluginFromIndex({ envelope: catalog.permit(item.id), pluginId: item.id, providers: [provider],
    indexUrl: 'https://store.example/index.json', ledger, fetchImpl, pluginsDir: path.join(dir,'plugins'), keys: fixture.keys, confirm: () => true });
  fixture.update(2, '1.1.0', { listed: false });
  assert.deepEqual((await catalog.refresh()).plugins, []);
  assert.throws(() => catalog.permit(item.id));
  assert.equal(verifiedRelease(ledger, item, fixture.keys).id, item.id);
  assert.throws(() => verifiedRelease(ledger, { ...item, publisherId: 'new-owner' }, fixture.keys), /不一致/);
});
