import { readProfile } from './release-profile.mjs';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractFile, listPackage } from '@electron/asar';
import assert from 'node:assert/strict';

const { private: internal, scripts, devDependencies, ...metadata } = JSON.parse(fs.readFileSync('package.json'));
const v = metadata.version;
const profile = process.argv[2] ? readProfile(process.argv[2]) : null;
const dir = process.env.PACKAGE_OUT || path.join('dist', v + (profile ? '-store' : ''));
const zip = path.join(dir, 'ActionWorkbench-windows-x64-' + v + '.zip');
const hash = createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
assert.equal(hash, fs.readFileSync(zip + '.sha256', 'utf8').split(' ')[0]);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-verify-'));
try {
  const resource = 'ActionWorkbench-win32-x64/resources/app.asar';
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', temp, resource], { windowsHide: true });
  const archive = path.join(temp, resource);
  // 打包器会移除 private、开发脚本和开发依赖，余下元数据必须一致。
  assert.deepEqual(JSON.parse(extractFile(archive, 'package.json')), metadata);
  const names = listPackage(archive).map(n => n.replaceAll('\\', '/'));
  const manifest = JSON.parse(fs.readFileSync('scripts/runtime-files.json', 'utf8'));
  const allowed = new Set(['/package.json', '/node_modules']);
  for (const file of manifest) {
    let prefix = '';
    for (const part of file.split('/')) allowed.add(prefix += '/' + part);
  }
  assert.deepEqual(names.filter(n => !allowed.has(n) && !n.startsWith('/node_modules/')), [],
    '存在未列入发行清单的应用文件');
  const files = manifest.map(file => path.normalize(file));
  const configuration = path.normalize('core/release-profile.json');
  for (const file of files) {
    if (file !== configuration) assert.ok(extractFile(archive, path.normalize(file)).equals(fs.readFileSync(file)), file);
  }
  assert.deepEqual(JSON.parse(extractFile(archive, configuration)), profile || { indexUrl: null, keys: [] });
  assert.deepEqual(names.filter(n => /^\/(data|tests|artifacts|scripts|docs|操作手册及脚本|examples)\//.test(n) || /\.(db|pfx|key|sqlite)$/.test(n)), []);
  console.log(hash, files.length - 1, '份运行文件逐字节一致，配置核验通过，发行公钥数量', profile?.keys.length ?? 0);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
