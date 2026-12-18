/**
 * 插件数据 → 客户端库的单向镜像。
 *
 * 客户端里有两套存储：插件把自己那份数据库序列化在 state.json（邮件插件用它跑同步、抽事件），
 * 看板读的是 workbench.db。两套不同步时，看板就会显示旧快照——用户明明刚同步过邮箱，
 * 页面上还是几周前的数据。这里把插件库里的邮件域记录并进 workbench.db，按来源幂等更新：
 *
 *   - 公司按名字对齐，招聘按 (公司, 岗位键) 对齐，邮件按 source_id 对齐，安排按 message_id 对齐；
 *   - 插件自增 id 与客户端库 id 不是一套，导入时统一重新分配，并把引用一起改写到新 id；
 *   - 只导入 pending / resolved 的邮件：被过滤掉的噪音（促销、自己发的）不进看板；
 *   - 仅更新已映射的安排，保留没有同步过的手工覆盖。
 *
 * 返回 { changed, inserted }，changed 表示这次真的写入了新记录。
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAIL_STATES = new Set(['pending', 'resolved']);

export function mirrorMailPlugin({ databaseFile, state, now = new Date().toISOString(), log = () => {} }) {
  const data = state?.plugins?.['mail-workflow']?.data;
  const tables = data?.database?.tables;
  if (!tables || !Array.isArray(tables.mail_messages)) return { skipped: true, changed: false };

  const insert = (db, table, row, { keepId = false } = {}) => {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name);
    const keys = Object.keys(row).filter((key) => (keepId || key !== 'id') && columns.includes(key));
    if (!keys.length) return null;
    const sql = `INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(',')}) VALUES (${keys.map(() => '?').join(',')})`;
    try { return Number(db.prepare(sql).run(...keys.map((key) => row[key])).lastInsertRowid); }
    catch (error) {
      const detail = JSON.stringify({ ...row, body: undefined, raw_snippet: undefined, envelope: undefined, candidate: undefined }).slice(0, 400);
      throw new Error(`${table} 写入失败：${error.message} · ${detail}`);
    }
  };

  const db = new DatabaseSync(databaseFile);
  const inserted = { companies: 0, applications: 0, messages: 0, events: 0, details: 0, interviews: 0, references: 0, links: 0, aliases: 0, evidence: 0 };
  try {
    db.exec('BEGIN IMMEDIATE');
    const companyIds = new Map();
    const findCompany = db.prepare('SELECT id FROM companies WHERE name = ?');
    for (const company of tables.companies || []) {
      if (!company?.name) continue;
      const found = findCompany.get(company.name);
      if (found) { companyIds.set(company.id, found.id); continue; }
      const id = insert(db, 'companies', {
        name: company.name, status: company.status || 'applying', first_contact_at: company.first_contact_at || now,
        latest_stage: company.latest_stage ?? null, notes: company.notes ?? null
      });
      if (id) { companyIds.set(company.id, id); inserted.companies += 1; }
    }

    const applicationIds = new Map();
    const findApplication = db.prepare('SELECT id FROM mail_applications WHERE company_id = ? AND position_key = ? AND COALESCE(batch,\'\') = ?');
    for (const application of tables.mail_applications || []) {
      const companyId = companyIds.get(application.company_id);
      if (!companyId) continue;
      const key = application.position_key || application.position || '';
      const found = findApplication.get(companyId, key, application.batch || '');
      if (found) { applicationIds.set(application.id, found.id); continue; }
      const id = insert(db, 'mail_applications', {
        company_id: companyId, position: application.position ?? null, position_key: key,
        batch: application.batch ?? '', created_at: application.created_at || now
      });
      if (id) { applicationIds.set(application.id, id); inserted.applications += 1; }
    }

    const messageIds = new Map();
    const findMessage = db.prepare('SELECT id, source_id FROM mail_messages WHERE source_id = ? AND account IS ? AND source IS ?');
    for (const message of tables.mail_messages) {
      if (!MAIL_STATES.has(message.state)) continue;
      const sourceId = message.source_id || message.id;
      if (!sourceId) continue;
      const found = findMessage.get(sourceId, message.account ?? null, message.source ?? null);
      if (found) { messageIds.set(message.id, found.id); continue; }
      let key = String(message.id || sourceId).replace(/^mail:/, '');
      if (db.prepare('SELECT 1 FROM mail_messages WHERE id=?').get(key)) key = 'plugin:' + createHash('sha256').update(JSON.stringify([message.account,message.source,sourceId])).digest('hex');
      messageIds.set(message.id, null);
      const id = insert(db, 'mail_messages', {
        ...message,
        // 客户端库的邮件主键是文本（web 侧用正文指纹）；插件侧是自增数字 + source_id，这里沿用插件给的指纹。
        id: key,
        source_id: sourceId,
        application_id: applicationIds.get(message.application_id) ?? null,
        company_id: companyIds.get(message.company_id) ?? null
      }, { keepId: true });
      if (id) { messageIds.set(message.id, key); inserted.messages += 1; }
    }

    const eventIds = new Map();
    db.exec('CREATE TABLE IF NOT EXISTS synced_events(message_id TEXT PRIMARY KEY, local_id INTEGER UNIQUE, plugin_id INTEGER, stamp TEXT)');
    const findEvent = db.prepare('SELECT * FROM events WHERE message_id = ?');
    const fingerprint = row => JSON.stringify([row.start_time,row.end_time,row.status,row.time_verified,row.time_overridden,row.user_overridden]);
    const remember = (event, id) => db.prepare('INSERT OR REPLACE INTO synced_events VALUES(?,?,?,?)').run(event.message_id,id,event.id,fingerprint(findEvent.get(event.message_id)));
    const ids = new Set((tables.events || []).map(row => row.message_id));
    const tracked = db.prepare('SELECT * FROM synced_events WHERE message_id=?');
    for (const key of data.removedEvents || []) {
      if (ids.has(key)) continue;
      const old = tracked.get(key);
      const local = findEvent.get(key);
      if (!old || local?.id !== old.local_id || fingerprint(local) !== old.stamp) continue;
      db.prepare('DELETE FROM events WHERE id=?').run(local.id);
      db.prepare('DELETE FROM reminders_log WHERE event_id=?').run(local.id);
      db.prepare('DELETE FROM synced_events WHERE message_id=?').run(key);
      inserted.removed = (inserted.removed || 0) + 1;
    }
    const updated = new Set();
    for (const event of tables.events || []) {
      if (!event?.message_id) continue;
      const found = findEvent.get(event.message_id);
      if (found) {
        eventIds.set(event.id, found.id);
        const old = tracked.get(event.message_id);
        if (old ? old.local_id !== found.id || old.stamp !== fingerprint(found) : (found.user_overridden || found.time_overridden) && fingerprint(event) !== fingerprint(found)) continue;
        if (event.company !== found.company || event.event_type !== found.event_type) continue;
        if (fingerprint(event) !== fingerprint(found)) {
          db.prepare('UPDATE events SET start_time=?,end_time=?,status=?,time_verified=?,time_overridden=?,user_overridden=?,updated_at=? WHERE id=?')
            .run(event.start_time ?? null,event.end_time ?? null,event.status,event.time_verified || 0,event.time_overridden || 0,event.user_overridden || 0,event.updated_at || now,found.id);
          inserted.updated = (inserted.updated || 0) + 1;
        }
        updated.add(found.id);
        remember(event,found.id);
        continue;
      }
      const id = insert(db, 'events', {
        ...event,
        company_id: companyIds.get(event.company_id) ?? null
      });
      if (id) { remember(event,id); eventIds.set(event.id, id); inserted.events += 1; }
    }

    const seed = (table, rows, keyOf, counter) => {
      for (const row of rows || []) {
        const mapped = { ...row };
        if (row.event_id !== undefined) {
          mapped.event_id = eventIds.get(row.event_id);
          if (!mapped.event_id) continue;
        }
        if (row.application_id !== undefined) mapped.application_id = applicationIds.get(row.application_id) ?? null;
        if (row.company_id !== undefined) mapped.company_id = companyIds.get(row.company_id) ?? null;
        const where = keyOf.map((key) => `${key} IS ?`).join(' AND ');
        const exists = db.prepare(`SELECT 1 AS ok FROM "${table}" WHERE ${where}`).get(...keyOf.map((key) => mapped[key] ?? null));
        if (exists) {
          if (table === 'mail_event_details' && updated.has(mapped.event_id)) {
            const a = mapped.check_in_at ?? null, b = mapped.check_in_closes_at ?? null;
            inserted.details += db.prepare('UPDATE mail_event_details SET check_in_at=?,check_in_closes_at=? WHERE event_id=? AND (check_in_at IS NOT ? OR check_in_closes_at IS NOT ?)').run(a,b,mapped.event_id,a,b).changes;
          }
          continue;
        }
        if (insert(db, table, mapped)) inserted[counter] += 1;
      }
    };
    seed('mail_event_details', tables.mail_event_details, ['event_id'], 'details');
    seed('mail_interviews', tables.mail_interviews, ['event_id', 'application_id'], 'interviews');
    seed('mail_event_references', tables.mail_event_references, ['event_id', 'kind', 'value'], 'references');
    // mail_links 的 message_id 指向插件侧的原始邮件号，客户端库按 source_id 存，跨库对不上；
    // 安排本身已经带 message_id，这层关联不导也不会丢信息。
    seed('mail_company_aliases', tables.mail_company_aliases, ['alias_key'], 'aliases');
    seed('mail_company_evidence', tables.mail_company_evidence, ['company_id', 'position_key', 'kind', 'value'], 'evidence');

    db.exec('COMMIT');
    const changed = Object.values(inserted).some((count) => count > 0);
    if (changed) log(`插件数据并入客户端库：${JSON.stringify(inserted)}`);
    return { changed, inserted };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 事务已结束时忽略 */ }
    log(`插件数据并入失败：${error.message}`);
    return { changed: false, error: error.message };
  } finally {
    try { db.close(); } catch { /* 已关闭时忽略 */ }
  }
}

/** 邮件域在插件侧的变化指纹：包含原地改期、签到与删除，用来跳过没变化的重复镜像。 */
export function mailPluginSignature(state) {
  const tables = state?.plugins?.['mail-workflow']?.data?.database?.tables;
  if (!tables) return '';
  return createHash('sha256').update(JSON.stringify([tables.events,tables.mail_event_details,tables.companies,tables.mail_applications,
    tables.mail_messages?.map(m => [m.id,m.state,m.source_id,m.account]),state.plugins['mail-workflow'].data.removedEvents])).digest('hex');
}
