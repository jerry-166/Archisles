import path from 'node:path';
import { existsSync, lstatSync } from 'node:fs';

const identifier = /^[a-z][a-z0-9-]{0,63}$/;
export const officialIds = Object.freeze(['action-workbench', 'mail-workflow', 'recruitment', 'learning-materials', 'growth-archive', 'celebration']);
const permissions = new Set(['ui.toast', 'ui.confirm', 'ui.setActions', 'ui.setBadge', 'notify.push', 'task.report', 'search.provide', 'storage.self']);
const commandName = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z][a-zA-Z0-9]*)*$/;
const record = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const list = (items, check) => Array.isArray(items) && new Set(items).size === items.length && items.every((x) => typeof x === 'string' && check(x));
export const validId = (id) => typeof id === 'string' && identifier.test(id)
  && !/^(?:constructor|prototype|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id);
export const validVersion = (v) => typeof v === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(v);

export function checkPath(file) {
  if (typeof file !== 'string' || file.length > 240 || file.split('/').some((part) =>
    !part || /[. ]$|[\\:*?"<>|\x00-\x1f#%]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('插件包包含非法路径');
  }
  return file;
}

function checkFile(directory, file) {
  let current = directory;
  for (const part of checkPath(file).split('/')) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) throw new Error('插件文件缺失或存在链接');
  }
  if (!lstatSync(current).isFile()) throw new Error('插件入口必须是文件');
}

export function parseGrant(value) {
  if (typeof value !== 'string') return null;
  const match = /^(data\.read|command\.invoke):([^/]+)\/(.+)$/.exec(value);
  if (!match || !validId(match[2]) || !commandName.test(match[3])) return null;
  return { method: match[1], providerId: match[2], exportName: match[3] };
}

function validateV2(m, directory, official) {
  if (!validId(m.id) || !validVersion(m.version) || typeof m.name !== 'string' || !m.name.trim() || m.name.length > 60) throw new Error('插件身份或版本无效');
  if (officialIds.includes(m.id) !== official) throw new Error('官方 ID 与签名身份不一致');
  if ('ui' in m || !/\.m?js$/.test(m.runtime)) throw new Error('v2 仅支持 runtime 和 pages 入口');
  checkFile(directory, m.runtime);
  if (m.dataVersion !== undefined && (!Number.isSafeInteger(m.dataVersion) || m.dataVersion < 1)) throw new Error('插件数据版本无效');
  const { permissions: requested = [], grants = [], exports: provided = {}, config = {}, commands = [] } = m;
  if (!list(requested, (p) => permissions.has(p))) throw new Error('未知或重复的插件权限');
  if (!list(grants, (g) => { const grant = parseGrant(g); return grant && grant.providerId !== m.id; })) throw new Error('插件授权申请无效');
  if (!list(commands, (c) => commandName.test(c))) throw new Error('插件命令声明无效');
  if (!record(config) || Object.entries(config).some(([key, c]) => !validId(key.replace(/[A-Z]/g, (v) => '-' + v.toLowerCase()))
    || c?.type !== 'boolean' || typeof c.default !== 'boolean' || typeof c.label !== 'string' || !c.label.trim())) throw new Error('插件配置声明无效');
  if (!record(provided)) throw new Error('插件导出声明无效');
  for (const [name, item] of Object.entries(provided)) {
    if (!commandName.test(name) || item?.kind !== 'query' || !commands.includes(item.command)
      || ['mail.sync', 'smtp.test', 'event.delete', 'mail.settings', 'smtp.settings', 'reminder.retry'].includes(item.command)
      || !list(item.fields, (key) => /^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) && !['constructor', 'prototype'].includes(key))
      || !item.fields.length || typeof item.description !== 'string' || !item.description.trim()) throw new Error('仅支持有明确字段的只读导出');
  }
  if (!Array.isArray(m.pages) || !m.pages.length || !list(m.pages.map((p) => p?.id), validId)) throw new Error('插件页面声明无效');
  let nav = 0;
  for (const p of m.pages) {
    if (typeof p.title !== 'string' || !p.title.trim() || !['nav', 'sub', 'settings'].includes(p.placement)
      || (p.order !== undefined && (!Number.isInteger(p.order) || p.order < 10 || p.order > 999))) throw new Error('插件页面属性无效');
    if (p.placement === 'nav' && ++nav > 5) throw new Error('插件导航入口超过 5 项');
    if (official) {
      if ('entry' in p) throw new Error('官方页面由宿主渲染');
    } else {
      if (!/\.html$/.test(p.entry)) throw new Error('社区页面缺少 HTML 入口');
      checkFile(directory, p.entry);
    }
  }
  const { tier, uiMode, ...normalized } = m;
  return { ...normalized, permissions: requested, grants, exports: provided, config, commands };
}

export function validateManifest(manifest, directory, { official = false } = {}) {
  if (manifest?.apiVersion === 2) return validateV2(manifest, directory, official);
  if (!manifest || !identifier.test(manifest.id || '') || ['__proto__', 'constructor', 'prototype'].includes(manifest.id)) throw new Error('插件 ID 无效');
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('插件缺少名称');
  if (manifest.apiVersion !== 1 || typeof manifest.version !== 'string') throw new Error('插件契约版本不受支持');
  for (const field of ['runtime', 'ui']) {
    if (typeof manifest[field] !== 'string' || path.isAbsolute(manifest[field]) || manifest[field].includes('\\')
      || manifest[field].split('/').some((part) => part === '..' || part === '.')) throw new Error(`插件 ${field} 路径无效`);
    if (!existsSync(path.join(directory, manifest[field]))) throw new Error(`插件缺少 ${field} 文件`);
  }
  if (!Array.isArray(manifest.pages) || !manifest.pages.length || new Set(manifest.pages.map((p) => p.id)).size !== manifest.pages.length
    || manifest.pages.some((p) => !identifier.test(p.id || '') || typeof p.title !== 'string' || !p.title.trim())) throw new Error('插件页面声明无效');
  if (!Array.isArray(manifest.commands) || !manifest.commands.length || new Set(manifest.commands).size !== manifest.commands.length
    || manifest.commands.some((c) => typeof c !== 'string' || !/^[a-z][a-zA-Z0-9.]{0,80}$/.test(c))) throw new Error('插件命令声明无效');
  if (!manifest.config || typeof manifest.config !== 'object' || Array.isArray(manifest.config)
    || Object.entries(manifest.config).some(([key, item]) => !identifier.test(key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`))
      || item.type !== 'boolean' || typeof item.default !== 'boolean' || typeof item.label !== 'string')) throw new Error('插件配置声明无效');
  return manifest;
}
