import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { validateProfile, validateChannel } from '../scripts/release-profile.mjs';
import { storeFixture } from './store-fixture.js';

function prepare(t) {
  const fixture = storeFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = fixture.keys.map(k => ({ ...k, publicKey: k.publicKey.export({ type: 'spki', format: 'pem' }) }));
  const profile = { indexUrl: 'https://store.example/v2/index.json', keys };
  const put = (file, value) => fs.writeFileSync(path.join(dir, file), Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return { fixture, dir, profile, put };
}

test('发布配置拒绝不可信地址、私钥、重复用途密钥和过期密钥', t => {
  const { profile } = prepare(t);
  assert.equal(validateProfile(profile).keys.length, 3);
  for (const indexUrl of ['http://test.invalid/index.json', 'https://test.invalid/index.json?secret=x', 'https://x@y.invalid/index.json']) {
    assert.throws(() => validateProfile({ ...profile, indexUrl }));
  }
  const [a, ...other] = profile.keys;
  for (const bad of [{ publicKey: '-----BEGIN PRIVATE KEY-----' }, { publicKey: other[0].publicKey },
    { revoked: true }, { until: '2021-01-01' }, { keyId: other[0].keyId }]) {
    assert.throws(() => validateProfile({ ...profile, keys: [{ ...a, ...bad }, ...other] }));
  }
});

test('发布前复核双签名、每个 ZIP、内容树和封禁状态，全程不运行插件', t => {
  const { fixture, dir, profile, put } = prepare(t);
  fixture.update(1, '1.0.0', { listed: false });
  put('index.json', fixture.index);
  put('blocked.json', fixture.blocks);
  assert.deepEqual(validateChannel(profile, dir), { index: 1, blocked: 1, packages: 0 });
  fixture.update(2, '1.0.0');
  const item = { ...fixture.item, package: 'packages/example-timer-1.0.0.zip' };
  put('index.json', fixture.signed('index', { sequence: 2, plugins: [item] }));
  fs.mkdirSync(path.join(dir, 'packages'));
  put(item.package, fixture.bytes);
  assert.equal(validateChannel(profile, dir).packages, 1);
  put(item.package, Buffer.from('changed'));
  assert.throws(() => validateChannel(profile, dir), /发布包摘要/);
  put(item.package, fixture.bytes);
  put('blocked.json', fixture.signed('blocked', { sequence: 3, blocked: [{ id: item.id, reason: '暂停' }] }));
  assert.throws(() => validateChannel(profile, dir), /封禁/);
  put('blocked.json', { ...fixture.blocks, signature: 'x' });
  assert.throws(() => validateChannel(profile, dir), /签名/);
  put('blocked.json', fixture.signed('blocked', { sequence: 4, blocked: [] }, Date.now() - 8 * 86400000));
  assert.throws(() => validateChannel(profile, dir), /时间/);
});
