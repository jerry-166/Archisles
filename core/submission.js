import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import { checkPath, officialIds, validateManifest, validId, validVersion } from './contract.js';
import { readCommunityBundle } from './community-resources.js';
import { unpack } from './plugin-store.js';
import { sha256, verifyPackageIdentity } from './plugin-trust.js';
import { buildPrGuide, buildPrSubmissionNote, PR_CONFIRMATION_ITEMS, PR_CONFIRMATION_VERSION } from './pr-submission.js';

export const LOCAL_MAINTAINER_CODE = '246810';
export const REVIEW_PLUGIN_ID = 'review-console';
export const REVIEWER_MARKER = 'local-maintainer-pilot';

export const SUBMISSION_STATUS_LABELS = Object.freeze({
  checking: '检查中',
  pending_review: '待审核',
  needs_changes: '需修改',
  reviewing: '审核中',
  rejected: '已拒绝',
  approved_pending_release: '已通过，待发布',
  withdrawn: '已撤回',
  published: '已上架',
});

const ACTIVE_STATUSES = new Set(['checking', 'pending_review', 'needs_changes', 'reviewing', 'approved_pending_release']);
const WITHDRAWABLE = new Set(['checking', 'pending_review', 'reviewing', 'needs_changes', 'approved_pending_release']);
const MAX_ARCHIVE = 25 * 1024 * 1024;
const MAX_UNPACKED = 60 * 1024 * 1024;
const MAX_FILES = 300;
const CODE_TTL = 10 * 60 * 1000;
const RESEND_MS = 30 * 1000;
const STAGING_TTL = 24 * 60 * 60 * 1000;
const FORBIDDEN_EXT = /\.(?:db|sqlite|sqlite3|db-wal|db-shm|pem|key|p12|pfx|jks|keystore|kdbx)$/i;
const SECRET_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESERVED_IDS = new Set(['focus-counter', REVIEW_PLUGIN_ID]);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

class ProblemError extends Error {
  constructor(where, reason, extra = []) {
    super(reason);
    this.problem = { path: where, reason };
    this.extraProblems = extra;
  }
}
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const problem = (where, reason, extra = []) => { throw new ProblemError(where, reason, extra); };
const hashText = (value) => createHash('sha256').update(value).digest('hex');
const publicSummary = (meta) => ({
  id: meta.id, channel: meta.channel || 'page', publisherId: meta.publisherId,
  pluginId: meta.pluginId, name: meta.name, version: meta.version,
  status: meta.status, statusText: SUBMISSION_STATUS_LABELS[meta.status] || meta.status,
  revision: meta.revision, createdAt: meta.createdAt, updatedAt: meta.updatedAt,
  submittedAt: meta.submittedAt, withdrawnAt: meta.withdrawnAt || null,
  claimedBy: meta.claimedBy || null, claimedAt: meta.claimedAt || null,
  canRevise: meta.status === 'needs_changes', canWithdraw: WITHDRAWABLE.has(meta.status),
  shareAvailable: meta.status === 'published',
  latestCheck: meta.revisions?.[meta.revisions.length - 1]?.checks || [],
  latestDecision: meta.decisions?.[meta.decisions.length - 1] || null,
});

function semver(value) {
  return value.split('.').map((item) => Number(item));
}
function compareVersion(a, b) {
  const left = semver(a);
  const right = semver(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}
function maskEmail(email) {
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}
function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) fail('BAD_REQUEST', '请输入有效的邮箱地址');
  return email;
}
function cleanText(value, max, label) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('BAD_REQUEST', `${label}格式无效`);
  const text = value.trim();
  if (text.length > max) fail('BAD_REQUEST', `${label}不能超过 ${max} 个字符`);
  return text;
}
function cleanRequestKey(value) {
  const key = cleanText(value, 120, '请求标识');
  if (!key) fail('BAD_REQUEST', '缺少请求标识');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/.test(key)) fail('BAD_REQUEST', '请求标识格式无效');
  return key;
}
function treeDigest(files) {
  const entries = [...files].map(([name, body]) => [name, sha256(body)]).sort(([a], [b]) => compare(a, b));
  return sha256(JSON.stringify(entries));
}
function forbiddenNameReason(name) {
  const parts = name.split('/');
  if (parts.some((part) => part.startsWith('.') || part === '__MACOSX')) return '不允许打包隐藏文件、隐藏配置或系统附加目录';
  if (parts.includes('node_modules')) return '不需要也不允许打包 node_modules 依赖目录';
  const base = parts[parts.length - 1].toLowerCase();
  if (/^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base) || FORBIDDEN_EXT.test(base)) return '不允许打包数据库或私钥文件';
  return '';
}
function checkFileName(name) {
  let cleaned;
  try { cleaned = checkPath(name); }
  catch (error) { problem(name, error.message); }
  const reason = forbiddenNameReason(cleaned);
  if (reason) problem(cleaned, reason);
  return cleaned;
}
function checkSecret(name, body) {
  if (body.length > 4 * 1024 * 1024) return;
  if (SECRET_RE.test(body.subarray(0, 200000).toString('utf8'))) problem(name, '文件中包含私钥内容，已拒绝');
}
async function scanDirectory(sourcePath) {
  const info = await lstat(sourcePath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) problem('(文件夹)', '请选择包含 manifest.json 的插件文件夹');
  const files = new Map();
  const seen = new Set();
  let total = 0;
  async function walk(relative) {
    const entries = await readdir(path.join(sourcePath, relative), { withFileTypes: true });
    for (const entry of entries) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      const cleaned = checkFileName(name);
      const key = cleaned.normalize('NFC').toLowerCase();
      if (seen.has(key)) problem(cleaned, '存在仅大小写不同的重复路径');
      seen.add(key);
      const target = path.join(sourcePath, cleaned);
      const stat = await lstat(target);
      if (stat.isSymbolicLink()) problem(cleaned, '不允许使用符号链接');
      if (stat.isDirectory()) { await walk(cleaned); continue; }
      if (!stat.isFile()) problem(cleaned, '只允许普通文件');
      if (files.size >= MAX_FILES) problem(cleaned, `文件数量超过 ${MAX_FILES} 个上限`);
      if (stat.size > MAX_UNPACKED - total) problem(cleaned, '插件展开后超过 60 MiB 上限');
      const body = await readFile(target);
      checkSecret(cleaned, body);
      total += body.length;
      files.set(cleaned, body);
    }
  }
  await walk('');
  if (!files.size) problem('manifest.json', '文件夹是空的');
  return { files, rawBytes: null, sourceLabel: path.basename(sourcePath) };
}
async function scanArchive(sourcePath) {
  const info = await lstat(sourcePath).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) problem('(压缩包)', '请选择 .zip 插件包');
  if (info.size > MAX_ARCHIVE) problem(path.basename(sourcePath), '压缩包超过 25 MiB 上限');
  const bytes = await readFile(sourcePath);
  if (bytes.length > MAX_ARCHIVE) problem(path.basename(sourcePath), '压缩包超过 25 MiB 上限');
  let files;
  try { files = unpack(bytes); }
  catch (error) { problem(path.basename(sourcePath), error.message || '压缩包无法读取'); }
  let total = 0;
  const keys = new Set();
  for (const [name, body] of files) {
    const cleaned = checkFileName(name);
    const key = cleaned.normalize('NFC').toLowerCase();
    if (keys.has(key)) problem(cleaned, '存在仅大小写不同的重复路径');
    keys.add(key);
    checkSecret(cleaned, body);
    total += body.length;
  }
  if (total > MAX_UNPACKED) problem(path.basename(sourcePath), '插件展开后超过 60 MiB 上限');
  return { files, rawBytes: bytes, sourceLabel: path.basename(sourcePath) };
}
function fixText(problems) {
  return [
    'Archisles 插件投稿检查未通过。',
    '请按以下位置和原因修改，并重新导出完整文件夹或 ZIP（不要只修改报错文件后删除其他运行文件）：',
    ...problems.map((item) => `- ${item.path}：${item.reason}`),
  ].join('\n');
}

