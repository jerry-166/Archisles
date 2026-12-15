import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, cpSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { companyProvider, createExportGateway } from '../core/plugin-exports.js';
import { openPluginLedger } from '../core/plugin-ledger.js';
import { treeHash } from '../core/plugin-trust.js';
import { readCommunityBundle } from '../core/community-resources.js';

function temp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'p3-exports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t) {
  let ledger;
  t.after(() => ledger?.close());
  ledger = openPluginLedger(temp(t));
  const providers = new Map();
  const query = createExportGateway({ ledger, lookup: id => providers.get(id), timeout: 100 });
  const register = (id, other) => {
    const request = 'data.read:' + other + '/summary';
    const descriptor = { kind: 'query', command: 'get', description: '摘要', fields: ['name', 'secret'] };
    const instance = { id, version: '1.0.0', enabled: true, treeHash: id, sha256: id, publisherId: 'test',
      manifest: { grants: [request], exports: { summary: descriptor } }, query: () => ({ name: '甲', secret: '乙' }) };
    providers.set(id, instance);
    ledger.commit(instance, null, [{ request, providerId: other, providerPublisher: 'test', fields: ['name'], command: 'get', description: '摘要' }]);
    return { instance, request, read: chain => query(instance, 'data.read', { providerId: other, export: 'summary' }, chain) };
  };
  return { register, ledger, providers };
}

test('字段按已批准交集裁剪，拒绝嵌套数据、发布者变动和撤销后的迟到结果', async t => {
  const { register, ledger } = setup(t);
  const a = register('a', 'b');
  const b = register('b', 'a').instance;
  assert.deepEqual(await a.read(), { name: '甲' });
  b.query = () => [{ name: { secret: 1 }, secret: true }];
  assert.deepEqual(await a.read(), [{}]);
  b.publisherId = 'replacement';
  await assert.rejects(a.read(), { code: 'FORBIDDEN' });
  b.publisherId = 'test';
  b.query = () => { ledger.revoke('a', a.request); return { name: '不可见' }; };
  await assert.rejects(a.read(), { code: 'FORBIDDEN' });
  assert.equal(ledger.history('a')[0].result, 'FORBIDDEN');
});

test('并发反向调用均遇环即停，四层截止，超时不影响独立查询', async t => {
  const { register } = setup(t);
  const a = register('a', 'b');
  const b = register('b', 'a');
  a.instance.query = (_, __, chain) => a.read(chain);
  b.instance.query = (_, __, chain) => b.read(chain);
  await Promise.all([a, b].map(client => assert.rejects(client.read(), { code: 'CALL_CYCLE' })));
  await assert.rejects(a.read(['x','y','z','a']), { code: 'CALL_DEPTH' });
  b.instance.query = () => new Promise(() => {});
  a.instance.query = () => ({ name: '仍可用' });
  const slow = assert.rejects(a.read(), { code: 'TIMEOUT' });
  assert.deepEqual(await b.read(), { name: '仍可用' });
  await slow;
});
test('公司导出只给来源键和名称，停用时不公开', () => {
  const entry = { origin: 'builtin', active: true, status: 'enabled', manifest: { version: '1' },
    instance: { providers: { 'career.companies': () => [{ id: 23, name: '甲', status: '通过', notes: '私有' }] } } };
  const source = companyProvider(entry);
  assert.deepEqual(source.query('companies.publicSummary'), [{ id: 'mail-workflow/company/23', name: '甲' }]);
  assert.throws(() => source.query('mail.sync'), { code: 'FORBIDDEN' });
  entry.active = false;
  assert.equal(companyProvider(entry), null);
});
test('按已核验的同一份静态资源提供页面，目录改动后拒绝再次加载', async t => {
  const dir = temp(t);
  cpSync(new URL('../samples/focus-counter/', import.meta.url), dir, { recursive: true });
  const digest = await treeHash(dir);
  const bundle = readCommunityBundle(dir, 'test', digest);
  appendFileSync(path.join(dir, 'ui', 'app.js'), '\n// changed');
  assert.ok(!bundle.files.get('ui/app.js').body.toString().includes('// changed'));
  assert.throws(() => readCommunityBundle(dir, 'test', digest), /校验失败/);
});
