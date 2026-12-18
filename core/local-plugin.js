import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkPath, officialIds, validateManifest } from './contract.js';
import { readCommunityBundle } from './community-resources.js';
import { sha256, treeHash as hashDirectory } from './plugin-trust.js';
import { unpack } from './plugin-store.js';

export const LOCAL_PERMISSIONS = Object.freeze(['storage.self', 'ui.toast', 'ui.confirm', 'ui.setActions', 'ui.setBadge']);
export const PERMISSION_MEANINGS = Object.freeze({
  'storage.self': '在自己的插件空间保存数据（最多 5 MiB）',
  'ui.toast': '显示一条简短提示',
  'ui.confirm': '请求你确认一次操作',
  'ui.setActions': '在插件页顶部添加操作按钮（最多 3 个）',
  'ui.setBadge': '在左侧导航显示数字角标',
});
const LOCAL_PERMISSION_SET = new Set(LOCAL_PERMISSIONS);
const RESERVED_IDS = new Set(['focus-counter']);
const MAX_ARCHIVE = 25 * 1024 * 1024;
const MAX_UNPACKED = 60 * 1024 * 1024;
const MAX_FILES = 300;
const PENDING_MS = 10 * 60 * 1000;
const INSTANCE_PATTERN = /^local-[a-f0-9]{12}$/;
const forbiddenExtension = /\.(?:db|sqlite|sqlite3|db-wal|db-shm|pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const secretPattern = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

class ProblemError extends Error {
  constructor(pathName, reason) {
    super(reason);
    this.problem = { path: pathName, reason };
  }
}
const problem = (pathName, reason) => { throw new ProblemError(pathName, reason); };
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function treeDigest(files) {
  const entries = [...files].map(([name, body]) => [name, sha256(body)]).sort(([a], [b]) => compare(a, b));
  return sha256(JSON.stringify(entries));
}

function forbiddenReason(file) {
  const parts = file.split('/');
  if (parts.some((part) => part.startsWith('.') || part === '__MACOSX')) return '不允许打包隐藏文件、隐藏配置或系统附加目录';
  if (parts.includes('node_modules')) return '不需要也不允许打包 node_modules 依赖目录';
  const base = parts[parts.length - 1].toLowerCase();
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base) || forbiddenExtension.test(base)) return '不允许打包数据库或私钥文件';
  return '';
}
function checkName(name) {
  try { checkPath(name); } catch (error) { throw new ProblemError(name, error.message); }
  const reason = forbiddenReason(name);
  if (reason) throw new ProblemError(name, reason);
}
function checkSecret(name, body) {
  if (body.length > 4 * 1024 * 1024) return;
  if (secretPattern.test(body.subarray(0, 200000).toString('utf8'))) throw new ProblemError(name, '文件中包含私钥内容，已拒绝导入');
}
function normalizeRelative(file) {
  return file.normalize('NFC').toLowerCase();
}

async function scanDirectory(sourcePath) {
  const info = await lstat(sourcePath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) throw new ProblemError('(文件夹)', '请选择包含 manifest.json 的插件文件夹');
  const files = new Map();
  const seen = new Set();
  let total = 0;
  async function walk(relative) {
    const entries = await readdir(path.join(sourcePath, relative), { withFileTypes: true });
    for (const entry of entries) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      checkName(name);
      const key = normalizeRelative(name);
      if (seen.has(key)) throw new ProblemError(name, '存在仅大小写不同的重复路径');
      seen.add(key);
      const target = path.join(sourcePath, name);
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) throw new ProblemError(name, '不允许使用符号链接');
      if (stat.isDirectory()) { await walk(name); continue; }
      if (!stat.isFile()) throw new ProblemError(name, '只允许普通文件');
      if (files.size >= MAX_FILES) throw new ProblemError(name, `文件数量超过 ${MAX_FILES} 个上限`);
      if (stat.size > MAX_UNPACKED - total) throw new ProblemError(name, '插件展开后超过 60 MiB 上限');
      const body = await readFile(target);
      checkSecret(name, body);
      total += body.length;
      files.set(name, body);
    }
  }
  await walk('');
  if (!files.size) throw new ProblemError('manifest.json', '文件夹是空的');
  return { files, packageDigest: treeDigest(files), rawBytes: null };
}

