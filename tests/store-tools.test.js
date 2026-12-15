import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { verifyBlocks, verifyIndex, verifyPackageIdentity } from '../core/plugin-trust.js';

test('投稿校验、可复现打包、官方签名和两份独立清单均可用离线临时密钥验证', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-sign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const output = path.join(dir, 'packages');
  fs.mkdirSync(source);
  const p = file => path.join(source, file);
  const run = (name, args, input, ok = true) => {
    const r = spawnSync(process.execPath, ['scripts/' + name + '.mjs', ...args], { input, encoding: 'utf8', windowsHide: true });
    if (ok) assert.equal(r.status, 0, r.stderr);
    else assert.notEqual(r.status, 0);
  };
  const manifest = { id: 'study', name: '学习计数', version: '1.0.0', apiVersion: 2, description: '统计练习', author: '测试',
    runtime: 'runtime.js', pages: [{ id: 'home', title: '统计', placement: 'nav', entry: 'index.html' }],
    permissions: ['ui.toast'], purposes: { 'ui.toast': '提示成功' } };
  fs.writeFileSync(p('manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(p('runtime.js'), 'pluginRuntime.start(() => true);');
  fs.writeFileSync(p('index.html'), '<p>统计</p>');
  fs.writeFileSync(p('README.md'), '离线示例');
  run('pack-plugin', [source, output, 'example']);
  const other = path.join(dir, 'second');
  run('pack-plugin', [source, other, 'example']);
  const zip = path.join(output, 'study-1.0.0.zip');
  assert.ok(fs.readFileSync(zip).equals(fs.readFileSync(path.join(other, 'study-1.0.0.zip'))));
  const item = path.join(output, 'study-1.0.0.json');
  run('check-submission', [item]);
  fs.appendFileSync(zip, 'x');
  run('check-submission', [item], undefined, false);
  const key = purpose => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return { input: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      keys: [{ keyId: purpose, purpose, publicKey, from:'2020-01-01', until:'2100-01-01' }] };
  };
  const official = key('package');
  delete manifest.pages[0].entry;
  manifest.id = 'celebration';
  fs.writeFileSync(p('manifest.json'), JSON.stringify(manifest));
  run('pack-plugin', [source, output, 'official', 'package'], official.input);
  const release = JSON.parse(fs.readFileSync(path.join(output,'celebration-1.0.0.json')));
  assert.equal(verifyPackageIdentity(release, official.keys), 'first-party');
  assert.throws(() => verifyPackageIdentity({ ...release, name:'已更改' }, official.keys));
  for (const purpose of ['index','blocked']) {
    const pair = key(purpose);
    const payload = path.join(dir, purpose + '-payload.json');
    const target = path.join(dir, purpose + '.json');
    fs.writeFileSync(payload, JSON.stringify({ sequence: 1, ...(purpose === 'blocked' ? { blocked: [] } : { plugins: [JSON.parse(fs.readFileSync(item))] }) }));
    run('sign-store', [purpose, purpose, payload, target], pair.input);
    const verify = purpose === 'blocked' ? verifyBlocks : verifyIndex;
    assert.equal(verify(JSON.parse(fs.readFileSync(target)), pair.keys).sequence, 1);
  }
});