function validateMetadata(manifest, files, treeHash, checks) {
  if (manifest.id === 'focus-counter' || RESERVED_IDS.has(manifest.id)) problem('manifest.json', '示例或维护者保留 ID 不能投稿，请换一个插件 ID');
  if (officialIds.includes(manifest.id)) problem('manifest.json', '官方插件 ID 已保留，社区投稿不能使用');
  if (/官方|内置/.test(manifest.name)) problem('manifest.json', '社区插件名称不得冒充官方或内置插件');
  if (typeof manifest.author !== 'string' || !manifest.author.trim()) problem('manifest.json', '缺少公开署名（author）');
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) problem('manifest.json', '缺少摘要（description）');
  if ('signature' in manifest || 'keyId' in manifest || 'publisherId' in manifest) problem('manifest.json', '包内不得声明发布者身份或商店签名');
  if ('reviewerMode' in manifest) problem('manifest.json', '审核插件不进入普通投稿流程');
  const readme = files.get('README.md');
  if (!readme || !readme.toString('utf8').trim()) problem('README.md', '缺少使用说明 README.md');
  for (const name of [...manifest.permissions, ...manifest.grants]) {
    if (typeof manifest.purposes?.[name] !== 'string' || !manifest.purposes[name].trim()) {
      problem('manifest.json', `权限或授权 ${name} 缺少用途说明（purposes）`);
    }
  }
  if (manifest.tags !== undefined && (!Array.isArray(manifest.tags) || manifest.tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 30))) {
    problem('manifest.json', '插件标签格式无效');
  }
  checks.push({ code: 'manifest', label: 'v2 契约与静态资源', status: 'pass', note: 'manifest、入口与静态资源符合社区插件契约' });
  checks.push({ code: 'metadata', label: '署名为公开信息', status: 'pass', note: `作者：${manifest.author.trim()} · 已提供 README 与权限用途` });
  checks.push({ code: 'identity', label: '插件身份', status: 'pass', note: `${manifest.id} v${manifest.version}` });
  checks.push({ code: 'README', label: '使用说明与声明', status: 'pass', note: `${files.size} 个文件 · 未发现隐藏文件、数据库或私钥` });
  return { name: manifest.name.trim(), author: manifest.author.trim(), description: manifest.description.trim(), treeHash };
}

