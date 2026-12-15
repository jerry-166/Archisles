import { DatabaseSync } from 'node:sqlite';

const quote = (name) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('数据库标识无效');
  return `"${name}"`;
};
export async function createSqliteState(context, initialize) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;');
  let service;
  try {
    service = initialize(db);
    const saved = context.read()?.database;
    if (saved) {
      if (saved.version !== 1 || !saved.tables || typeof saved.tables !== 'object') throw new Error('插件数据库备份格式不受支持');
      const known = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
      db.exec('PRAGMA foreign_keys=OFF; SAVEPOINT restore_state;');
      try {
        for (const name of known) db.exec(`DELETE FROM ${quote(name)}`);
        for (const [name, rows] of Object.entries(saved.tables).sort(([a], [b]) => Number(a === 'sqlite_sequence') - Number(b === 'sqlite_sequence'))) {
          if (!known.has(name) || !Array.isArray(rows)) throw new Error('插件数据库包含未知表');
          // 自增表插入会自动重建序列，最后以备份中的上限覆盖，避免重复序列。
          if (name === 'sqlite_sequence') db.exec('DELETE FROM sqlite_sequence');
          const columns = new Set(db.prepare(`PRAGMA table_info(${quote(name)})`).all().map((row) => row.name));
          for (const row of rows) {
            const keys = Object.keys(row);
            if (!keys.length || keys.some((key) => !columns.has(key))) throw new Error('插件数据库字段不兼容');
            db.prepare(`INSERT INTO ${quote(name)} (${keys.map(quote).join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((key) => row[key]));
          }
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('插件数据库引用不完整');
        db.exec('RELEASE restore_state; PRAGMA foreign_keys=ON;');
      } catch (error) { db.exec('ROLLBACK TO restore_state; RELEASE restore_state;'); throw error; }
    }
  } catch (error) { db.close(); throw error; }
  let queue = Promise.resolve(), closed = false, writing = false;
  const dump = () => ({ version: 1, tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name NOT LIKE 'sqlite_%' OR name='sqlite_sequence') ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT * FROM ${quote(name)}`).all()])) });
  const checkpoint = async (effects) => {
    const result = await context.mutate((state, output) => { state.database = dump(); effects?.(state, output); });
    // 发信前的中间检查点已经落盘，后续失败只能回滚到它，避免内存退回待发而磁盘保留发送中。
    if (writing) db.exec('RELEASE client_operation; SAVEPOINT client_operation;');
    return result;
  };
  return {
    db, service, checkpoint, dump,
    read(operation) {
      if (closed) return Promise.reject(new Error('插件存储已关闭'));
      return queue.then(operation);
    },
    write(operation, effects, { skipIfUnchanged = false } = {}) {
      if (closed) return Promise.reject(new Error('插件存储已关闭'));
      const work = queue.then(async () => {
        db.exec('SAVEPOINT client_operation;');
        writing = true;
        try {
          const result = await operation();
          if (skipIfUnchanged && JSON.stringify(dump()) === JSON.stringify(context.read()?.database)) { db.exec('RELEASE client_operation;'); return result; }
          await checkpoint((state, output) => effects?.(state, output, result));
          db.exec('RELEASE client_operation;');
          return result;
        } catch (error) { db.exec('ROLLBACK TO client_operation; RELEASE client_operation;'); throw error; }
        finally { writing = false; }
      });
      queue = work.catch(() => {});
      return work;
    },
    async close() { closed = true; await queue; db.close(); },
  };
}
