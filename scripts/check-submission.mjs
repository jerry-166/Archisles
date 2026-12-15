import { readFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { unpack, verifyInstalled } from '../core/plugin-store.js';
import { sha256, verifyPackageIdentity, verifyIndex } from '../core/plugin-trust.js';
import { readCommunityBundle } from '../core/community-resources.js';

import { readProfile, keyObjects } from './release-profile.mjs';

const [entryPath, priorPath, publicProfile] = process.argv.slice(2);
if (!entryPath) throw new Error('需要提交条目 JSON 路径');
const item = JSON.parse(await readFile(entryPath, 'utf8'));
if (verifyPackageIdentity(item) !== 'community' || item.id === 'focus-counter' || /官方|内置/.test(item.name)) throw new Error('只能提交独立社区插件');
if (priorPath) {
  const previous = verifyIndex(JSON.parse(await readFile(priorPath, 'utf8')), publicProfile ? keyObjects(readProfile(publicProfile)) : undefined).plugins.find(p => p.id === item.id);
  if (previous && (previous.publisherId !== item.publisherId || (previous.version === item.version && previous.sha256 !== item.sha256))) {
    throw new Error('ID 已被占用或重写了已发布版本');
  }
}
const directory = path.dirname(entryPath);
const file = item.id + '-' + item.version + '.zip';
if (path.basename(entryPath) !== item.id + '-' + item.version + '.json' || item.package !== 'packages/' + file) throw new Error('插件包位置和条目不一致');
const archive = await readFile(path.join(directory, file));
if (archive.length > 25 * 1024 * 1024 || sha256(archive) !== item.sha256) throw new Error('插件包大小或摘要异常');
const tmp = await mkdtemp(path.join(os.tmpdir(), 'plugin-ci-'));
try {
  const tree = unpack(archive);
  for (const [key, body] of tree) {
    const target = path.join(tmp, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body, { flag: 'wx' });
  }
  const manifest = await verifyInstalled(tmp, item);
  readCommunityBundle(tmp, item.publisherId, item.treeHash);
  if (!tree.get('README.md')?.toString('utf8').trim() || !manifest.author?.trim() || !manifest.description?.trim()) throw new Error('缺少 README、作者或摘要');
  for (const key of ['permissions', 'grants']) {
    if (JSON.stringify(manifest[key]) !== JSON.stringify(item[key])) throw new Error('索引权限和包内声明不一致');
    for (const name of manifest[key]) {
      if (!manifest.purposes?.[name]?.trim()) throw new Error('缺少用途 ' + name);
    }
  }
  console.log('提交校验通过', item.id, item.version, item.sha256);
} finally { await rm(tmp, { recursive: true, force: true }); }