async function scanArchive(sourcePath) {
  const info = await lstat(sourcePath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) throw new ProblemError('(压缩包)', '请选择 .zip 插件包');
  if (info.size > MAX_ARCHIVE) throw new ProblemError(path.basename(sourcePath), '压缩包超过 25 MiB 上限');
  const bytes = await readFile(sourcePath);
  if (bytes.length > MAX_ARCHIVE) throw new ProblemError(path.basename(sourcePath), '压缩包超过 25 MiB 上限');
  let files;
  try { files = unpack(bytes); }
  catch (error) { throw new ProblemError(path.basename(sourcePath), error.message || '压缩包无法读取'); }
  let total = 0;
  for (const [name, body] of files) {
    checkName(name);
    total += body.length;
    checkSecret(name, body);
  }
  if (total > MAX_UNPACKED) throw new ProblemError(path.basename(sourcePath), '插件展开后超过 60 MiB 上限');
  return { files, packageDigest: sha256(bytes), rawBytes: bytes };
}

function fixText(problems, submissionHint) {
  const lines = [
    'Archisles 本地插件检查未通过。',
    '插件契约：apiVersion 2；本地自用仅支持 permissions 中的 storage.self、ui.toast、ui.confirm、ui.setActions、ui.setBadge，不支持 grants 与 exports。',
    '请按以下位置和原因修改，并重新导出可直接导入的完整文件夹或 ZIP（不要只修改报错文件后删除其他运行文件）：',
    ...problems.map((item) => `- ${item.path}：${item.reason}`),
  ];
  if (submissionHint) lines.push('说明：如果该包满足商店投稿契约，可走投稿通道提交审核；当前本地导入仅用于本机自用。');
  return lines.join('\n');
}

function parseManifest(tree) {
  const body = tree.get('manifest.json');
  if (!body) problem('manifest.json', '缺少 manifest.json');
  let raw;
  try { raw = JSON.parse(body.toString('utf8')); }
  catch { problem('manifest.json', 'manifest.json 不是有效的 JSON'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) problem('manifest.json', 'manifest.json 必须是对象');
  if (raw.apiVersion !== 2) problem('manifest.json', '仅支持 apiVersion: 2 的插件');
  if ('signature' in raw || 'keyId' in raw || 'publisherId' in raw) problem('manifest.json', '禁止在插件中声明发布者身份或商店签名');
  if (typeof raw.id === 'string' && officialIds.includes(raw.id)) problem('manifest.json', '官方插件 ID 已保留，本地插件不能使用');
  if (typeof raw.id === 'string' && RESERVED_IDS.has(raw.id)) problem('manifest.json', '本地示例 ID 已保留，请换一个插件 ID');
  return raw;
}

function localCapabilityProblems(manifest) {
  const list = [];
  const unsupported = manifest.permissions.filter((name) => !LOCAL_PERMISSION_SET.has(name));
  if (unsupported.length) list.push({ path: 'manifest.json', reason: `本地插件不支持权限：${unsupported.join('、')}（仅允许 ${LOCAL_PERMISSIONS.join('、')}）` });
  if (manifest.grants.length) list.push({ path: 'manifest.json', reason: '本地插件不允许跨插件读取或调用（grants 必须为空）' });
  if (Object.keys(manifest.exports).length) list.push({ path: 'manifest.json', reason: '本地插件不允许导出数据（exports 必须为空）' });
  return list;
}

function manifestWarnings(manifest, tree) {
  const warnings = [];
  if (typeof manifest.author !== 'string' || !manifest.author.trim()) warnings.push({ path: 'manifest.json', reason: '缺少公开署名（author），可以本地使用，提交审核前需补齐' });
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) warnings.push({ path: 'manifest.json', reason: '缺少摘要（description），可以本地使用，提交审核前需补齐' });
  const readme = tree.get('README.md');
  if (!readme || !readme.toString('utf8').trim()) warnings.push({ path: 'README.md', reason: '缺少使用说明 README.md，可以本地使用，提交审核前需补齐' });
  for (const name of manifest.permissions) {
    if (typeof manifest.purposes?.[name] !== 'string' || !manifest.purposes[name].trim()) warnings.push({ path: 'manifest.json', reason: `权限 ${name} 缺少用途说明（purposes），提交审核前需补齐` });
  }
  return warnings;
}

