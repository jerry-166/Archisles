import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { validId } from './contract.js';

export const MESSAGE_LIMIT = 512 * 1024;
export const QUOTA = 5 * 1024 * 1024;

export function fault(code, message) {
  return Object.assign(new Error(message), { code });
}

export function checkMessage(value) {
  let text;
  try { text = JSON.stringify(value); } catch { /* 无法序列化 */ }
  if (!text) throw fault('BAD_REQUEST', '消息必须可序列化');
  if (Buffer.byteLength(text) > MESSAGE_LIMIT) throw fault('PAYLOAD_TOO_LARGE', '单条消息超过 512 KiB');
  return text;
}

export function openCommunityStorage(directory) {
  const db = new DatabaseSync(path.join(directory, 'plugins.db'));
  try {
    db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS community_values(
        owner TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, bytes INTEGER NOT NULL,
        PRIMARY KEY(owner,key)
      );
      CREATE TABLE IF NOT EXISTS community_options(owner TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS community_notifications(id TEXT PRIMARY KEY, owner TEXT NOT NULL, item TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS community_logs(
        seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL
      );
    `);
  } catch (error) { db.close(); throw error; }
  const owner = (identity) => {
    if (!validId(identity?.id) || !validId(identity.publisherId)) throw fault('FORBIDDEN', '插件身份无效');
    return identity.publisherId + '/' + identity.id;
  };
  function usage(identity) {
    return db.prepare('SELECT coalesce(sum(bytes),0) AS total FROM community_values WHERE owner=?').get(owner(identity)).total;
  }
  function run(identity, method, params = {}) {
    const scope = owner(identity);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw fault('BAD_REQUEST', '存储参数无效');
    if (method === 'storage.list') {
      const { after = '' } = params;
      if (typeof after !== 'string') throw fault('BAD_REQUEST', '分页标记无效');
      const rows = db.prepare('SELECT key FROM community_values WHERE owner=? AND key>? ORDER BY key LIMIT 101').all(scope, after);
      return { keys: rows.slice(0, 100).map((r) => r.key), next: rows.length > 100 ? rows[99].key : null };
    }
    const { key } = params;
    if (typeof key !== 'string' || !key.length || key.length > 128 || /[\x00-\x1f]/.test(key)) throw fault('BAD_REQUEST', '存储键无效');
    if (method === 'storage.get' || method === 'storage.read') {
      const row = db.prepare('SELECT value FROM community_values WHERE owner=? AND key=?').get(scope, key);
      return row ? JSON.parse(row.value) : null;
    }
    if (method === 'storage.remove') return db.prepare('DELETE FROM community_values WHERE owner=? AND key=?').run(scope, key).changes > 0;
    if (method !== 'storage.set' && method !== 'storage.mutate') throw fault('FORBIDDEN', '未开放的存储方法');
    const value = checkMessage(params.value);
    const bytes = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(value);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT OR REPLACE INTO community_values VALUES(?,?,?,?)').run(scope, key, value, bytes);
      const used = usage(identity);
      if (used > QUOTA) throw fault('QUOTA_EXCEEDED', '插件数据超过 5 MiB，请清理后重试');
      db.exec('COMMIT');
      return { used, warning: used >= 3 * 1024 * 1024 };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return {
    run, usage,
    exportData() {
      const rows = db.prepare('SELECT owner,key,value FROM community_values ORDER BY owner,key').all();
      const notifications = db.prepare('SELECT owner,item FROM community_notifications ORDER BY at DESC').all();
      const config = db.prepare('SELECT owner,value FROM community_options ORDER BY owner').all()
        .map(row => ({ owner: row.owner, config: JSON.parse(row.value).config || {}, dataVersion: JSON.parse(row.value).dataVersion ?? 1 }));
      return { rows, notifications, config };
    },
    importData({ rows, notifications, config }) {
      function identity(scope) {
        const [publisherId, id] = String(scope).split('/');
        if (owner({ publisherId, id }) !== scope) throw new Error('备份中的插件身份无效');
        return { publisherId, id };
      }
      db.exec('DELETE FROM community_values; DELETE FROM community_notifications; DELETE FROM community_logs;');
      const options = db.prepare('SELECT owner,value FROM community_options').all();
      for (const row of options) {
        this.saveOptions(identity(row.owner), { installed: !!JSON.parse(row.value).installed, enabled: false, search: false, config: {} });
      }
      for (const row of rows) run(identity(row.owner), 'storage.set', { key: row.key, value: JSON.parse(row.value) });
      for (const row of config) {
        const who = identity(row.owner);
        if (!row.config || typeof row.config !== 'object' || Array.isArray(row.config) ||
          Object.values(row.config).some(v => typeof v !== 'boolean')) throw new Error('插件配置格式无效');
        const installed = options.find(x => x.owner === row.owner);
        const dataVersion = row.dataVersion ?? 1;
        if (!Number.isSafeInteger(dataVersion) || dataVersion < 1 ||
            (installed && (JSON.parse(installed.value).dataVersion ?? 1) !== dataVersion)) throw new Error('社区数据版本不兼容');
        this.saveOptions(who, { dataVersion, installed: !!installed && !!JSON.parse(installed.value).installed,
          enabled: false, search: false, config: row.config });
      }
      for (const row of notifications) {
        const who = identity(row.owner);
        const item = JSON.parse(row.item);
        if (item.pluginId !== who.id || typeof item.id !== 'string' || typeof item.title !== 'string' ||
          typeof item.body !== 'string' || !Number.isFinite(Date.parse(item.at))) throw new Error('插件通知格式无效');
        this.notify(who, item);
      }
    },
    options(identity) {
      const row = db.prepare('SELECT value FROM community_options WHERE owner=?').get(owner(identity));
      return row ? JSON.parse(row.value) : { installed: true, enabled: false, search: false };
    },
    saveOptions(identity, options) {
      db.prepare('INSERT OR REPLACE INTO community_options VALUES(?,?)').run(owner(identity), JSON.stringify(options));
    },
    notify(identity, item) {
      db.prepare('INSERT OR REPLACE INTO community_notifications VALUES(?,?,?,?)').run(item.id, owner(identity), JSON.stringify(item), item.at);
      db.exec('DELETE FROM community_notifications WHERE id NOT IN (SELECT id FROM community_notifications ORDER BY at DESC LIMIT 200)');
    },
    notifications(identity) {
      return db.prepare('SELECT item FROM community_notifications WHERE owner=? ORDER BY at DESC').all(owner(identity)).map((r) => JSON.parse(r.item));
    },
    markRead(identity, id) {
      db.prepare("UPDATE community_notifications SET item=json_set(item,'$.read',json('true')) WHERE owner=? AND (id=? OR ? IS NULL)").run(owner(identity), id ?? null, id ?? null);
    },
    clear(identity) {
      db.prepare('DELETE FROM community_values WHERE owner=?').run(owner(identity));
      db.prepare('DELETE FROM community_logs WHERE owner=?').run(owner(identity));
    },
    log(identity, message) {
      if (typeof message !== 'string' || message.length > 400) throw fault('BAD_REQUEST', '日志内容无效');
      const scope = owner(identity);
      db.prepare('INSERT INTO community_logs(owner,message,at) VALUES(?,?,?)').run(scope, message, Date.now());
      db.prepare('DELETE FROM community_logs WHERE owner=? AND seq NOT IN (SELECT seq FROM community_logs WHERE owner=? ORDER BY seq DESC LIMIT 200)').run(scope, scope);
    },
    logs: (identity) => db.prepare('SELECT message,at FROM community_logs WHERE owner=? ORDER BY seq DESC LIMIT 20').all(owner(identity)),
    close: () => db.close(),
  };
}
