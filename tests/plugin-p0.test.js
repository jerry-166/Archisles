import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { validateManifest } from '../core/contract.js';
import { signingBytes, sha256, treeHash, verifyIndex, verifyPackageIdentity } from '../core/plugin-trust.js';
import { openPluginLedger } from '../core/plugin-ledger.js';
import { installPluginFromIndex, verifyInstalled } from '../core/plugin-store.js';

const grant = 'data.read:mail-workflow/company.summary';
const provider = { id: 'mail-workflow', version: '1.0.0', publisherId: 'official', sha256: 'c'.repeat(64), enabled: true,
  manifest: { exports: { 'company.summary': { kind: 'query', fields: ['id', 'name'], command: 'company.summary', description: '公司摘要' } } } };
const key = generateKeyPairSync('ed25519');
const keys = ['index', 'package'].map((purpose) => ({ keyId: purpose, purpose, publicKey: key.publicKey, from: '2020-01-01', until: '2100-01-01' }));
function signed(purpose, data) {
  const row = { ...data, keyId: purpose };
  return { ...row, signature: sign(null, signingBytes(purpose, row), key.privateKey).toString('base64') };
}

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'p0-workbench-'));
  const pluginsDir = path.join(dir, 'plugins');
  const source = path.join(dir, 'source');
  await mkdir(source);
  const env = { ledger: openPluginLedger(dir), source, pluginsDir };
  t.after(async () => { env.ledger.close(); await rm(dir, { recursive: true, force: true }); });
  env.restart = () => { env.ledger.close(); env.ledger = openPluginLedger(dir); };
  env.release = async (sequence, version, override = {}) => {
    const m = { id: 'job-board', version, name: '示例', apiVersion: 2, runtime: 'runtime.js',
      pages: [{ id: 'home', placement: 'nav', entry: 'ui.html', title: '看板' }], permissions: ['ui.toast'], grants: [grant], ...override };
    const files = { 'manifest.json': strToU8(JSON.stringify(m)), 'ui.html': strToU8('示例'), 'runtime.js': strToU8('throw Error("不可执行");') };
    for (const [file, bytes] of Object.entries(files)) await writeFile(path.join(source, file), bytes);
    const bytes = zipSync(files);
    const item = { id: m.id, publisherId: 'demo', version, name: m.name, sha256: sha256(bytes), treeHash: await treeHash(source), package: 'plugin.zip' };
    const envelope = signed('index', { version: 2, generatedAt: new Date().toISOString(), payload: { sequence, plugins: [item] } });
    const install = (args = {}) => installPluginFromIndex({ indexUrl: 'https://store.example/index.json', keys, ledger: env.ledger, pluginsDir, envelope, pluginId: m.id,
      fetchImpl: async () => new Response(bytes), confirm: () => true, providers: [provider], ...args });
    return { m, item, envelope, install, bytes };
  };
  return env;
}

test('v2 对页面、配置、授权、导出和保留 ID 严格校验，忽略自称档位', async (t) => {
  const env = await setup(t);
  const { m } = await env.release(1, '1.0.0');
  const validate = (patch) => validateManifest({ ...m, ...patch }, env.source);
  const page = m.pages[0];
  assert.deepEqual(validate({ permissions: undefined }).permissions, []);
  for (const patch of [
    { permissions: ['network'] }, { permissions: ['ui.toast', 'ui.toast'] }, { grants: ['command.invoke:mail-workflow'] },
    { grants: ['data.read:mail-workflow/*'] }, { grants: ['data.read:job-board/self'] }, { id: 'celebration' },
    { pages: [page, page] }, { pages: [{ ...page, entry: '../ui.html' }] }, { pages: [{ ...page, entry: 'C:/app.html' }] },
    { pages: Array.from({ length: 6 }, (_, i) => ({ ...page, id: 'p' + i })) },
    { exports: { bad: { kind: 'action' } } }, { config: { bad: { type: 'boolean', default: 'yes' } } }, { version: 'abc' },
  ]) assert.throws(() => validate(patch));
  assert.equal(validate({ tier: 'first-party' }).tier, undefined);
  assert.equal(validate({ pages: [page, { ...page, id: 'sub', placement: 'sub' }] }).pages.length, 2);
});

test('官方身份需专用签名，索引签名、未知密钥和失效密钥不能代替包签名', async (t) => {
  const env = await setup(t);
  const { item, envelope } = await env.release(1, '1.0.0');
  assert.equal(verifyPackageIdentity(verifyIndex(envelope, keys).plugins[0], keys), 'community');
  const official = { ...item, id: 'celebration', publisherId: 'official' };
  const good = signed('package', official);
  assert.equal(verifyPackageIdentity(good, keys), 'first-party');
  for (const bad of [official, signed('index', official), signed('package', item), { ...good, version: '1.0.1' }, { ...good, signature: 'bad' }]) {
    assert.throws(() => verifyPackageIdentity(bad, keys));
  }
  assert.throws(() => verifyPackageIdentity(good, keys.map((k) => ({ ...k, revoked: true }))));
  assert.throws(() => verifyPackageIdentity(good, keys.map((k) => ({ ...k, until: '2001-01-01' }))));
  assert.throws(() => verifyIndex({ ...envelope, payload: { sequence: 2, plugins: [] } }, keys));
});

