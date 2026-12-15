import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import { validateManifest, validId, officialIds, checkPath } from '../core/contract.js';
import { signingBytes, sha256, treeHash, verifyPackageIdentity } from '../core/plugin-trust.js';
import { unpack } from '../core/plugin-store.js';

import { keyObjects, readProfile } from './release-profile.mjs';

const [source, output, publisherId, keyId, publicProfile] = process.argv.slice(2);
if (!source || !validId(publisherId)) throw new Error('用法：npm run pack:plugin -- <目录> <输出目录> <发布者ID> [官方签名密钥ID]');
const root = path.resolve(source);
const official = publisherId === 'official';
const digest = await treeHash(root);
const manifest = validateManifest(JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')), root, { official });
if (manifest.apiVersion !== 2 || manifest.id === 'focus-counter' || official !== officialIds.includes(manifest.id)) throw new Error('仅接受已登记身份的 v2 包');
if (!official && /官方|内置/.test(manifest.name)) throw new Error('社区插件不得冒充官方名称');
for (const field of ['author','description']) {
  if (typeof manifest[field] !== 'string' || !manifest[field].trim()) throw new Error('缺少作者或摘要');
}
for (const p of [...manifest.permissions, ...manifest.grants]) {
  if (typeof manifest.purposes?.[p] !== 'string' || !manifest.purposes[p].trim()) throw new Error('缺少权限用途 ' + p);
}
const files = Object.create(null);
async function walk(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = checkPath(prefix + entry.name);
    if (/^\.|\.(?:pem|key|pfx|p12|db|sqlite|zip)$/i.test(entry.name) || name === 'runtime.html') throw new Error('包内禁止包含 ' + name);
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(absolute, name + '/');
    else if (entry.isFile()) {
      const bytes = await readFile(absolute);
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(bytes.toString('utf8'))) throw new Error('包内不可含私钥');
      files[name] = bytes;
    } else throw new Error('禁止链接或特殊文件');
  }
}
await walk(root);
const zip = Buffer.from(zipSync(files, { level: 9, mtime: new Date(2020, 0, 1) }));
if (zip.length > 25 * 1024 * 1024 || digest !== await treeHash(root)) throw new Error('压缩包过大或打包时文件发生变化');
const check = unpack(zip);
if ([...check].some(([key,value]) => !files[key]?.equals(value)) || check.size !== Object.keys(files).length) throw new Error('压缩内容校验失败');
const name = manifest.id + '-' + manifest.version;
const entry = { id: manifest.id, publisherId, name: manifest.name, version: manifest.version, summary: manifest.description,
  author: manifest.author, permissions: manifest.permissions, grants: manifest.grants, tags: manifest.tags || [],
  package: 'packages/' + name + '.zip', sha256: sha256(zip), treeHash: digest, size: zip.length };
if (official) {
  if (!validId(keyId)) throw new Error('缺少官方密钥 ID');
  entry.keyId = keyId;
  const { privateKey, record } = await keyFromInput(keyId, 'package');
  entry.signature = sign(null, signingBytes('package', entry), privateKey).toString('base64');
  verifyPackageIdentity(entry, publicProfile ? keyObjects(readProfile(publicProfile)) : [record]);
} else verifyPackageIdentity(entry, []);
const target = path.resolve(output);
if (target === root || target.startsWith(root + path.sep)) throw new Error('输出目录必须在源目录外');
await mkdir(target, { recursive: true });
await writeFile(path.join(target, name + '.zip'), zip, { flag: 'wx' });
await writeFile(path.join(target, name + '.json'), JSON.stringify(entry, null, 2), { flag: 'wx' });
console.log(name + ' · ' + entry.sha256);

async function keyFromInput(keyId, purpose) {
  if (process.stdin.isTTY) throw new Error('仅从标准输入管道读取签名材料');
  const chunks = [];
  for await (const bytes of process.stdin) chunks.push(bytes);
  const privateKey = createPrivateKey(Buffer.concat(chunks));
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('要求 Ed25519 密钥');
  return { privateKey, record: { keyId, purpose, publicKey: createPublicKey(privateKey), from: '2000-01-01', until: '2100-01-01' } };
}
console.log('索引条目：');
console.log(JSON.stringify(entry, null, 2));
