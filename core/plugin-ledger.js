import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { validId, parseGrant } from './contract.js';

export function openPluginLedger(directory) {
  const db = new DatabaseSync(path.join(directory, 'plugins.db'));
  try { db.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS installs(id TEXT PRIMARY KEY, current TEXT NOT NULL, previous TEXT);
    CREATE TABLE IF NOT EXISTS releases(id TEXT, version TEXT, digest TEXT NOT NULL, PRIMARY KEY(id, version));
    CREATE TABLE IF NOT EXISTS approvals(id TEXT, request TEXT, details TEXT NOT NULL, revoked INTEGER DEFAULT 0,
      PRIMARY KEY(id,request));
    CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, caller TEXT, request TEXT, result TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS signed_cache(channel TEXT PRIMARY KEY, envelope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS install_proofs(digest TEXT PRIMARY KEY, envelope TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS publisher_history(id TEXT PRIMARY KEY, publisher TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS removed(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS catalogs(channel TEXT PRIMARY KEY, sequence INTEGER, digest TEXT);
  `); } catch (error) { db.close(); throw error; }
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function audit(id, request, result) {
    db.prepare('INSERT INTO audit(caller,request,result,at) VALUES(?,?,?,?)').run(id, request, result, Date.now());
    db.exec('DELETE FROM audit WHERE seq <= (SELECT max(seq)-200 FROM audit)');
  }
  function current(id) {
    const row = db.prepare('SELECT current FROM installs WHERE id=?').get(id);
    return row ? JSON.parse(row.current) : null;
  }
  function revoke(id, request) {
    const change = db.prepare('UPDATE approvals SET revoked=1 WHERE id=? AND request=? AND revoked=0').run(id, request);
    if (change.changes) audit(id, request, 'REVOKED');
    return !!change.changes;
  }
  function invalidate(id) {
    db.prepare('UPDATE approvals SET revoked=1 WHERE id=? OR request LIKE ?').run(id, '%:' + id + '/%');
  }
  return {
    current, audit,
    installed() {
      return db.prepare('SELECT current FROM installs').all().map((row) => JSON.parse(row.current))
        .filter((item) => validId(item.id) && /^[a-f0-9]{64}$/.test(item.treeHash));
    },
    cached: channel => JSON.parse(db.prepare('SELECT envelope FROM signed_cache WHERE channel=?').get(channel)?.envelope ?? 'null'),
    proof: digest => JSON.parse(db.prepare('SELECT envelope FROM install_proofs WHERE digest=?').get(digest)?.envelope ?? 'null'),
    publisher: id => db.prepare('SELECT publisher FROM publisher_history WHERE id=?').get(id)?.publisher,
    removed: id => !!db.prepare('SELECT 1 FROM removed WHERE id=?').get(id),
    previous: id => JSON.parse(db.prepare('SELECT previous FROM installs WHERE id=?').get(id)?.previous ?? 'null'),
    acceptIndex(channel, sequence, digest, envelope) {
      atomic(() => {
        const prior = db.prepare('SELECT * FROM catalogs WHERE channel=?').get(channel);
        if (prior && (sequence < prior.sequence || (sequence === prior.sequence && digest !== prior.digest))) throw new Error('索引序号回退或内容冲突');
        db.prepare('INSERT OR REPLACE INTO catalogs VALUES(?,?,?)').run(channel, sequence, digest);
        if (envelope) db.prepare('INSERT OR REPLACE INTO signed_cache VALUES(?,?)').run(channel, JSON.stringify(envelope));
      });
    },
    // 只有完整目录通过检查后才提交指针。退出或事务回滚时旧版本从未被替换。
    commit(item, expectedDigest, approvals, envelope) {
      atomic(() => {
        const before = current(item.id);
        if ((before?.sha256 ?? null) !== expectedDigest) throw new Error('已安装版本发生变化，请重试');
        const known = db.prepare('SELECT digest FROM releases WHERE id=? AND version=?').get(item.id, item.version);
        if (known && known.digest !== item.sha256) throw new Error('同一版本内容不一致');
        db.prepare('INSERT OR IGNORE INTO releases VALUES(?,?,?)').run(item.id, item.version, item.sha256);
        if (before && before.publisherId !== item.publisherId) throw new Error('发布者已变更，请先卸载并隔离旧数据');
        const publisher = db.prepare('SELECT publisher FROM publisher_history WHERE id=?').get(item.id)?.publisher;
        if (publisher && publisher !== item.publisherId && item.transferredFrom !== publisher) throw new Error('缺少原发布者转让标记');
        db.prepare('INSERT OR REPLACE INTO publisher_history VALUES(?,?)').run(item.id, item.publisherId);
        db.prepare('INSERT OR REPLACE INTO installs VALUES(?,?,?)').run(item.id, JSON.stringify(item), before ? JSON.stringify(before) : null);
        if (envelope) db.prepare('INSERT OR REPLACE INTO install_proofs VALUES(?,?)').run(item.sha256, JSON.stringify(envelope));
        db.prepare('DELETE FROM removed WHERE id=?').run(item.id);
        const revoked = new Set(db.prepare('SELECT request FROM approvals WHERE id=? AND revoked=1').all(item.id).map((r) => r.request));
        db.prepare('DELETE FROM approvals WHERE id=? AND revoked=0').run(item.id);
        for (const { request, ...details } of approvals) {
          if (before && revoked.has(request)) continue;
          db.prepare('INSERT OR REPLACE INTO approvals VALUES(?,?,?,0)').run(item.id, request, JSON.stringify({
            ...details, publisherId: item.publisherId, version: item.version, sha256: item.sha256,
            treeHash: item.treeHash, keyId: item.keyId ?? null, approvedAt: Date.now(),
          }));
        }
        audit(item.id, item.version, 'INSTALLED');
      });
    },
    rollback(id) {
      return atomic(() => {
        const row = db.prepare('SELECT previous FROM installs WHERE id=?').get(id);
        if (!row?.previous) throw new Error('没有可回退版本');
        db.prepare('UPDATE installs SET current=previous,previous=NULL WHERE id=?').run(id);
        invalidate(id);
        audit(id, '', 'ROLLED_BACK');
        return current(id);
      });
    },
    uninstall(id) {
      atomic(() => {
        invalidate(id);
        db.prepare('DELETE FROM installs WHERE id=?').run(id);
        db.prepare('INSERT OR IGNORE INTO removed VALUES(?)').run(id);
        audit(id, '', 'UNINSTALLED');
      });
    },
    revoke: (id, request) => atomic(() => revoke(id, request)),
    revokeAll() {
      atomic(() => {
        db.exec('UPDATE approvals SET revoked=1');
        audit('host', '', 'RESET');
      });
    },
    list(id) {
      return db.prepare('SELECT request,details FROM approvals WHERE id=? AND revoked=0 ORDER BY request').all(id)
        .map(({ request, details }) => ({ request, ...JSON.parse(details) }));
    },
    history: (id) => db.prepare('SELECT * FROM audit WHERE caller=? ORDER BY seq DESC').all(id),
    authorize(caller, request, provider, recordAudit = true) {
      const approval = db.prepare('SELECT details FROM approvals WHERE id=? AND request=? AND revoked=0').get(caller.id, request);
      const record = approval && JSON.parse(approval.details);
      const grant = parseGrant(request);
      const target = grant && provider?.manifest?.exports?.[grant.exportName];
      const allowed = record && caller.enabled && record.version === caller.version && record.treeHash === caller.treeHash && record.publisherId === caller.publisherId && record.sha256 === caller.sha256
        && current(caller.id)?.sha256 === caller.sha256
        && (!grant || (provider?.enabled && provider.id === grant.providerId && record.providerId === provider.id
          && provider.publisherId === record.providerPublisher && target?.kind === 'query'
          && target.command === record.command && target.description === record.description));
      if (recordAudit) audit(caller.id, request, allowed ? 'ALLOWED' : 'FORBIDDEN');
      if (!allowed) throw Object.assign(new Error('授权不存在或已失效'), { code: 'FORBIDDEN' });
      return grant ? record.fields.filter((key) => target.fields.includes(key)) : true;
    },
    close: () => db.close(),
  };
}
