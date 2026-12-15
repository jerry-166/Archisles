import profile from './release-profile.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Unzip, UnzipInflate } from 'fflate';
import { releaseKeys, sha256, signingBytes, treeHash, verifyIndex, verifyPackageIdentity } from './plugin-trust.js';
import { checkPath, parseGrant, validateManifest } from './contract.js';

export const DEFAULT_INDEX_URL = profile.indexUrl;
const MAX_INDEX_BYTES = 512 * 1024;
const MAX_PACKAGE_BYTES = 25 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 60 * 1024 * 1024;
const MAX_FILES = 300;

function fail(message) { throw new Error(message); }

export function safeUrl(value, base) {
  let url;
  try { url = new URL(value, base); } catch { fail('插件包地址无效'); }
  if (!['https:', 'http:'].includes(url.protocol)) fail('插件包只允许 http/https 地址');
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) fail('插件包必须使用 https');
  return url;
}

export async function readLimited(response, limit) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > limit) fail('插件包超过大小限制');
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      fail('插件包超过大小限制');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function fetchPluginIndex(indexUrl = DEFAULT_INDEX_URL, { fetchImpl = globalThis.fetch, ledger, keys = releaseKeys } = {}) {
  const url = safeUrl(indexUrl);
  let response;
  try {
    response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { accept: 'application/json' } });
  } catch (error) {
    fail(`插件索引连接失败：${error?.cause?.code || error?.message || '网络不可达'}。客户端会跟随系统代理，请确认代理能打开 GitHub。`);
  }
  if (!response.ok) fail(`插件索引读取失败（HTTP ${response.status}）`);
  const bytes = await readLimited(response, MAX_INDEX_BYTES);
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { fail('插件索引不是有效 JSON'); }
  const { sequence, plugins } = verifyIndex(data, keys);
  for (const item of plugins) safeUrl(item.package, url);
  ledger?.acceptIndex('store', sequence, sha256(signingBytes('index', data)));
  return { source: url.href, updatedAt: data.generatedAt, plugins, envelope: data };
}