test('授权只读字段冻结，撤权即时拒绝、留痕、重启保留', async (t) => {
  const env = await setup(t);
  const first = await env.release(1, '1.0.0');
  await assert.rejects(first.install({ providers: [] }), /只读导出/);
  await first.install();
  const caller = { ...first.item, enabled: true };
  const more = structuredClone(provider);
  more.manifest.exports['company.summary'].fields.push('status');
  assert.deepEqual(env.ledger.authorize(caller, grant, more), ['id', 'name']);
  assert.throws(() => env.ledger.authorize(caller, grant, { ...provider, enabled: false }), { code: 'FORBIDDEN' });
  assert.equal(env.ledger.authorize(caller, 'ui.toast'), true);
  assert.equal(env.ledger.revoke(caller.id, grant), true);
  env.restart();
  assert.throws(() => env.ledger.authorize(caller, grant, provider), { code: 'FORBIDDEN' });
  assert.equal(env.ledger.history(caller.id)[0].result, 'FORBIDDEN');
  const next = await env.release(2, '1.1.0');
  await next.install();
  assert.throws(() => env.ledger.authorize({ ...next.item, enabled: true }, grant, provider), { code: 'FORBIDDEN' });
  env.ledger.revokeAll();
  assert.deepEqual(env.ledger.list(caller.id), []);
});

test('拒绝更新、模拟中断和候选检查失败保留旧版，回滚后不复活授权', async (t) => {
  const env = await setup(t);
  const first = await env.release(1, '1.0.0');
  const old = await first.install();
  const next = await env.release(2, '1.1.0');
  await assert.rejects(next.install({ confirm: () => false }), /未批准/);
  await assert.rejects(next.install({ checkCandidate: () => { throw new Error('模拟激活失败'); } }), /模拟激活失败/);
  env.restart();
  assert.equal(env.ledger.current(old.id).version, old.version);
  assert.equal((await verifyInstalled(old.dir, first.item)).id, old.id);
  assert.ok(!(await readdir(env.pluginsDir)).some((name) => name.startsWith('.staging-')));
  await next.install();
  assert.equal(env.ledger.current(old.id).version, '1.1.0');
  await assert.rejects(first.install(), /序号/);
  assert.equal(env.ledger.rollback(old.id).version, old.version);
  assert.deepEqual(env.ledger.list(old.id), []);
  env.restart();
  assert.equal(env.ledger.current(old.id).version, old.version);
});

test('候选目录就位后安装进程提前退出，重启仍保留旧指针，可以安全重试', async (t) => {
  const env = await setup(t);
  const first = await env.release(1, '1.0.0');
  const installed = await first.install();
  const next = await env.release(2, '1.1.0', { grants: [] });
  const script = `
    import { createPublicKey } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { installPluginFromIndex } from '${new URL('../core/plugin-store.js', import.meta.url)}';
    import { openPluginLedger } from '${new URL('../core/plugin-ledger.js', import.meta.url)}';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const ledger = openPluginLedger(input.dir);
    await installPluginFromIndex({ indexUrl: 'https://store.example/index.json',
      ledger, pluginsDir: input.pluginsDir, pluginId: 'job-board', envelope: input.envelope,
      keys: [{ ...input.key, publicKey: createPublicKey(input.key.publicKey) }],
      fetchImpl: async () => new Response(Buffer.from(input.bytes, 'base64')),
      confirm: () => true, checkCandidate: () => process.exit(73),
    });
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 15000, windowsHide: true, encoding: 'utf8',
    input: JSON.stringify({ dir: path.dirname(env.pluginsDir), pluginsDir: env.pluginsDir, envelope: next.envelope,
      bytes: Buffer.from(next.bytes).toString('base64'), key: { ...keys[0], publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }) } }),
  });
  assert.equal(result.status, 73, result.stderr);
  env.restart();
  assert.equal(env.ledger.current(installed.id).sha256, installed.sha256);
  assert.equal((await verifyInstalled(installed.dir, first.item)).version, '1.0.0');
  assert.equal((await next.install()).version, '1.1.0');
});

test('文件树复验覆盖非入口资源，拒绝安装时内容变化', async (t) => {
  const env = await setup(t);
  const first = await env.release(1, '1.0.0');
  const installed = await first.install();
  await writeFile(path.join(installed.dir, 'extra.css'), 'body{}');
  await assert.rejects(verifyInstalled(installed.dir, first.item), /文件树/);
  const next = await env.release(2, '2.0.0');
  await assert.rejects(next.install({ checkCandidate: (_, dir) => writeFile(path.join(dir, 'runtime.js'), 'changed') }), /文件树/);
  assert.equal(env.ledger.current(first.item.id).version, '1.0.0');
});
