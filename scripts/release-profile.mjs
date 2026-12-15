import { createPublicKey } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { validId } from '../core/contract.js';
import { sha256, verifyBlocks, verifyIndex } from '../core/plugin-trust.js';
import { unpack } from '../core/plugin-store.js';

const purposes = ['index', 'blocked', 'package'];
export function validateProfile(input) {
  const url = new URL(input.indexUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search ||
    !url.pathname.endsWith('/index.json') || !Array.isArray(input.keys)) throw new Error('发布源必须是无凭据的 HTTPS 索引地址');
  const ids = new Set();
  const fingerprints = new Set();
  const keys = input.keys.map(row => {
    const { keyId, purpose, from, until, publicKey, revoked = false } = row;
    if (!validId(keyId) || !purposes.includes(purpose) || ids.has(keyId) || typeof revoked !== 'boolean' ||
      !(Date.parse(from) < Date.parse(until))) throw new Error('公钥用途、标识或有效期错误');
    if (typeof publicKey !== 'string' || !/^-----BEGIN PUBLIC KEY-----[a-zA-Z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/.test(publicKey)) {
      throw new Error('发行配置只能包含 SPKI 公钥');
    }
    const key = createPublicKey(publicKey);
    const fingerprint = sha256(key.export({ type: 'spki', format: 'der' }));
    if (key.asymmetricKeyType !== 'ed25519' || fingerprints.has(fingerprint)) throw new Error('每项用途需要独立的 Ed25519 公钥');
    fingerprints.add(fingerprint);
    ids.add(keyId);
    return { keyId, purpose, from, until, revoked, publicKey: key.export({ type: 'spki', format: 'pem' }) };
  });
  for (const purpose of purposes) {
    if (!keys.some(k => k.purpose === purpose && !k.revoked && Date.parse(k.from) <= Date.now() && Date.now() < Date.parse(k.until))) {
      throw new Error('缺少有效公钥 ' + purpose);
    }
  }
  return { indexUrl: url.href, keys };
}

export function readProfile(file) {
  return validateProfile(JSON.parse(readFileSync(file, 'utf8')));
}

export function keyObjects(profile) {
  return profile.keys.map(k => ({ ...k, publicKey: createPublicKey(k.publicKey) }));
}

export function validateChannel(profile, directory) {
  const keys = keyObjects(profile);
  function bytes(name, max) {
    const file = path.join(directory, name);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > max) throw new Error('发布文件无效或过大 ' + name);
    return readFileSync(file);
  }
  function envelope(name) {
    const item = JSON.parse(bytes(name, 512 * 1024));
    const age = Date.now() - Date.parse(item.generatedAt);
    if (age < -300000 || age > 7 * 86400000) throw new Error('发布清单时间异常 ' + name);
    return item;
  }
  const index = verifyIndex(envelope('index.json'), keys);
  const blocks = verifyBlocks(envelope('blocked.json'), keys);
  for (const item of index.plugins) {
    if (item.package !== 'packages/' + item.id + '-' + item.version + '.zip' ||
      !lstatSync(path.join(directory, 'packages')).isDirectory()) throw new Error('发布包路径无效');
    if (blocks.blocked.some(row => row.id === item.id && (!row.sha256 || row.sha256 === item.sha256))) {
      throw new Error('索引仍列出已封禁版本 ' + item.id);
    }
    const archive = bytes(item.package, 25 * 1024 * 1024);
    if (sha256(archive) !== item.sha256) throw new Error('发布包摘要不一致 ' + item.id);
    const tree = unpack(archive);
    const files = [...tree.keys()].sort().map(name => [name, sha256(tree.get(name))]);
    if (sha256(JSON.stringify(files)) !== item.treeHash) throw new Error('文件树摘要不一致 ' + item.id);
    const manifest = JSON.parse(tree.get('manifest.json'));
    if (manifest.apiVersion !== 2 || ['id','name','version'].some(k => manifest[k] !== item[k]) ||
        !tree.has(manifest.runtime) || (item.publisherId !== 'official' && !manifest.pages.every(page => tree.has(page.entry)))) {
      throw new Error('清单与发布包不匹配 ' + item.id);
    }
  }
  return { index: index.sequence, blocked: blocks.sequence, packages: index.plugins.length };
}
