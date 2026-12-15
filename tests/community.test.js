import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkMessage, openCommunityStorage, QUOTA } from '../core/community-storage.js';
import { resourceResponse, readCommunityBundle } from '../core/community-resources.js';

const owner = { id: 'focus-counter', publisherId: 'sample' };
function workspace(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'p1-storage-'));
  const store = openCommunityStorage(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

test('页面与后台共享键值，其他插件、转让后的发布者和伪造参数均不能访问', (t) => {
  const store = workspace(t);
  const key = '自定义';
  const value = { saved: true };
  store.run(owner, 'storage.mutate', { key, value });
  assert.deepEqual(store.run(owner, 'storage.get', { key }), value);
  for (const other of [{ ...owner, id: 'other' }, { ...owner, publisherId: 'other' }]) {
    assert.equal(store.run(other, 'storage.read', { key, owner }), null);
    assert.equal(store.run(other, 'storage.remove', { key }), false);
  }
  store.log(owner, '测试');
  assert.equal(store.logs(owner).length, 1);
  store.clear(owner);
  assert.deepEqual(store.logs(owner), []);
  assert.equal(store.usage(owner), 0);
});

test('按 UTF-8 计量请求和数据，写入超额后保留原值，删除后可继续写', (t) => {
  const store = workspace(t);
  assert.throws(() => checkMessage('汉'.repeat(180000)), { code: 'PAYLOAD_TOO_LARGE' });
  const value = 'x'.repeat(512000);
  for (let i = 0; i < 10; i++) {
    const result = store.run(owner, 'storage.set', { key: String(i), value });
    assert.equal(result.warning, result.used >= 3 * 1024 * 1024);
  }
  store.run(owner, 'storage.set', { key: 'marker', value: 'ok' });
  assert.ok(store.usage(owner) < QUOTA);
  assert.throws(() => store.run(owner, 'storage.set', { key: 'marker', value }), { code: 'QUOTA_EXCEEDED' });
  assert.equal(store.run(owner, 'storage.get', { key: 'marker' }), 'ok');
  store.run(owner, 'storage.remove', { key: '0' });
  store.run(owner, 'storage.set', { key: 'marker', value });
});

test('分页与日志截断按插件分开，不开放任意存储方法', (t) => {
  const store = workspace(t);
  for (let k = 0; k < 101; k++) store.run(owner, 'storage.set', { key: String(k), value: k });
  const { keys, next } = store.run(owner, 'storage.list');
  assert.equal(keys.length, 100);
  assert.equal(store.run(owner, 'storage.list', { after: next }).keys.length, 1);
  assert.throws(() => store.run(owner, 'storage.reset', { key: '1' }), { code: 'FORBIDDEN' });
  for (let i = 0; i < 25; i++) store.log(owner, String(i));
  assert.equal(store.logs(owner).length, 20);
  assert.equal(store.logs({ ...owner, id: 'other' }).length, 0);
});

test('资源路由限制站点、文件类型、页面与后台入口，并附加 CSP', async () => {
  const bundle = readCommunityBundle(fileURLToPath(new URL('../samples/focus-counter', import.meta.url)), 'sample');
  const get = (name, role = 'page') => resourceResponse(bundle, role, { method: 'GET', url: bundle.origin + '/' + name });
  const doc = get('ui/index.html?nonce=abc');
  assert.equal(doc.status, 200);
  assert.match(doc.headers.get('content-security-policy'), /connect-src 'none'/);
  assert.match(doc.headers.get('content-security-policy'), /script-src 'self' plugin:;/);
  assert.equal(doc.headers.get('access-control-allow-origin'), '*');
  assert.equal(get('ui/app.js').status, 200);
  assert.equal(get('runtime.js', 'runtime').status, 200);
  assert.equal(get('ui/index.html', 'runtime').status, 403);
  assert.match(await get('runtime.html', 'runtime').text(), /runtime.js/);
  for (const name of ['runtime.html', 'runtime.js', 'manifest.json', '%2e%2e%2fmain.cjs', 'ui/%5cother']) assert.equal(get(name).status, 403);
  assert.equal(resourceResponse(bundle, 'page', { method: 'GET', url: 'plugin://other/ui/app.js' }).status, 403);
});
