import profile from './release-profile.json' with { type: 'json' };
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { checkPath, officialIds, validId, validVersion } from './contract.js';

// 正式发布前由发行方离线配置公钥。环境变量、索引和用户目录都不能提供信任根。
export const releaseKeys = Object.freeze(profile.keys.map(key => Object.freeze({
  ...key, publicKey: createPublicKey(key.publicKey),
})));
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hash = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function signingBytes(purpose, object) {
  const { signature, ...unsigned } = object;
  return Buffer.from('workbench/v2/' + purpose + '\n' + canonical(unsigned), 'utf8');
}

function checkSignature(purpose, item, keys) {
  const now = Date.now();
  const key = keys.find((k) => k.purpose === purpose && k.keyId === item.keyId && !k.revoked
    && Date.parse(k.from) <= now && now < Date.parse(k.until));
  if (key?.publicKey?.asymmetricKeyType !== 'ed25519' || typeof item.signature !== 'string'
    || !verify(null, signingBytes(purpose, item), key.publicKey, Buffer.from(item.signature, 'base64'))) {
    throw new Error('签名校验失败或签发密钥不受信任');
  }
}

export function verifyPackageIdentity(item, keys = releaseKeys) {
  if (!validId(item?.id) || !validId(item.publisherId) || !validVersion(item.version)
    || !hash(item.sha256) || !hash(item.treeHash)) throw new Error('插件身份、版本或摘要无效');
  if (officialIds.includes(item.id)) {
    if (item.publisherId !== 'official') throw new Error('官方 ID 已保留');
    checkSignature('package', item, keys);
    return 'first-party';
  }
  if ('signature' in item || 'keyId' in item || item.publisherId === 'official') throw new Error('未登记的官方插件或无效签名');
  return 'community';
}

export function verifyBlocks(envelope, keys = releaseKeys) {
  if (envelope?.version !== 2 || !Number.isFinite(Date.parse(envelope.generatedAt))) throw new Error('封禁清单版本无效');
  checkSignature('blocked', envelope, keys);
  const { sequence, blocked } = envelope.payload || {};
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !Array.isArray(blocked) || blocked.length > 1000 ||
      blocked.some(row => !validId(row?.id) || typeof row.reason !== 'string' || !row.reason.trim() ||
        (row.sha256 !== undefined && !hash(row.sha256)))) throw new Error('封禁条目无效');
  return envelope.payload;
}

export function verifyIndex(envelope, keys = releaseKeys) {
  if (envelope?.version !== 2 || !Number.isFinite(Date.parse(envelope.generatedAt))) throw new Error('仅支持 v2 签名索引');
  checkSignature('index', envelope, keys);
  const { sequence, plugins } = envelope.payload || {};
  if (!Number.isSafeInteger(sequence) || sequence < 1 || !Array.isArray(plugins) || plugins.length > 200) throw new Error('索引内容无效');
  const ids = new Set();
  for (const item of plugins) {
    verifyPackageIdentity(item, keys);
    if ((item.transferredFrom !== undefined && !validId(item.transferredFrom)) ||
        [item.permissions, item.grants].some(list => list !== undefined &&
          (!Array.isArray(list) || list.some(value => typeof value !== 'string')))) throw new Error('发布者或权限摘要无效');
    if (item.id === 'focus-counter') throw new Error('本地示例 ID 已保留');
    if (ids.has(item.id) || typeof item.name !== 'string' || !item.name.trim() || !item.package || typeof item.package !== 'string'
      || (item.tags !== undefined && (!Array.isArray(item.tags) || item.tags.some((tag) => typeof tag !== 'string')))) throw new Error('索引条目无效或重复');
    ids.add(item.id);
  }
  return envelope.payload;
}

// 按相对路径排序，对 [路径, 文件摘要] 数组进行 UTF-8 编码，避免拼接歧义。
export async function treeHash(root) {
  const entries = [];
  const seen = new Set();
  let total = 0;
  async function walk(relative) {
    const target = path.join(root, relative);
    const info = await lstat(target);
    if (info.isSymbolicLink()) throw new Error('插件目录不允许链接');
    if (info.isDirectory()) {
      for (const child of await readdir(target)) {
        const file = checkPath(relative ? relative + '/' + child : child);
        const key = file.normalize('NFC').toLowerCase();
        if (seen.has(key)) throw new Error('插件目录存在同名文件');
        seen.add(key);
        await walk(file);
      }
    } else {
      total += info.size;
      if (!info.isFile() || info.nlink !== 1 || total > 60 * 1024 * 1024 || entries.length >= 300) throw new Error('插件文件类型或大小无效');
      entries.push([relative, sha256(await readFile(target))]);
    }
  }
  await walk('');
  return sha256(JSON.stringify(entries.sort(([a], [b]) => compare(a, b))));
}