export function unpack(bytes) {
  const files = new Map();
  const names = new Set();
  let size = 0;
  let pending = 0;
  const unzip = new Unzip((file) => {
    const directory = file.name.endsWith('/');
    const name = checkPath(directory ? file.name.slice(0, -1) : file.name);
    const key = name.normalize('NFC').toLowerCase();
    if (names.has(key)) fail('压缩包有重复路径');
    names.add(key);
    if (directory) return;
    if (files.size + pending >= MAX_FILES) fail('插件包文件数量过多');
    if (file.originalSize > MAX_UNPACKED_BYTES - size) fail('插件包解压后超过大小限制');
    pending++;
    const chunks = [];
    file.ondata = (error, chunk, final) => {
      if (error) throw error;
      size += chunk.length;
      if (size > MAX_UNPACKED_BYTES) fail('插件包解压后超过大小限制');
      chunks.push(chunk);
      if (final) {
        pending--;
        files.set(name, Buffer.concat(chunks));
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    unzip.push(bytes.subarray(offset, offset + 16384), offset + 16384 >= bytes.length);
  }
  if (pending || !files.size) fail('插件包不完整');
  const prefixes = new Set([...files.keys()].map((name) => name.split('/')[0]));
  const strip = !files.has('manifest.json') && prefixes.size === 1 ? [...prefixes][0].length + 1 : 0;
  const tree = new Map([...files].map(([name, data]) => [name.slice(strip), data]));
  if (!tree.has('manifest.json')) fail('插件包缺少 manifest.json');
  return tree;
}

function grantDetails(manifest, providers) {
  return [
    ...manifest.permissions.filter((p) => p !== 'storage.self').map((request) => ({ request })),
    ...manifest.grants.map((request) => {
      const { providerId, exportName } = parseGrant(request);
      const provider = providers.find((p) => p.id === providerId && p.enabled);
      const target = provider?.manifest?.exports?.[exportName];
      if (target?.kind !== 'query' || !provider.publisherId || !provider.sha256) fail('未找到可用的只读导出：' + request);
      return { request, providerId, exportName, providerPublisher: provider.publisherId,
        providerVersion: provider.version, providerSha256: provider.sha256,
        fields: [...target.fields], command: target.command, description: target.description };
    }),
  ];
}

export async function verifyInstalled(directory, item, keys = releaseKeys) {
  const tier = verifyPackageIdentity(item, keys);
  if (await treeHash(directory) !== item.treeHash) fail('插件文件树校验失败');
  const manifest = validateManifest(JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')), directory, { official: tier === 'first-party' });
  if (manifest.apiVersion !== 2 || manifest.id !== item.id || manifest.version !== item.version || manifest.name !== item.name) fail('插件契约与索引不一致');
  for (const key of ['permissions','grants']) {
    if (item[key] !== undefined && JSON.stringify(item[key]) !== JSON.stringify(manifest[key])) fail('索引权限与插件实际申请不一致');
  }
  return manifest;
}

// 下载、身份和批准均由主进程控制。
export async function installPluginFromIndex({ envelope, pluginId, indexUrl = DEFAULT_INDEX_URL, pluginsDir,
  ledger, keys = releaseKeys, providers = [], confirm, checkCandidate, beforeCommit, fetchImpl = globalThis.fetch }) {
  const catalog = structuredClone(envelope);
  const { sequence, plugins } = verifyIndex(catalog, keys);
  const plugin = plugins.find((p) => p.id === pluginId);
  if (!plugin) fail('没有此插件');
  const digest = sha256(signingBytes('index', catalog));
  ledger.acceptIndex('store', sequence, digest);
  const before = ledger.current(pluginId);
  if (before && before.publisherId !== plugin.publisherId) fail('插件发布者已变更');
  if (before?.version === plugin.version && before.sha256 !== plugin.sha256) fail('同一版本内容不一致');
  const publisher = ledger.publisher(pluginId);
  if (publisher && publisher !== plugin.publisherId && plugin.transferredFrom !== publisher) fail('缺少原发布者转让标记');
  const response = await fetchImpl(safeUrl(plugin.package, indexUrl), { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) fail('插件下载失败');
  const bytes = await readLimited(response, MAX_PACKAGE_BYTES);
  if (sha256(bytes) !== plugin.sha256) fail('插件包校验失败，文件可能不完整');
  const tree = unpack(bytes);
  const staging = path.join(pluginsDir, '.staging-' + randomUUID());
  const target = path.join(pluginsDir, '.versions', pluginId, plugin.treeHash);
  await mkdir(pluginsDir, { recursive: true });
  for (const dir of [pluginsDir, path.join(pluginsDir, '.versions'), path.dirname(target)]) {
    const info = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info && (!info.isDirectory() || info.isSymbolicLink())) fail('插件版本目录异常');
  }
  await mkdir(staging);
  try {
    for (const [name, data] of tree) {
      const file = path.join(staging, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data, { flag: 'wx' });
    }
    const manifest = await verifyInstalled(staging, plugin, keys);
    const approvals = grantDetails(manifest, providers);
    const prior = ledger.list(pluginId);
    const downgrade = !!before && plugin.version.localeCompare(before.version, 'en', { numeric: true }) < 0;
    if (!confirm || await confirm(structuredClone({ plugin, manifest, before, downgrade, approvals, prior })) !== true) fail('未批准安装');
    if (before?.sha256 === plugin.sha256) {
      await verifyInstalled(target, plugin, keys);
      return { ...plugin, dir: target };
    }
    await mkdir(path.dirname(target), { recursive: true });
    try { await rename(staging, target); }
    catch (error) {
      // 重试中断的安装时只复用内容完全一致的不可变目录。
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
    }
    await verifyInstalled(target, plugin, keys);
    if (checkCandidate) await checkCandidate(structuredClone(manifest), target);
    await verifyInstalled(target, plugin, keys);
    ledger.acceptIndex('store', sequence, digest);
    beforeCommit?.(plugin);
    ledger.commit(plugin, before?.sha256 ?? null, approvals, catalog);
    return { ...plugin, dir: target };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
