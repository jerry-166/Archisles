/**
 * 从 web 端数据导入客户端自己的数据库。
 *
 * 客户端不再读写 web 端的 data/dashboard.db：这里用只读连接 + VACUUM INTO 做一次性克隆，
 * 源库一个字节都不会被改动（WAL 也不需要 checkpoint）。导入之后客户端只认自己的库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * @param {{source: string, target: string, overwrite?: boolean}} options
 * @returns {{target: string, source: string, backup: string|null, created: boolean}}
 */
export function importFromWebDatabase({ source, target, overwrite = false }) {
  if (!source || !fs.existsSync(source)) throw new Error('没有找到可导入的 web 端数据（data/dashboard.db）');
  if (path.resolve(source) === path.resolve(target)) throw new Error('导入来源与客户端数据库不能是同一个文件');
  let backup = null;
  if (fs.existsSync(target)) {
    if (!overwrite) throw new Error('客户端数据库已存在；重新导入会覆盖客户端自己的改动，请先备份并明确选择覆盖');
    backup = `${target}.pre-import-${stamp()}.bak`;
    const existing = new DatabaseSync(target);
    try { existing.prepare('VACUUM INTO ?').run(backup); } finally { existing.close(); }
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${target}${suffix}`, { force: true });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(target); } finally { db.close(); }
  return { target, source, backup, created: !backup };
}
