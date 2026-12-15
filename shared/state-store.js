import { mkdir, readFile, writeFile, rename, copyFile, unlink, open } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function validate(state) {
  if (state && Number.isInteger(state.schemaVersion) && state.schemaVersion !== 1) throw Object.assign(new Error('数据版本不受支持，请使用兼容版本的客户端；原文件已保留'), { code: 'UNSUPPORTED_VERSION' });
  if (!state || state.schemaVersion !== 1 || !state.plugins || typeof state.plugins !== 'object' || Array.isArray(state.plugins)
    || !state.preferences || typeof state.preferences !== 'object' || Array.isArray(state.preferences)
    || typeof state.preferences.nativeNotifications !== 'boolean' || !Array.isArray(state.notifications)
    || Object.values(state.plugins).some((p) => !p || typeof p !== 'object' || typeof p.enabled !== 'boolean' || !p.config || typeof p.config !== 'object' || Array.isArray(p.config))
    || state.notifications.some((n) => !n || typeof n.id !== 'string' || typeof n.pluginId !== 'string' || typeof n.title !== 'string' || typeof n.body !== 'string' || typeof n.read !== 'boolean' || !Number.isFinite(Date.parse(n.at)))) throw new Error('数据格式损坏');
  return state;
}

export async function createStateStore(dir) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  const backup = path.join(dir, 'state.previous.json');
  const lockFile = path.join(dir, 'state.lock');
  const token = randomUUID();
  let lock;
  try {
    lock = await open(lockFile, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = JSON.parse(await readFile(lockFile, 'utf8'));
    let alive = true;
    try { process.kill(previous.pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
    if (alive) throw new Error('此数据目录正在被另一个客户端或插件入口使用，请先关闭它');
    await unlink(lockFile);
    lock = await open(lockFile, 'wx');
  }
  await lock.writeFile(JSON.stringify({ pid: process.pid, token }));
  await lock.close();
  const unlock = async () => {
    const current = JSON.parse(await readFile(lockFile, 'utf8').catch(() => '{}'));
    if (current.token === token) await unlink(lockFile);
  };
  let state;
  let recoveryNotice = null;
  let existed = true;
  try {
    try {
      state = validate(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      if (error.code === 'UNSUPPORTED_VERSION') throw error;
      if (error.code === 'ENOENT') {
        let previous = null;
        try { previous = validate(JSON.parse(await readFile(backup, 'utf8'))); }
        catch (backupError) { if (backupError.code !== 'ENOENT') throw new Error('主数据缺失且备份损坏，请从导出备份恢复'); }
        if (previous) {
          state = previous;
          await writeFile(file, JSON.stringify(state, null, 2), 'utf8');
          recoveryNotice = '主数据文件缺失，已从上一份有效备份恢复，请核对最近的操作。';
        } else {
          existed = false;
          state = { schemaVersion: 1, plugins: {}, preferences: { nativeNotifications: false, completionToasts: true }, notifications: [] };
        }
      } else {
        let recovered;
        try { recovered = validate(JSON.parse(await readFile(backup, 'utf8'))); }
        catch { throw new Error(`本地数据损坏且没有有效备份，已保留原文件。请从导出备份恢复：${file}`); }
        await copyFile(file, path.join(dir, `state.corrupt-${Date.now()}-${randomUUID()}.json`));
        await writeFile(file, JSON.stringify(recovered, null, 2), 'utf8');
        state = recovered;
        recoveryNotice = '检测到数据损坏，已从上一份有效备份恢复；损坏原件已保留，请核对最近的操作。';
      }
    }
  } catch (error) { await unlock(); throw error; }

  let queue = Promise.resolve();
  let closed = false;
  return {
    recoveryNotice,
    read: () => structuredClone(state),
    // 只读视图：整份状态有几十兆时，每次 read 都深拷贝会让每个插件快照都多花上百毫秒。
    // 调用方只用于读取，不写回；写入仍然走 transaction 的草稿。
    peek: () => state,
    transaction(mutator) {
      if (closed) return Promise.reject(new Error('存储已关闭'));
      const work = queue.then(async () => {
        const draft = structuredClone(state);
        const result = await mutator(draft);
        validate(draft);
        const temporary = path.join(dir, `state-${randomUUID()}.tmp`);
        try {
          const handle = await open(temporary, 'wx');
          try { await handle.writeFile(JSON.stringify(draft, null, 2), 'utf8'); await handle.sync(); }
          finally { await handle.close(); }
          // 备份内存中已确认提交的状态，避免传播外部损坏；备份本身也以原子替换提交。
          if (existed) {
            const backupTemporary = `${temporary}.previous`;
            try { await writeFile(backupTemporary, JSON.stringify(state, null, 2), 'utf8'); await rename(backupTemporary, backup); }
            finally { await unlink(backupTemporary).catch(() => {}); }
          }
          await rename(temporary, file);
          state = draft;
          existed = true;
          return structuredClone(result);
        } finally { await unlink(temporary).catch(() => {}); }
      });
      queue = work.catch(() => {});
      return work;
    },
    async close() { closed = true; await queue; await unlock(); },
  };
}