export function createSubmissionService({ directory, localLibrary, now = () => Date.now() }) {
  const root = path.resolve(directory);
  const stagingRoot = path.join(root, 'staging');
  const draftsRoot = path.join(root, 'drafts');
  const submissionsRoot = path.join(root, 'submissions');
  const prRoot = path.join(root, 'pr-exports');
  const indexFile = path.join(root, 'index.json');
  const identitiesFile = path.join(root, 'identities.json');
  const pendingCodes = new Map();
  let reviewerSession = null;
  let lock = Promise.resolve();

  const exclusive = (fn) => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  };

  async function ensureDir(target) {
    const info = await lstat(target).catch(() => null);
    if (info?.isSymbolicLink()) throw new Error('投稿数据目录异常');
    if (!info) await mkdir(target, { recursive: true });
    else if (!info.isDirectory()) throw new Error('投稿数据目录异常');
  }
  async function ensureRoot() {
    await ensureDir(root);
    for (const dir of [stagingRoot, draftsRoot, submissionsRoot, prRoot]) await ensureDir(dir);
  }
  async function writeAtomic(file, data) {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    await writeFile(temp, data, { encoding: 'utf8', flag: 'wx', flush: true });
    try { await rename(temp, file); }
    catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error; }
  }
  async function writeJson(file, value) {
    await writeAtomic(file, JSON.stringify(value, null, 2) + '\n');
  }
  async function readJson(file, fallback = null) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  }
  async function loadIndex() {
    const data = await readJson(indexFile, null);
    if (!data || data.version !== 1 || typeof data.owners !== 'object' || typeof data.versions !== 'object'
      || typeof data.requests !== 'object' || !Array.isArray(data.submissions)) {
      return { version: 1, owners: {}, versions: {}, requests: {}, submissions: [] };
    }
    return data;
  }
  async function saveIndex(index) { await writeJson(indexFile, index); }
  async function loadIdentities() {
    const data = await readJson(identitiesFile, null);
    if (!data || data.version !== 1 || typeof data.publishers !== 'object' || typeof data.session !== 'object') {
      return { version: 1, publishers: {}, session: {} };
    }
    return data;
  }
  async function saveIdentities(identities) { await writeJson(identitiesFile, identities); }

  function validSubmissionId(id) {
    return typeof id === 'string' && /^sub-[a-f0-9]{12}$/.test(id);
  }
  function submissionDir(id) {
    if (!validSubmissionId(id)) fail('BAD_REQUEST', '申请编号无效');
    return path.join(submissionsRoot, id);
  }
  function revisionDir(id, n) {
    if (!Number.isSafeInteger(n) || n < 1) fail('BAD_REQUEST', '修订号无效');
    return path.join(submissionDir(id), 'rev-' + n);
  }
  async function loadMeta(id) {
    const meta = await readJson(path.join(submissionDir(id), 'meta.json'), null);
    if (!meta || meta.id !== id) fail('NOT_FOUND', '投稿申请不存在');
    return meta;
  }
  async function saveMeta(meta) {
    meta.updatedAt = now();
    await writeJson(path.join(submissionDir(meta.id), 'meta.json'), meta);
  }
  async function listMetas() {
    const index = await loadIndex();
    const output = [];
    for (const id of index.submissions) {
      try { output.push(await loadMeta(id)); }
      catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    }
    return output;
  }

  function sessionFrom(identities) {
    const publisherId = identities.session?.publisherId;
    if (!publisherId) return { publisherId: null, emailMasked: '' };
    const record = identities.publishers?.[publisherId];
    if (!record) return { publisherId: null, emailMasked: '' };
    return { publisherId, emailMasked: maskEmail(record.email) };
  }
  async function requireAuthor() {
    const identities = await loadIdentities();
    const session = sessionFrom(identities);
    if (!session.publisherId) fail('UNAUTHENTICATED', '请先完成模拟邮箱验证');
    return { identities, ...session };
  }

  async function sweepStaging() {
    const cutoff = now() - STAGING_TTL;
    for (const name of await readdir(stagingRoot)) {
      const target = path.join(stagingRoot, name);
      const info = await lstat(target).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
      const stat = await readJson(path.join(target, 'meta.json'), null);
      if (!stat || (stat.stagedAt || stat.at || 0) < cutoff) await rm(target, { recursive: true, force: true }).catch(() => {});
    }
  }

  function checkCandidate(tree, treeHash, fileCount, totalBytes, packageBytes) {
    let raw;
    try { raw = JSON.parse(tree.get('manifest.json').toString('utf8')); }
    catch { problem('manifest.json', 'manifest.json 不是有效的 JSON'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) problem('manifest.json', 'manifest.json 必须是对象');
    if (raw.apiVersion !== 2) problem('manifest.json', '仅支持 apiVersion: 2 的插件');
    return raw;
  }

  async function validateStagedTree({ stageDir, files, packageBytes, treeHash }) {
    const treeDir = path.join(stageDir, 'tree');
    await mkdir(treeDir, { recursive: true });
    for (const [name, body] of files) {
      const target = path.join(treeDir, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, body, { flag: 'wx' });
    }
    if (!files.has('manifest.json')) problem('manifest.json', '缺少 manifest.json');
    const manifestPath = path.join(treeDir, 'manifest.json');
    let rawManifest;
    try { rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')); }
    catch { problem('manifest.json', 'manifest.json 不是有效的 JSON'); }
    let manifest;
    try { manifest = validateManifest(rawManifest, treeDir, { official: false }); }
    catch (error) { problem('manifest.json', error.message); }
    let unpacked = 0;
    for (const body of files.values()) unpacked += body.length;
    const checks = [{
      code: 'archive', label: '压缩包与解包限制', status: 'pass',
      note: `ZIP ${(packageBytes.length / 1024).toFixed(1)} KiB · 解包 ${(unpacked / 1024).toFixed(1)} KiB · ${files.size} 个文件`,
    }];
    try { readCommunityBundle(treeDir, 'community-check', treeHash); }
    catch (error) { problem('manifest.json', error.message); }
    const meta = validateMetadata(manifest, files, treeHash, checks);
    const sortedFiles = [...files].map(([name, body]) => ({ path: name, size: body.length })).sort((a, b) => compare(a.path, b.path));
    const permissionRows = manifest.permissions.map((name) => ({ name, purpose: manifest.purposes?.[name]?.trim() || '' }));
    const grantRows = manifest.grants.map((name) => ({ name, purpose: manifest.purposes?.[name]?.trim() || '' }));
    const exportRows = Object.entries(manifest.exports || {}).map(([name, item]) => ({
      name, command: item.command, description: item.description, fields: item.fields,
    }));
    return {
      manifest: structuredClone(manifest),
      ...meta,
      tags: Array.isArray(manifest.tags) ? manifest.tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 12) : [],
      permissions: [...manifest.permissions], grants: [...manifest.grants],
      permissionRows, grantRows, exportRows,
      files: sortedFiles, fileCount: sortedFiles.length, totalBytes: unpacked,
      packageSize: packageBytes.length, packageSha256: sha256(packageBytes), treeHash,
      readmeExcerpt: files.get('README.md').toString('utf8').slice(0, 4000),
      checks,
    };
  }

  async function inspectSource({ kind, path: sourcePath, instance } = {}) {
    await ensureRoot();
    const token = randomUUID();
    const stageDir = path.join(stagingRoot, token);
    let source;
    try {
      if (kind === 'local') {
        if (!localLibrary || typeof localLibrary.verify !== 'function') fail('BAD_REQUEST', '本地插件库不可用');
        const entry = await localLibrary.get(String(instance || ''));
        if (!entry || entry.installed === false) fail('BAD_REQUEST', '请选择一个已导入的本地插件');
        if (entry.authorized === false) fail('BAD_REQUEST', '本地插件授权已撤销，请重新导入并确认授权');
        const verified = await localLibrary.verify(entry.instance);
        if (!verified.ok) fail('BAD_REQUEST', verified.reason || '本地插件快照校验失败，请重新导入');
        const files = new Map();
        async function walk(relative) {
          for (const item of await readdir(path.join(verified.directory, relative), { withFileTypes: true })) {
            const name = relative ? relative + '/' + item.name : item.name;
            const target = path.join(verified.directory, name);
            if (item.isSymbolicLink()) problem(name, '不允许使用符号链接');
            if (item.isDirectory()) { await walk(name); continue; }
            if (!item.isFile()) problem(name, '只允许普通文件');
            if (files.size >= MAX_FILES) problem(name, `文件数量超过 ${MAX_FILES} 个上限`);
            files.set(name, await readFile(target));
          }
        }
        await walk('');
        if (!files.size) problem('manifest.json', '插件快照是空的');
        const total = [...files.values()].reduce((sum, body) => sum + body.length, 0);
        if (total > MAX_UNPACKED) problem('manifest.json', '插件展开后超过 60 MiB 上限');
        for (const [name, body] of files) checkSecret(name, body);
        source = { files, rawBytes: null, sourceLabel: `本地插件 · ${entry.name} v${entry.version} · ${entry.instance}` };
      } else if (kind === 'zip') {
        if (typeof sourcePath !== 'string' || !sourcePath) fail('BAD_REQUEST', '请选择 ZIP 插件包');
        source = await scanArchive(sourcePath);
      } else if (kind === 'folder') {
        if (typeof sourcePath !== 'string' || !sourcePath) fail('BAD_REQUEST', '请选择插件文件夹');
        source = await scanDirectory(sourcePath);
      } else {
        fail('BAD_REQUEST', '请选择投稿包来源');
      }
      await mkdir(stageDir, { recursive: true });
      let packageBytes;
      if (source.rawBytes) packageBytes = source.rawBytes;
      else {
        const object = {};
        for (const [name, body] of source.files) object[name] = body;
        packageBytes = Buffer.from(zipSync(object, { level: 9, mtime: new Date(2020, 0, 1) }));
      }
      if (packageBytes.length > MAX_ARCHIVE) problem('(压缩包)', '压缩包超过 25 MiB 上限');
      const packageFile = path.join(stageDir, 'package.zip');
      await writeFile(packageFile, packageBytes, { flag: 'wx' });
      const treeHash = treeDigest(source.files);
      const candidate = await validateStagedTree({ stageDir, files: source.files, packageBytes, treeHash });
      const manifest = candidate.manifest;
      const full = {
        token, kind, sourceLabel: source.sourceLabel,
        pluginId: manifest.id, name: candidate.name, version: manifest.version,
        author: candidate.author, description: candidate.description,
        tags: candidate.tags, permissions: candidate.permissions, grants: candidate.grants,
        permissionRows: candidate.permissionRows, grantRows: candidate.grantRows,
        exportRows: candidate.exportRows, files: candidate.files,
        fileCount: candidate.fileCount, totalBytes: candidate.totalBytes,
        packageSize: candidate.packageSize, sha256: candidate.packageSha256,
        treeHash: candidate.treeHash, checks: candidate.checks,
        readmeExcerpt: candidate.readmeExcerpt,
        manifest: candidate.manifest, stagedAt: now(),
      };
      await writeJson(path.join(stageDir, 'meta.json'), full);
      await sweepStaging();
      return { status: 'ready', candidate: full };
    } catch (error) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      if (error instanceof ProblemError) {
        const problems = [error.problem, ...(error.extraProblems || [])];
        return { status: 'problems', problems, fixText: fixText(problems) };
      }
      return { status: 'problems', problems: [{ path: '来源', reason: error?.message || '读取来源失败' }], fixText: error?.message || '读取来源失败' };
    }
  }

  async function cancelInspect(token) {
    return exclusive(async () => {
      if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) return false;
      const stageDir = path.join(stagingRoot, token);
      const exists = await lstat(stageDir).catch(() => null);
      if (!exists || !exists.isDirectory() || exists.isSymbolicLink()) return false;
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      return true;
    });
  }

  async function loadStage(token) {
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/i.test(token)) fail('BAD_REQUEST', '检查结果无效，请重新选择文件');
    const stageDir = path.join(stagingRoot, token);
    const meta = await readJson(path.join(stageDir, 'meta.json'), null);
    if (!meta) fail('BAD_REQUEST', '检查结果已过期，请重新选择文件');
    const packageFile = path.join(stageDir, 'package.zip');
    const bytes = await readFile(packageFile).catch(() => null);
    if (!bytes) fail('BAD_REQUEST', '投稿包暂存文件缺失，请重新选择文件');
    return { meta, stageDir, packageFile, bytes };
  }

  async function authRequestCode({ email } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const normalized = normalizeEmail(email);
      const key = hashText('archisles-email:' + normalized);
      const identities = await loadIdentities();
      const last = identities.lastSent?.[key] || 0;
      if (now() - last < RESEND_MS) fail('TOO_MANY_REQUESTS', '验证码发送过于频繁，请稍后再试');
      const code = String(randomInt(100000, 1000000));
      pendingCodes.set(key, { codeHash: hashText(key + ':' + code), expiresAt: now() + CODE_TTL, attempts: 0, emailHash: key });
      identities.lastSent = { ...(identities.lastSent || {}), [key]: now() };
      await saveIdentities(identities);
      return {
        devMode: true, expiresAt: now() + CODE_TTL, resendAfterMs: RESEND_MS,
        code, message: '本地模拟邮件：请把验证码填入下方（不会发送真实邮件）',
      };
    });
  }

  async function authVerify({ email, code } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const normalized = normalizeEmail(email);
      const key = hashText('archisles-email:' + normalized);
      const pending = pendingCodes.get(key);
      if (!pending || pending.expiresAt <= now()) fail('BAD_REQUEST', '验证码已过期，请重新获取');
      if (pending.attempts >= 5) fail('TOO_MANY_REQUESTS', '验证码尝试次数过多，请重新获取');
      const cleanedCode = typeof code === 'string' ? code.trim() : '';
      if (hashText(key + ':' + cleanedCode) !== pending.codeHash) {
        pending.attempts += 1;
        fail('BAD_REQUEST', '验证码不正确');
      }
      pendingCodes.delete(key);
      const identities = await loadIdentities();
      const publisherId = 'pub-' + hashText('archisles-publisher:' + normalized).slice(0, 12);
      identities.publishers[publisherId] ||= { publisherId, email: normalized, createdAt: now() };
      identities.session = { publisherId, at: now() };
      await saveIdentities(identities);
      return { publisherId, emailMasked: maskEmail(normalized) };
    });
  }

  async function authSession() {
    const identities = await loadIdentities();
    return { ...sessionFrom(identities), persisted: !!identities.session?.publisherId };
  }

  async function authLogout() {
    return exclusive(async () => {
      const identities = await loadIdentities();
      identities.session = {};
      await saveIdentities(identities);
      return { publisherId: null };
    });
  }

  function sanitizeDraftData(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('BAD_REQUEST', '草稿内容无效');
    const data = {
      pluginId: cleanText(input.pluginId, 64, '插件 ID'),
      name: cleanText(input.name, 60, '插件名'),
      version: cleanText(input.version, 32, '版本号'),
      releaseNotes: cleanText(input.releaseNotes, 5000, '公开更新日志'),
      publicNote: cleanText(input.publicNote, 2000, '公开说明'),
      privateNotes: cleanText(input.privateNotes, 3000, '私密测试说明'),
      channel: input.channel === 'pr' ? 'pr' : 'page',
    };
    const source = input.packageSource;
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      data.packageSource = {
        kind: ['local', 'zip', 'folder'].includes(source.kind) ? source.kind : 'local',
        instance: cleanText(source.instance, 64, '本地实例'),
        path: cleanText(source.path, 500, '来源路径'),
        label: cleanText(source.label, 160, '来源名称'),
      };
    }
    return data;
  }
  async function saveDraft({ id, draft } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const data = sanitizeDraftData(draft);
      let draftId = id;
      let createdAt = now();
      if (draftId) {
        if (!/^draft-[a-f0-9]{12}$/.test(draftId)) fail('BAD_REQUEST', '草稿编号无效');
        const existing = await readJson(path.join(draftsRoot, draftId + '.json'), null);
        if (existing) createdAt = existing.createdAt || now();
      } else {
        draftId = 'draft-' + randomBytes(6).toString('hex');
      }
      const saved = { id: draftId, ...data, createdAt, updatedAt: now() };
      await writeJson(path.join(draftsRoot, draftId + '.json'), saved);
      return saved;
    });
  }
  async function listDrafts() {
    await ensureRoot();
    const rows = [];
    for (const name of await readdir(draftsRoot)) {
      if (!/^draft-[a-f0-9]{12}\.json$/.test(name)) continue;
      const item = await readJson(path.join(draftsRoot, name), null);
      if (item?.id) rows.push(item);
    }
    rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return rows;
  }
  async function loadDraft(id) {
    if (!/^draft-[a-f0-9]{12}$/.test(String(id || ''))) fail('BAD_REQUEST', '草稿编号无效');
    const item = await readJson(path.join(draftsRoot, id + '.json'), null);
    if (!item) fail('NOT_FOUND', '草稿不存在');
    return item;
  }
  async function deleteDraft(id) {
    return exclusive(async () => {
      await ensureRoot();
      if (!/^draft-[a-f0-9]{12}$/.test(String(id || ''))) fail('BAD_REQUEST', '草稿编号无效');
      await rm(path.join(draftsRoot, id + '.json'), { force: true });
      return true;
    });
  }

  function buildEntry({ publisherId, meta }) {
    return {
      id: meta.pluginId, publisherId, name: meta.name, version: meta.version,
      summary: meta.description, author: meta.author,
      permissions: meta.permissions, grants: meta.grants, tags: meta.tags || [],
      package: 'packages/' + meta.pluginId + '-' + meta.version + '.zip',
      sha256: meta.sha256, treeHash: meta.treeHash, size: meta.packageSize,
    };
  }

  async function copyRevisionAssets({ submissionId, revision, staged, entry, publicData, privateData }) {
    const revDir = revisionDir(submissionId, revision);
    const packageDir = path.join(revDir, 'package');
    await mkdir(packageDir, { recursive: true });
    const fileName = staged.meta.pluginId + '-' + staged.meta.version + '.zip';
    await writeFile(path.join(packageDir, fileName), staged.bytes, { flag: 'wx' });
    await writeJson(path.join(revDir, 'entry.json'), entry);
    await writeFile(path.join(revDir, 'README.md'), await readFile(path.join(staged.stageDir, 'tree', 'README.md')), { flag: 'wx' });
    await writeJson(path.join(revDir, 'public.json'), publicData);
    await writeJson(path.join(revDir, 'private', 'private.json'), privateData);
    return revDir;
  }

  async function submissionDigest({ treeHash, pluginId, version, releaseNotes, publicNote, privateNotes }) {
    return sha256(JSON.stringify({ treeHash, pluginId, version, releaseNotes, publicNote, privateNotes }));
  }

  async function submit({ token, requestKey, releaseNotes, publicNote, privateNotes } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const author = await requireAuthor();
      const key = cleanRequestKey(requestKey);
      const notes = {
        releaseNotes: cleanText(releaseNotes, 5000, '公开更新日志'),
        publicNote: cleanText(publicNote, 2000, '公开说明'),
        privateNotes: cleanText(privateNotes, 3000, '私密测试说明'),
      };
      const staged = await loadStage(token);
      if (sha256(staged.bytes) !== staged.meta.sha256) fail('BAD_REQUEST', '投稿包暂存文件校验失败，请重新选择文件');
      const meta = staged.meta;
      const digest = await submissionDigest({ treeHash: meta.treeHash, pluginId: meta.pluginId, version: meta.version, ...notes });
      const index = await loadIndex();
      const previousRequest = Object.hasOwn(index.requests, key) ? index.requests[key] : null;
      if (previousRequest) {
        if (previousRequest.digest !== digest) fail('IDEMPOTENCY_CONFLICT', '本次提交请求已处理过其他内容，请刷新后重试');
        const existingMeta = await loadMeta(previousRequest.submissionId);
        return { duplicate: true, submission: publicSummary(existingMeta) };
      }
      const owner = index.owners[meta.pluginId];
      if (owner && owner.publisherId !== author.publisherId) fail('ID_OWNED', '插件 ID 已被其他发布者占用');
      const versions = index.versions[meta.pluginId] || {};
      const existingVersion = versions[meta.version];
      if (existingVersion && (existingVersion.sha256 !== meta.sha256 || existingVersion.treeHash !== meta.treeHash)) {
        fail('VERSION_CONFLICT', '同一版本不能指向不同内容，请提升版本号');
      }
      const metas = await listMetas();
      const active = metas.find((item) => item.publisherId === author.publisherId && item.pluginId === meta.pluginId && ACTIVE_STATUSES.has(item.status));
      if (active) {
        const current = active.revisions?.[active.revisions.length - 1];
        const activePrivate = await readJson(path.join(revisionDir(active.id, active.revision), 'private', 'private.json'), {});
        const sameContent = active.version === meta.version && current?.sha256 === meta.sha256
          && active.publicNote === notes.publicNote && active.releaseNotes === notes.releaseNotes
          && (activePrivate.privateNotes || '') === notes.privateNotes;
        if (sameContent) {
          index.requests[key] = { digest, submissionId: active.id, at: now() };
          await saveIndex(index);
          return { duplicate: true, submission: publicSummary(active) };
        }
        fail('ACTIVE_SUBMISSION_EXISTS', `该插件已有进行中的申请（${active.id}，${SUBMISSION_STATUS_LABELS[active.status] || active.status}），请在我的投稿中修改或撤回后再提交`);
      }
      const priorVersions = Object.keys(versions).sort(compareVersion);
      const highest = priorVersions[priorVersions.length - 1];
      let canReuseVersion = false;
      if (existingVersion && meta.version === highest) {
        const prior = await loadMeta(existingVersion.submissionId).catch(() => null);
        canReuseVersion = Boolean(prior && ['withdrawn', 'rejected'].includes(prior.status));
      }
      const isUpdate = priorVersions.length > 0 && !canReuseVersion;
      if (isUpdate) {
        if (compareVersion(meta.version, highest) <= 0) {
          fail('VERSION_CONFLICT', '新版本号必须高于已有版本');
        }
        if (!notes.releaseNotes) fail('BAD_REQUEST', '更新版本须填写公开更新日志');
      }
      const id = 'sub-' + randomBytes(6).toString('hex');
      const rev = 1;
      const entry = buildEntry({ publisherId: author.publisherId, meta });
      try { verifyPackageIdentity(entry, []); }
      catch (error) { fail('BAD_REQUEST', error.message); }
      const publicData = {
        channel: 'page', pluginId: meta.pluginId, name: meta.name, version: meta.version,
        author: meta.author, description: meta.description, tags: meta.tags,
        permissions: meta.permissions, grants: meta.grants, permissionRows: meta.permissionRows,
        grantRows: meta.grantRows, exportRows: meta.exportRows,
        package: entry.package, sha256: meta.sha256, treeHash: meta.treeHash, packageSize: meta.packageSize,
        files: meta.files, readmeExcerpt: meta.readmeExcerpt, checks: meta.checks,
        releaseNotes: notes.releaseNotes, publicNote: notes.publicNote,
      };
      const privateData = {
        verifiedEmail: author.identities.publishers[author.publisherId]?.email || '',
        emailMasked: author.emailMasked,
        privateNotes: notes.privateNotes,
        verification: 'local-simulated-email',
      };
      const createdAt = now();
      const submissionMeta = {
        id, channel: 'page', publisherId: author.publisherId, pluginId: meta.pluginId,
        name: meta.name, version: meta.version, author: meta.author, description: meta.description,
        status: 'pending_review', revision: rev, createdAt, updatedAt: createdAt, submittedAt: createdAt,
        publicNote: notes.publicNote, releaseNotes: notes.releaseNotes,
        claimedBy: null, claimedAt: null,
        revisions: [{
          n: rev, at: createdAt, pluginId: meta.pluginId, version: meta.version, name: meta.name,
          author: meta.author, description: meta.description, sha256: meta.sha256, treeHash: meta.treeHash,
          packageSize: meta.packageSize, status: 'pending_review', checks: meta.checks,
        }],
        decisions: [], tests: [],
        history: [{ at: createdAt, status: 'pending_review', note: '自动检查通过，进入待审核' }],
      };
      await copyRevisionAssets({ submissionId: id, revision: rev, staged, entry, publicData, privateData });
      await saveMeta(submissionMeta);
      index.submissions.push(id);
      index.owners[meta.pluginId] = { publisherId: author.publisherId, reservedAt: owner?.reservedAt || createdAt };
      index.versions[meta.pluginId] = {
        ...versions,
        [meta.version]: { sha256: meta.sha256, treeHash: meta.treeHash, submissionId: id, revision: rev, at: createdAt },
      };
      index.requests[key] = { digest, submissionId: id, at: createdAt };
      await saveIndex(index);
      await rm(staged.stageDir, { recursive: true, force: true }).catch(() => {});
      return { duplicate: false, submission: publicSummary(submissionMeta) };
    });
  }

  async function mySubmissions() {
    const author = await requireAuthor();
    const metas = await listMetas();
    return metas.filter((item) => item.publisherId === author.publisherId)
      .map(publicSummary).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function submissionDetail(id) {
    const author = await requireAuthor();
    const meta = await loadMeta(String(id || ''));
    if (meta.publisherId !== author.publisherId) fail('FORBIDDEN', '只能查看自己的投稿');
    const rev = meta.revision;
    const privateData = await readJson(path.join(revisionDir(meta.id, rev), 'private', 'private.json'), {});
    const publicData = await readJson(path.join(revisionDir(meta.id, rev), 'public.json'), {});
    const entry = await readJson(path.join(revisionDir(meta.id, rev), 'entry.json'), {});
    return {
      ...publicSummary(meta), entry,
      publicData,
      private: {
        emailMasked: privateData.emailMasked || '',
        privateNotes: privateData.privateNotes || '',
        verification: privateData.verification || '',
      },
      revisions: meta.revisions,
      decisions: meta.decisions,
      testsCount: (meta.tests || []).length,
      history: meta.history,
      share: meta.status === 'published' && meta.shareText ? { text: meta.shareText } : null,
      publishNote: '发布通道尚未接入：审核通过后先停在「已通过，待发布」，不会伪造上架或分享入口。',
    };
  }

  async function revise({ id, token, requestKey, releaseNotes, publicNote, privateNotes } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const author = await requireAuthor();
      const meta = await loadMeta(String(id || ''));
      if (meta.publisherId !== author.publisherId) fail('FORBIDDEN', '只能修改自己的投稿');
      if (meta.status !== 'needs_changes') fail('INVALID_STATE', '只有「需修改」的申请可以重交修订');
      const key = cleanRequestKey(requestKey);
      const staged = await loadStage(token);
      if (sha256(staged.bytes) !== staged.meta.sha256) fail('BAD_REQUEST', '投稿包暂存文件校验失败，请重新选择文件');
      if (staged.meta.pluginId !== meta.pluginId) fail('BAD_REQUEST', '重交的插件 ID 与原申请不一致');
      if (compareVersion(staged.meta.version, meta.version) < 0) fail('BAD_REQUEST', '重交版本号不能低于上一修订');
      const notes = {
        releaseNotes: cleanText(releaseNotes, 5000, '公开更新日志'),
        publicNote: cleanText(publicNote, 2000, '公开说明'),
        privateNotes: cleanText(privateNotes, 3000, '私密测试说明'),
      };
      const digest = await submissionDigest({ treeHash: staged.meta.treeHash, pluginId: staged.meta.pluginId, version: staged.meta.version, ...notes });
      const index = await loadIndex();
      if (Object.hasOwn(index.requests, key)) {
        if (index.requests[key].digest !== digest) fail('IDEMPOTENCY_CONFLICT', '本次提交请求已处理过其他内容，请刷新后重试');
        return { duplicate: true, submission: publicSummary(await loadMeta(index.requests[key].submissionId)) };
      }
      const versions = index.versions[meta.pluginId] || {};
      const otherVersion = versions[staged.meta.version];
      if (otherVersion && otherVersion.submissionId !== meta.id) {
        fail('VERSION_CONFLICT', '同一版本不能指向其他申请的内容，请提升版本号');
      }
      const revision = meta.revision + 1;
      const at = now();
      const entry = buildEntry({ publisherId: author.publisherId, meta: staged.meta });
      try { verifyPackageIdentity(entry, []); }
      catch (error) { fail('BAD_REQUEST', error.message); }
      const publicData = {
        channel: 'page', pluginId: staged.meta.pluginId, name: staged.meta.name, version: staged.meta.version,
        author: staged.meta.author, description: staged.meta.description, tags: staged.meta.tags,
        permissions: staged.meta.permissions, grants: staged.meta.grants,
        permissionRows: staged.meta.permissionRows, grantRows: staged.meta.grantRows, exportRows: staged.meta.exportRows,
        package: entry.package, sha256: staged.meta.sha256, treeHash: staged.meta.treeHash,
        packageSize: staged.meta.packageSize, files: staged.meta.files,
        readmeExcerpt: staged.meta.readmeExcerpt, checks: staged.meta.checks,
        releaseNotes: notes.releaseNotes, publicNote: notes.publicNote,
      };
      const privateData = {
        verifiedEmail: author.identities.publishers[author.publisherId]?.email || '',
        emailMasked: author.emailMasked,
        privateNotes: notes.privateNotes, verification: 'local-simulated-email',
      };
      await copyRevisionAssets({ submissionId: meta.id, revision, staged, entry, publicData, privateData });
      meta.revision = revision;
      meta.version = staged.meta.version;
      meta.name = staged.meta.name;
      meta.author = staged.meta.author;
      meta.description = staged.meta.description;
      meta.status = 'pending_review';
      meta.publicNote = notes.publicNote;
      meta.releaseNotes = notes.releaseNotes;
      meta.claimedBy = null;
      meta.claimedAt = null;
      meta.revisions.push({
        n: revision, at, pluginId: staged.meta.pluginId, version: staged.meta.version,
        name: staged.meta.name, author: staged.meta.author, description: staged.meta.description,
        sha256: staged.meta.sha256, treeHash: staged.meta.treeHash, packageSize: staged.meta.packageSize,
        status: 'pending_review', checks: staged.meta.checks,
      });
      meta.history.push({ at, status: 'pending_review', note: `按意见提交第 ${revision} 轮修订` });
      meta.updatedAt = at;
      await writeJson(path.join(submissionDir(meta.id), 'meta.json'), meta);
      index.versions[meta.pluginId] = {
        ...versions,
        [meta.version]: { sha256: staged.meta.sha256, treeHash: staged.meta.treeHash, submissionId: meta.id, revision, at },
      };
      index.requests[key] = { digest, submissionId: meta.id, at };
      await saveIndex(index);
      await rm(staged.stageDir, { recursive: true, force: true }).catch(() => {});
      return { duplicate: false, submission: publicSummary(meta) };
    });
  }

  async function withdraw(id) {
    return exclusive(async () => {
      const author = await requireAuthor();
      const meta = await loadMeta(String(id || ''));
      if (meta.publisherId !== author.publisherId) fail('FORBIDDEN', '只能撤回自己的投稿');
      if (!WITHDRAWABLE.has(meta.status)) fail('INVALID_STATE', '当前状态不能撤回');
      const at = now();
      meta.status = 'withdrawn';
      meta.withdrawnAt = at;
      meta.claimedBy = null;
      meta.claimedAt = null;
      meta.history.push({ at, status: 'withdrawn', note: '作者撤回申请，撤回和锁定以先成功者为准' });
      await saveMeta(meta);
      return publicSummary(meta);
    });
  }

  /* ------------------------------------------------------------ 审核模式与审核接口 */
  function assertMaintainer() {
    if (!reviewerSession) fail('FORBIDDEN', '本地审核模式未开启');
    return reviewerSession;
  }
  async function reviewUnlock({ code } = {}) {
    if (typeof code !== 'string' || code.trim() !== LOCAL_MAINTAINER_CODE) fail('FORBIDDEN', '维护者口令不正确');
    reviewerSession = { token: randomUUID(), unlockedAt: now(), reviewer: 'local-maintainer' };
    return { unlocked: true, reviewer: 'local-maintainer', reviewPluginId: REVIEW_PLUGIN_ID };
  }
  async function reviewLock() {
    reviewerSession = null;
    return { unlocked: false };
  }
  async function reviewStatus() {
    return {
      unlocked: !!reviewerSession, reviewer: reviewerSession?.reviewer || null,
      reviewPluginId: REVIEW_PLUGIN_ID, reviewerMarker: REVIEWER_MARKER,
      demoCode: LOCAL_MAINTAINER_CODE, unlockNote: '仅本机模拟审核，不连接 GitHub 或正式审核仓库',
    };
  }
  function assertReviewer(bundle) {
    assertMaintainer();
    if (!bundle?.local || bundle.pluginId !== REVIEW_PLUGIN_ID || bundle.manifest?.reviewerMode !== REVIEWER_MARKER) {
      fail('FORBIDDEN', '只有带审核标记的本地审核插件可以调用审核接口');
    }
  }

  async function reviewSync() {
    assertMaintainer();
    const metas = await listMetas();
    return {
      syncedAt: now(), total: metas.length, changed: 0,
      note: '本地模拟收件已刷新；真实 GitHub 定时同步暂缓，未访问网络',
    };
  }
  async function reviewQueue(filters = {}) {
    assertMaintainer();
    const status = typeof filters.status === 'string' ? filters.status : '';
    const channel = typeof filters.channel === 'string' ? filters.channel : '';
    let metas = await listMetas();
    if (status) metas = metas.filter((item) => item.status === status);
    if (channel) metas = metas.filter((item) => (item.channel || 'page') === channel);
    metas.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    return metas.map((meta) => ({
      ...publicSummary(meta),
      waitingMs: Math.max(0, now() - (meta.submittedAt || meta.createdAt || now())),
      riskNotes: [
        ...(meta.revisions?.[meta.revisions.length - 1]?.checks || []).map((item) => `${item.label}：${item.status === 'pass' ? '通过' : item.note}`),
      ].slice(0, 6),
    }));
  }
  async function reviewDetail(id) {
    assertMaintainer();
    const meta = await loadMeta(String(id || ''));
    const rev = meta.revision;
    const publicData = await readJson(path.join(revisionDir(meta.id, rev), 'public.json'), {});
    const privateData = await readJson(path.join(revisionDir(meta.id, rev), 'private', 'private.json'), {});
    const entry = await readJson(path.join(revisionDir(meta.id, rev), 'entry.json'), {});
    const internal = await readJson(path.join(submissionDir(meta.id), 'review-private.json'), {});
    return {
      ...publicSummary(meta), ...publicData, entry, publicData,
      private: {
        emailMasked: privateData.emailMasked || '',
        privateNotes: privateData.privateNotes || '',
        verification: privateData.verification || '',
      },
      internal: internal.notes || [],
      revisions: meta.revisions, decisions: meta.decisions, tests: meta.tests, history: meta.history,
    };
  }
  async function reviewClaim(id, revision, actor = 'local-maintainer') {
    return exclusive(async () => {
      assertMaintainer();
      const meta = await loadMeta(String(id || ''));
      if (revision !== undefined && Number(revision) !== meta.revision) fail('CONFLICT', '稿件已有新修订，请刷新队列');
      if (meta.status === 'reviewing' && meta.claimedBy === actor) return publicSummary(meta);
      if (meta.status !== 'pending_review') fail('CONFLICT', `当前状态不能领取：${SUBMISSION_STATUS_LABELS[meta.status] || meta.status}`);
      const at = now();
      meta.status = 'reviewing';
      meta.claimedBy = actor;
      meta.claimedAt = at;
      meta.history.push({ at, status: 'reviewing', note: `审核员 ${actor} 领取` });
      await saveMeta(meta);
      return publicSummary(meta);
    });
  }
  async function reviewRelease(id, revision, actor = 'local-maintainer') {
    return exclusive(async () => {
      assertMaintainer();
      const meta = await loadMeta(String(id || ''));
      if (revision !== undefined && Number(revision) !== meta.revision) fail('CONFLICT', '稿件修订已变化');
      if (meta.status !== 'reviewing' || meta.claimedBy !== actor) fail('CONFLICT', '只有领取该申请的审核员可以释放');
      meta.status = 'pending_review';
      meta.claimedBy = null;
      meta.claimedAt = null;
      meta.history.push({ at: now(), status: 'pending_review', note: '审核员释放领取，退回队列' });
      await saveMeta(meta);
      return publicSummary(meta);
    });
  }
  async function reviewRecordTest(id, payload = {}, actor = 'local-maintainer') {
    return exclusive(async () => {
      assertMaintainer();
      const meta = await loadMeta(String(id || ''));
      if (meta.status !== 'reviewing' || meta.claimedBy !== actor) fail('CONFLICT', '请先领取当前修订');
      if (payload.revision !== undefined && Number(payload.revision) !== meta.revision) fail('CONFLICT', '稿件修订已变化，请刷新');
      const result = payload.result === 'fail' ? 'fail' : payload.result === 'pass' ? 'pass' : '';
      if (!result) fail('BAD_REQUEST', '请选择实测结果');
      const note = cleanText(payload.note, 2000, '实测记录');
      if (!note) fail('BAD_REQUEST', '请填写隔离实测记录');
      meta.tests.push({ revision: meta.revision, reviewer: actor, result, note, at: now() });
      await saveMeta(meta);
      return publicSummary(meta);
    });
  }
  async function reviewDecide(id, payload = {}, actor = 'local-maintainer') {
    return exclusive(async () => {
      assertMaintainer();
      const meta = await loadMeta(String(id || ''));
      if (payload.revision !== undefined && Number(payload.revision) !== meta.revision) fail('CONFLICT', '稿件修订已变化，请刷新后重新查看');
      if (meta.status !== 'reviewing' || meta.claimedBy !== actor) fail('CONFLICT', '必须先由当前审核员领取该修订');
      const action = payload.action;
      if (!['needs_changes', 'reject', 'approve'].includes(action)) fail('BAD_REQUEST', '不支持的审核决定');
      const publicReason = cleanText(payload.publicReason, 2000, '对外原因');
      if (action !== 'approve' && !publicReason) fail('BAD_REQUEST', '退回或拒绝时必须填写作者可见的原因');
      const internalNote = cleanText(payload.internalNote, 2000, '内部备注');
      const at = now();
      const nextStatus = action === 'needs_changes' ? 'needs_changes' : action === 'reject' ? 'rejected' : 'approved_pending_release';
      meta.status = nextStatus;
      meta.claimedBy = null;
      meta.claimedAt = null;
      const decision = { revision: meta.revision, action, publicReason, reviewer: actor, at };
      meta.decisions.push(decision);
      meta.history.push({
        at, status: nextStatus,
        note: action === 'needs_changes' ? '审核决定：需修改' : action === 'reject' ? '审核决定：拒绝' : '审核决定：通过（待发布）',
      });
      if (internalNote) {
        const file = path.join(submissionDir(meta.id), 'review-private.json');
        const stored = await readJson(file, { notes: [] });
        stored.notes.push({ revision: meta.revision, action, reviewer: actor, note: internalNote, at });
        await writeJson(file, stored);
      }
      await saveMeta(meta);
      return publicSummary(meta);
    });
  }

  /* ------------------------------------------------------------ PR 投稿包导出 */
  async function exportPrPackage({ token, releaseNotes, publicNote } = {}) {
    return exclusive(async () => {
      await ensureRoot();
      const staged = await loadStage(token);
      const meta = staged.meta;
      const notes = {
        releaseNotes: cleanText(releaseNotes, 5000, '公开更新日志'),
        publicNote: cleanText(publicNote, 2000, '公开说明'),
      };
      const exportId = 'prexport-' + randomBytes(6).toString('hex');
      const exportDir = path.join(prRoot, exportId);
      const packagesDir = path.join(exportDir, 'plugin-store', 'packages');
      await mkdir(packagesDir, { recursive: true });
      const zipName = meta.pluginId + '-' + meta.version + '.zip';
      await writeFile(path.join(packagesDir, zipName), staged.bytes, { flag: 'wx' });
      const entry = {
        id: meta.pluginId, publisherId: 'pr-pending', name: meta.name, version: meta.version,
        summary: meta.description, author: meta.author,
        permissions: meta.permissions, grants: meta.grants, tags: meta.tags || [],
        package: 'packages/' + zipName, sha256: meta.sha256, treeHash: meta.treeHash, size: meta.packageSize,
      };
      try { verifyPackageIdentity(entry, []); }
      catch (error) { fail('BAD_REQUEST', error.message); }
      await writeJson(path.join(packagesDir, meta.pluginId + '-' + meta.version + '.json'), entry);
      await writeFile(path.join(exportDir, 'README.md'), await readFile(path.join(staged.stageDir, 'tree', 'README.md')), { flag: 'wx' });
      const guide = buildPrGuide();
      await writeFile(path.join(exportDir, 'PR-GUIDE.md'), guide, { flag: 'wx' });
      await writeFile(path.join(exportDir, 'SUBMISSION.md'), buildPrSubmissionNote({
        pluginId: meta.pluginId, version: meta.version, releaseNotes: notes.releaseNotes, publicNote: notes.publicNote, guide,
      }), { flag: 'wx' });
      const confirmation = {
        protocolVersion: PR_CONFIRMATION_VERSION,
        confirmedAt: now(),
        source: 'local-pr-export',
        pluginId: meta.pluginId, version: meta.version, sha256: meta.sha256, treeHash: meta.treeHash,
        items: PR_CONFIRMATION_ITEMS.map((item) => item.id),
        files: ['plugin-store/packages/' + zipName, 'plugin-store/packages/' + meta.pluginId + '-' + meta.version + '.json',
          'README.md', 'SUBMISSION.md', 'PR-GUIDE.md', 'confirmation.json'],
        note: '仅生成本地待提交文件，未创建 GitHub PR，也未写入任何远端仓库',
      };
      await writeJson(path.join(exportDir, 'confirmation.json'), confirmation);
      await rm(staged.stageDir, { recursive: true, force: true }).catch(() => {});
      return {
        exportId, directory: exportDir, files: confirmation.files, entry, confirmation,
        note: 'PR 投稿包已生成到本机；请核对后自行提交 GitHub PR，客户端不会伪造写入成功。',
      };
    });
  }

  return {
    root,
    inspectSource, cancelInspect,
    auth: { requestCode: authRequestCode, verify: authVerify, session: authSession, logout: authLogout },
    drafts: { save: saveDraft, list: listDrafts, load: loadDraft, remove: deleteDraft },
    submit, mySubmissions, submissionDetail, revise, withdraw,
    review: {
      unlock: reviewUnlock, lock: reviewLock, status: reviewStatus,
      assertReviewer,
      sync: reviewSync, queue: reviewQueue, detail: reviewDetail,
      claim: reviewClaim, release: reviewRelease, recordTest: reviewRecordTest, decide: reviewDecide,
    },
    exportPrPackage,
  };
}