function permissionRows(manifest) {
  return manifest.permissions.map((name) => {
    const declared = typeof manifest.purposes?.[name] === 'string' ? manifest.purposes[name].trim() : '';
    return { name, meaning: PERMISSION_MEANINGS[name] || name, declared };
  });
}

async function pathIsSafe(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink()) return false;
  }
  return true;
}

export function createLocalLibrary({ directory, isBlocked = () => '', lookupStore = () => null, now = () => Date.now() }) {
  const root = path.resolve(directory);
  const stagingRoot = path.join(root, 'staging');
  const snapshotsRoot = path.join(root, 'snapshots');
  const registryFile = path.join(root, 'registry.json');
  const pending = new Map();
  let registry = null;

  async function ensureDirectories() {
    await mkdir(root, { recursive: true });
    for (const target of [stagingRoot, snapshotsRoot]) {
      const info = await lstat(target).catch(() => null);
      if (info?.isSymbolicLink()) throw new Error('本地插件目录异常');
      if (!info) await mkdir(target);
      else if (!info.isDirectory()) throw new Error('本地插件目录异常');
    }
  }
  async function load() {
    if (registry) return registry;
    await ensureDirectories();
    try {
      const parsed = JSON.parse(await readFile(registryFile, 'utf8'));
      registry = parsed?.version === 1 && parsed.instances && typeof parsed.instances === 'object' && !Array.isArray(parsed.instances)
        ? parsed : { version: 1, instances: {} };
    } catch (error) {
      if (error.code !== 'ENOENT') registry = { version: 1, instances: {} };
      else registry = { version: 1, instances: {} };
    }
    for (const [key, entry] of Object.entries(registry.instances)) {
      if (!INSTANCE_PATTERN.test(key) || entry?.instance !== key || typeof entry.pluginId !== 'string' || !entry.pluginId) delete registry.instances[key];
    }
    return registry;
  }
  async function save() {
    const target = registryFile + '.' + randomUUID() + '.tmp';
    await writeFile(target, JSON.stringify(registry, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', flush: true });
    try { await rename(target, registryFile); }
    catch (error) { await rm(target, { force: true }).catch(() => {}); throw error; }
  }
  async function sweep(extra = 0) {
    const cutoff = now() - PENDING_MS - extra;
    for (const [token, item] of pending) {
      if (item.at < cutoff) {
        pending.delete(token);
        await rm(item.stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  function snapshotDir(instanceKey, treeHash) {
    if (!INSTANCE_PATTERN.test(instanceKey) || !/^[a-f0-9]{64}$/.test(treeHash)) throw new Error('本地插件快照标识无效');
    return path.join(snapshotsRoot, instanceKey, treeHash);
  }
  function newInstance() {
    for (;;) {
      const key = 'local-' + randomBytes(6).toString('hex');
      if (!registry.instances[key]) return key;
    }
  }
  function directoryFor(instanceKey) {
    const entry = registry?.instances?.[instanceKey];
    if (!entry) return null;
    return snapshotDir(instanceKey, entry.treeHash);
  }

  async function inspect(sourcePath, { kind = 'folder', reimportOf = null } = {}) {
    await load();
    await sweep();
    const label = path.basename(String(sourcePath || '')) || (kind === 'zip' ? '插件包.zip' : '插件文件夹');
    const token = randomUUID();
    let stagingDir = null;
    try {
      const scanned = kind === 'zip' ? await scanArchive(sourcePath) : await scanDirectory(sourcePath);
      const tree = scanned.files;
      const rawManifest = parseManifest(tree);
      const treeHash = treeDigest(tree);
      const manifestForFiles = rawManifest;
      const entryChecks = [];
      if (typeof manifestForFiles.runtime === 'string' && !tree.has(manifestForFiles.runtime)) entryChecks.push({ path: manifestForFiles.runtime || 'runtime.js', reason: '运行入口文件不存在' });
      if (Array.isArray(manifestForFiles.pages)) {
        for (const page of manifestForFiles.pages) {
          if (page && typeof page.entry === 'string' && !tree.has(page.entry)) entryChecks.push({ path: page.entry, reason: '页面入口文件不存在' });
        }
      }
      if (entryChecks.length) throw new ProblemError(entryChecks[0].path, entryChecks[0].reason);

      await ensureDirectories();
      stagingDir = path.join(stagingRoot, token);
      await mkdir(stagingDir);
      for (const [name, body] of tree) {
        const target = path.join(stagingDir, name);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, body, { flag: 'wx' });
      }
      let manifest;
      try { manifest = validateManifest(rawManifest, stagingDir, { official: false }); }
      catch (error) { throw new ProblemError('manifest.json', error.message); }
      const capability = localCapabilityProblems(manifest);
      if (capability.length) {
        const error = new ProblemError(capability[0].path, capability[0].reason);
        error.submissionHint = true;
        error.extraProblems = capability.slice(1);
        throw error;
      }
      try { readCommunityBundle(stagingDir, 'local-check', treeHash); }
      catch (error) { throw new ProblemError('manifest.json', error.message); }

      const existing = reimportOf ? registry.instances[reimportOf] : null;
      if (reimportOf && !existing) problem('manifest.json', '原本地插件不存在，请重新导入');
      if (existing && existing.pluginId !== manifest.id) {
        problem('manifest.json', `新包的插件 ID（${manifest.id}）与原实例（${existing.pluginId}）不一致，不能作为重新导入`);
      }
      if (!existing) {
        const sibling = Object.values(registry.instances).find((item) => item.pluginId === manifest.id);
        if (sibling) {
          const state = sibling.installed === false ? '已卸载但保留数据的本地插件' : '本地插件';
          problem('manifest.json', `本机已有 ID 为 ${manifest.id} 的${state}（v${sibling.version}），请在该插件记录选择「重新导入」，或先清除数据`);
        }
      }
      const storeConflict = existing ? null : lookupStore(manifest.id);
      const warnings = manifestWarnings(manifest, tree);
      const files = [...tree].map(([file, body]) => ({ path: file, size: body.length })).sort((a, b) => compare(a.path, b.path));
      const dataVersion = manifest.dataVersion ?? 1;
      const candidate = {
        token, kind, sourceLabel: label,
        pluginId: manifest.id, name: manifest.name, version: manifest.version,
        author: typeof manifest.author === 'string' ? manifest.author.trim() : '',
        description: typeof manifest.description === 'string' ? manifest.description.trim() : '',
        dataVersion, manifest: structuredClone(manifest),
        permissions: permissionRows(manifest), rawPermissions: [...manifest.permissions],
        files, fileCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0),
        sha256: scanned.packageDigest, treeHash,
        warnings, publishable: warnings.length === 0,
        reimportOf: existing ? existing.instance : null,
        existing: existing ? {
          instance: existing.instance, name: existing.name, version: existing.version,
          dataVersion: existing.dataVersion ?? 1, treeHash: existing.treeHash,
          installed: existing.installed !== false,
          permissions: [...existing.permissions], sourceLabel: existing.source?.label || '',
        } : null,
        contentChanged: existing ? existing.treeHash !== treeHash : false,
        versionChanged: existing ? existing.version !== manifest.version : false,
        permissionsAdded: existing ? manifest.permissions.filter((name) => !existing.permissions.includes(name)) : [],
        permissionsRemoved: existing ? existing.permissions.filter((name) => !manifest.permissions.includes(name)) : [],
        dataVersionCompatible: existing ? (existing.dataVersion ?? 1) === dataVersion : true,
        storeConflict: storeConflict ? { id: storeConflict.id || manifest.id, name: storeConflict.name || manifest.id,
          version: storeConflict.version || '', enabled: !!storeConflict.enabled } : null,
      };
      pending.set(token, { token, candidate, stagingDir, at: now() });
      return { status: 'ready', candidate };
    } catch (error) {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (error instanceof ProblemError) {
        const problems = [error.problem, ...(error.extraProblems || [])];
        return { status: 'problems', problems, fixText: fixText(problems, !!error.submissionHint), submissionHint: !!error.submissionHint };
      }
      return { status: 'problems', problems: [{ path: label, reason: '读取失败，请检查文件是否完整' }], fixText: fixText([{ path: label, reason: '读取失败，请检查文件是否完整' }], false), submissionHint: false };
    }
  }

  async function confirm(token, { keepOldData = false, beforeCommit = null } = {}) {
    await load();
    const item = pending.get(token);
    if (!item) throw new Error('检查结果已过期，请重新选择文件');
    const { candidate, stagingDir } = item;
    const existing = candidate.reimportOf ? registry.instances[candidate.reimportOf] : null;
    if (candidate.reimportOf && !existing) throw new Error('原本地插件不存在，请重新导入');
    if (existing && keepOldData && (existing.dataVersion ?? 1) !== candidate.dataVersion) {
      throw new Error(`新版本数据版本（${candidate.dataVersion}）与当前数据（${existing.dataVersion ?? 1}）不兼容，只能使用空数据试启动`);
    }
    if (existing && existing.treeHash === candidate.treeHash && existing.installed !== false) {
      existing.authorized = true;
      existing.installed = true;
      existing.confirmedAt = now();
      await save();
      pending.delete(token);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return { entry: structuredClone(existing), directory: directoryFor(existing.instance), unchanged: true };
    }
    const blocked = isBlocked({ id: candidate.pluginId, sha256: candidate.sha256 });
    if (blocked) throw new Error('已封禁，' + blocked);
    const instanceKey = existing ? existing.instance : newInstance();
    const target = snapshotDir(instanceKey, candidate.treeHash);
    const previousEntry = existing ? structuredClone(existing) : null;
    let moved = false;
    try {
      if (beforeCommit) await beforeCommit({ candidate, existing, stagingDir });
      const parent = path.dirname(target);
      await mkdir(parent, { recursive: true });
      if (!await pathIsSafe(snapshotsRoot, parent)) throw new Error('本地插件快照目录异常');
      const existingTarget = await lstat(target).catch(() => null);
      if (existingTarget) {
        if (!existingTarget.isDirectory() || existingTarget.isSymbolicLink()) throw new Error('本地插件快照目录异常');
        if (await hashDirectory(target).catch(() => '') !== candidate.treeHash) throw new Error('已有快照校验失败');
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await rename(stagingDir, target);
        moved = true;
      }
      const entry = {
        instance: instanceKey,
        pluginId: candidate.pluginId,
        publisherId: instanceKey,
        manifest: candidate.manifest,
        name: candidate.name,
        version: candidate.version,
        author: candidate.author,
        description: candidate.description,
        source: { kind: candidate.kind, label: candidate.sourceLabel },
        sha256: candidate.sha256,
        treeHash: candidate.treeHash,
        dataVersion: candidate.dataVersion,
        permissions: [...candidate.rawPermissions],
        authorized: true,
        installed: true,
        createdAt: existing?.createdAt || now(),
        updatedAt: now(),
        confirmedAt: now(),
      };
      const previousHash = existing?.treeHash || null;
      registry.instances[instanceKey] = entry;
      try { await save(); }
      catch (error) {
        if (existing) registry.instances[instanceKey] = previousEntry;
        else delete registry.instances[instanceKey];
        throw error;
      }
      pending.delete(token);
      if (existing && previousHash && previousHash !== candidate.treeHash) {
        const oldDir = snapshotDir(instanceKey, previousHash);
        await rm(oldDir, { recursive: true, force: true }).catch(() => {});
      }
      return { entry: structuredClone(entry), directory: target, unchanged: !!existing && existing.treeHash === candidate.treeHash };
    } catch (error) {
      if (moved) await rm(target, { recursive: true, force: true }).catch(() => {});
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      pending.delete(token);
      throw error;
    }
  }

  async function cancel(token) {
    const item = pending.get(token);
    if (!item) return false;
    pending.delete(token);
    await rm(item.stagingDir, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async function verify(instanceKey) {
    await load();
    const entry = registry.instances[instanceKey];
    if (!entry) return { ok: false, reason: '未登记本地插件' };
    if (entry.installed === false) return { ok: false, reason: '插件已卸载，请重新导入' };
    const directory = snapshotDir(entry.instance, entry.treeHash);
    if (!await pathIsSafe(snapshotsRoot, directory)) return { ok: false, reason: '本地插件快照目录异常' };
    try {
      const digest = await hashDirectory(directory);
      if (digest !== entry.treeHash) return { ok: false, reason: '快照文件内容已变化，请重新导入' };
      return { ok: true, directory };
    } catch (error) {
      return { ok: false, reason: error.message || '快照文件校验失败，请重新导入' };
    }
  }

  async function list() {
    await load();
    const output = [];
    for (const entry of Object.values(registry.instances)) {
      const blocked = isBlocked({ id: entry.pluginId, sha256: entry.sha256 }) || '';
      if (entry.installed === false) {
        output.push({ ...structuredClone(entry), blocked, integrity: 'uninstalled', directory: null });
        continue;
      }
      const checked = await verify(entry.instance);
      output.push({ ...structuredClone(entry), blocked, integrity: checked.ok ? 'ok' : checked.reason, directory: checked.ok ? checked.directory : null });
    }
    return output;
  }

  async function revoke(instanceKey) {
    await load();
    const entry = registry.instances[instanceKey];
    if (!entry) throw new Error('本地插件不存在');
    entry.authorized = false;
    entry.updatedAt = now();
    await save();
    return structuredClone(entry);
  }

  async function uninstall(instanceKey, { purge = true } = {}) {
    await load();
    const entry = registry.instances[instanceKey];
    if (!entry) return false;
    entry.authorized = false;
    entry.updatedAt = now();
    if (!purge) {
      entry.installed = false;
      entry.uninstalledAt = now();
    }
    await save();
    const parent = path.join(snapshotsRoot, instanceKey);
    if (await pathIsSafe(snapshotsRoot, parent)) await rm(parent, { recursive: true, force: true });
    if (purge) {
      delete registry.instances[instanceKey];
      await save();
    }
    return true;
  }

  async function cleanupStaging() {
    await ensureDirectories();
    for (const name of await readdir(stagingRoot)) {
      const target = path.join(stagingRoot, name);
      if (await pathIsSafe(stagingRoot, target) || (await lstat(target).catch(() => null))?.isDirectory()) {
        if (!(await lstat(target).catch(() => null))?.isSymbolicLink()) await rm(target, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return {
    root, registryFile, stagingRoot, snapshotsRoot,
    inspect, confirm, cancel, verify, list, revoke, uninstall, directoryFor,
    cleanupStaging,
    candidate: (token) => { const item = pending.get(token); return item ? structuredClone(item.candidate) : null; },
    get: async (instanceKey) => { await load(); return registry.instances[instanceKey] ? structuredClone(registry.instances[instanceKey]) : null; },
  };
}