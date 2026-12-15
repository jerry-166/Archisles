import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validate } from '../shared/state-store.js';
import { openPluginLedger } from './plugin-ledger.js';
import { openCommunityStorage } from './community-storage.js';
import { sha256 } from './plugin-trust.js';

const format = 'action-workbench';
const table = { state: 'state.json', previous: 'state.previous.json', ui: 'ui-state.json', plugins: 'plugins.db', business: 'data/workbench.db' };
const marker = 'restore.pending.json';
const encode = value => JSON.stringify(value);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const put = (file, text) => writeFileSync(file, text, { flag: 'wx', flush: true });

function snapshot(file, output) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(output); }
  finally { db.close(); }
}
function verifyBusiness(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('业务库快照校验失败');
    for (const name of ['companies', 'events', 'mail_messages']) {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) throw new Error('业务库缺少必要表');
    }
  } finally { db.close(); }
}

// 在主进程同一轮事件中读取已提交状态，避免导出过程中插入新的界面或插件写入。
export function makeBackup(directory, state, business) {
  const ui = path.join(directory, table.ui);
  const store = openCommunityStorage(directory);
  let community;
  try { community = store.exportData(); } finally { store.close(); }
  const data = { state: validate(state), ui: existsSync(ui) ? read(ui) : {}, community };
  if (business) {
    const file = path.join(directory, 'snapshot-' + randomUUID() + '.db');
    try {
      snapshot(business, file);
      verifyBusiness(file);
      data.business = readFileSync(file).toString('base64');
    } finally { if (existsSync(file)) unlinkSync(file); }
  }
  const manifest = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, sha256(encode(value))]));
  return { format, version: 2, createdAt: new Date().toISOString(), manifest, data };
}

export function parseBackup(input) {
  if (input?.format === undefined) return { state: validate(input) };
  if (input.format !== format || input.version !== 2) throw new Error('不支持此备份版本');
  const { data, manifest } = input;
  validate(data.state);
  if (!data.ui || typeof data.ui !== 'object' || Array.isArray(data.ui) ||
      !['rows','notifications','config'].every(key => Array.isArray(data.community?.[key])) ||
      ('business' in data && (typeof data.business !== 'string' || !data.business.length))) throw new Error('备份内容不完整');
  if (Object.keys(manifest).length !== Object.keys(data).length ||
      Object.entries(data).some(([key,value]) => manifest[key] !== sha256(encode(value)))) throw new Error('备份清单校验失败');
  return data;
}

function checkpoint(file) {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('数据库使用中，请稍后重试');
  } finally { db.close(); }
  if (['-wal','-shm','-journal'].some(suffix => existsSync(file + suffix))) throw new Error('数据库尚有打开的连接');
}

export function recoverRestore(directory) {
  const file = path.join(directory, marker);
  if (!existsSync(file)) return;
  const { id, keys, absent } = read(file);
  if (!/^[a-f0-9-]{36}$/.test(id) || !keys.every(key => Object.hasOwn(table, key))) throw new Error('恢复记录异常，已停止启动');
  for (const key of keys) {
    const target = path.join(directory, table[key]);
    if (absent.includes(key)) {
      if (existsSync(target)) unlinkSync(target);
    } else copyFileSync(path.join(directory, 'before-' + id, key), target);
  }
  unlinkSync(file);
}

// 仅在宿主、界面写入和数据库连接停止后调用。信任记录始终来自本机。
export function restoreBackup(directory, input, { afterReplace = () => {} } = {}) {
  const data = parseBackup(input);
  recoverRestore(directory);
  const id = randomUUID();
  const staging = path.join(directory, 'restore-' + id);
  const before = path.join(directory, 'before-' + id);
  const file = path.join(directory, marker);
  mkdirSync(staging);
  const keys = ['state', 'previous', 'plugins'];
  const absent = [];
  try {
    put(path.join(staging, table.state), encode(data.state));
    put(path.join(staging, table.previous), encode(data.state));
    if (data.ui) {
      keys.push('ui');
      put(path.join(staging, table.ui), encode(data.ui));
    }
    if (data.business) {
      keys.push('business');
      mkdirSync(path.join(staging, 'data'));
      const copy = path.join(staging, table.business);
      put(copy, Buffer.from(data.business, 'base64'));
      verifyBusiness(copy);
      checkpoint(path.join(directory, table.business));
      mkdirSync(path.join(directory, 'data'), { recursive: true });
    }
    const plugins = path.join(directory, table.plugins);
    checkpoint(plugins);
    if (existsSync(plugins)) copyFileSync(plugins, path.join(staging, table.plugins));
    const ledger = openPluginLedger(staging);
    try { ledger.revokeAll(); } finally { ledger.close(); }
    const store = openCommunityStorage(staging);
    try { store.importData(data.community ?? store.exportData()); } finally { store.close(); }
    mkdirSync(before);
    for (const key of keys) {
      const target = path.join(directory, table[key]);
      if (existsSync(target)) copyFileSync(target, path.join(before, key));
      else absent.push(key);
    }
    const journal = path.join(staging, marker);
    put(journal, encode({ id, keys, absent }));
    renameSync(journal, file);
    for (const key of keys) {
      renameSync(path.join(staging, table[key]), path.join(directory, table[key]));
      afterReplace(key);
    }
    unlinkSync(file);
    return before;
  } catch (error) {
    recoverRestore(directory);
    throw error;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
