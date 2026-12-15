import { createHash, randomUUID } from 'node:crypto';
import { emailAddress, normalizeName, extractMail } from './mailExtractor.js';
import { companyDomains, sameBrandCandidate, sameCompanySpelling, canonicalCompanySpelling } from './mailIdentity.js';
import { recordUnassigned, findUnassigned } from './mailUnassigned.js';
import { mailFactsText } from './mailBody.js';
import { ensureEventFacts, saveEventFacts, backfillResponseDue, eventFacts, eventInMailWindow, updateMailEventTimes } from './mailEventFacts.js';
import { syncSharedSessions } from './mailShared.js';
import { ensureMailRecords, linkedRecordEvents, linkRecordEvent } from './mailRecords.js';

export class MailError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function createMailStore({ db, clock = () => new Date().toISOString() }) {
  ensureEventFacts(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_company_aliases(alias_key TEXT PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id));
    CREATE TABLE IF NOT EXISTS mail_position_aliases(company_id INTEGER NOT NULL, alias_key TEXT NOT NULL, canonical TEXT NOT NULL, PRIMARY KEY(company_id,alias_key));
    CREATE TABLE IF NOT EXISTS mail_applications(id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), position TEXT NOT NULL, position_key TEXT NOT NULL, batch TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_messages(id TEXT PRIMARY KEY, account TEXT NOT NULL, source TEXT NOT NULL, source_id TEXT NOT NULL, received_at TEXT NOT NULL, sender TEXT, subject TEXT, body TEXT, envelope TEXT, candidate TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, application_id INTEGER, user_confirmed INTEGER DEFAULT 0, historical INTEGER DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(account,source,source_id));
    CREATE TABLE IF NOT EXISTS mail_links(message_id TEXT NOT NULL REFERENCES mail_messages(id), event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, PRIMARY KEY(message_id,event_id));
    CREATE TABLE IF NOT EXISTS mail_interviews(event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, application_id INTEGER NOT NULL REFERENCES mail_applications(id), state TEXT NOT NULL, kind TEXT DEFAULT 'unknown', ordinal_scope TEXT DEFAULT 'process', declared_ordinal INTEGER, inferred_ordinal INTEGER, confirmed_ordinal INTEGER, confirmed_kind TEXT, first_received_at TEXT NOT NULL, reason TEXT);
    CREATE TABLE IF NOT EXISTS mail_identifiers(application_id INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, PRIMARY KEY(application_id,kind,value));
    CREATE TABLE IF NOT EXISTS mail_application_identifiers(account TEXT NOT NULL,source TEXT NOT NULL,issuer TEXT NOT NULL,kind TEXT NOT NULL,value TEXT NOT NULL,application_id INTEGER NOT NULL REFERENCES mail_applications(id),PRIMARY KEY(account,source,issuer,kind,value,application_id));
    CREATE TABLE IF NOT EXISTS mail_event_references(event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,kind TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(event_id,kind,value));
    CREATE TABLE IF NOT EXISTS mail_company_evidence(company_id INTEGER NOT NULL,position_key TEXT NOT NULL,kind TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(company_id,position_key,kind,value));
    CREATE TABLE IF NOT EXISTS mail_unassigned_events(event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,account TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_application_results(message_id TEXT PRIMARY KEY,application_id INTEGER NOT NULL,outcome TEXT NOT NULL,received_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_mail_app ON mail_interviews(application_id);
  `);
  ensureMailRecords(db);
  if (!db.prepare('PRAGMA table_info(mail_messages)').all().some((c) => c.name === 'company_id')) {
    const location = db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main')?.file;
    if (location && db.prepare('SELECT COUNT(*) AS n FROM mail_messages').get().n) db.prepare('VACUUM INTO ?').run(location + '.pre-company-inbox-' + randomUUID() + '.bak');
    db.exec('ALTER TABLE mail_messages ADD COLUMN company_id INTEGER');
  }
  const atomic = (fn) => {
    db.exec('SAVEPOINT mail_write');
    try { const result = fn(); syncSharedSessions(db); db.exec('RELEASE mail_write'); return result; }
    catch (e) { db.exec('ROLLBACK TO mail_write; RELEASE mail_write'); throw e; }
  };
  const pending = (id, reason) => { db.prepare("UPDATE mail_messages SET state='pending',reason=? WHERE id=?").run(reason, id); return { state: 'pending', reason }; };
  const fullLegal = /(?:有限责任公司|股份有限公司|有限公司)$/;
  const conflictsWithLegalName = (owner, name) => {
    const key = normalizeName(name);
    if (!fullLegal.test(key) || normalizeName(owner.name) === key) return false;
    const mapped = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(key);
    if (mapped?.company_id === owner.id) return false; // 保留已确认的精确别名，不重新推翻用户归属。
    const legalNames = [owner.name, ...db.prepare('SELECT alias_key FROM mail_company_aliases WHERE company_id=?').all(owner.id).map((row) => row.alias_key)];
    return legalNames.some((known) => fullLegal.test(normalizeName(known)) && normalizeName(known) !== key);
  };
  const compatibleCompany = (name, owner) => sameBrandCandidate(name, owner.company || owner.name)
    && !conflictsWithLegalName({ id: owner.company_id || owner.id, name: owner.company || owner.name }, name);
  const compatibleUnassigned = (row, candidate) => !row.company_id || !conflictsWithLegalName({ id: row.company_id, name: row.company }, candidate.company);
  const knownCompany = (name) => {
    const alias = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(normalizeName(name));
    if (alias) return db.prepare('SELECT * FROM companies WHERE id=?').get(alias.company_id);
    const matchesById = new Map(db.prepare('SELECT * FROM companies').all().filter((c) => sameCompanySpelling(c.name, name) && !conflictsWithLegalName(c, name)).map((c) => [c.id, c]));
    // 已确认别名也可出现普通“公司”后缀；不能只检查档案主名称，否则导入顺序会影响归属。
    // 不沿别名省略/替换完整法人后缀，避免把两个明确法人经短品牌串在一起。
    if (!fullLegal.test(normalizeName(name))) {
      for (const row of db.prepare('SELECT c.id,c.name,a.alias_key FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id').all()) {
        if (!fullLegal.test(row.alias_key) && sameCompanySpelling(row.alias_key, name)) matchesById.set(row.id, { id: row.id, name: row.name });
      }
    }
    const matches = [...matchesById.values()];
    if (matches.length > 1) throw new MailError('简称可能对应多个法人，请确认公司');
    if (matches.length === 1) { db.prepare('INSERT OR IGNORE INTO mail_company_aliases VALUES(?,?)').run(normalizeName(name), matches[0].id); return matches[0]; }
    return null;
  };
  function company(name) {
    const key = normalizeName(name);
    if (!key) throw new MailError('请填写公司名称');
    const mapped = knownCompany(name);
    if (mapped) return mapped;
    const known = db.prepare('SELECT * FROM companies').all().filter((row) => normalizeName(row.name) === key);
    if (known.length > 1) throw new MailError('公司名称存在冲突，请先合并别名');
    const row = known[0] || { id: Number(db.prepare("INSERT INTO companies(name,status,first_contact_at) VALUES(?,'applying',?)").run(String(name).trim(), clock()).lastInsertRowid), name: String(name).trim() };
    db.prepare('INSERT INTO mail_company_aliases VALUES(?,?)').run(key, row.id);
    return row;
  }
  function application(candidate) {
    const c = company(candidate.company);
    const alias = db.prepare('SELECT canonical FROM mail_position_aliases WHERE company_id=? AND alias_key=?').get(c.id, normalizeName(candidate.position));
    const position = alias?.canonical || String(candidate.position).trim();
    const batch = String(candidate.batch || '').trim();
    let rows = db.prepare('SELECT * FROM mail_applications WHERE company_id=? AND position_key=?').all(c.id, normalizeName(position));
    if (batch) rows = rows.filter((a) => a.batch === batch);
    if (candidate.application_id) {
      const explicit = rows.find((a) => a.id === Number(candidate.application_id));
      if (!explicit) throw new MailError('所选应聘流程与公司、岗位不一致');
      return { ...explicit, company: c.name };
    }
    if (rows.length > 1 && !candidate.new_application) throw new MailError('存在多个应聘流程，请选择招聘批次');
    const row = !candidate.new_application && rows[0];
    const id = row?.id || Number(db.prepare('INSERT INTO mail_applications(company_id,position,position_key,batch,created_at) VALUES(?,?,?,?,?)').run(c.id, position, normalizeName(position), batch, clock()).lastInsertRowid);
    return { ...(row || { id, company_id: c.id, position }), company: c.name };
  }
  function recompute(applicationId) {
    const rows = db.prepare(`SELECT i.*,e.start_time,e.status FROM mail_interviews i JOIN events e ON e.id=i.event_id
      WHERE i.application_id=? AND e.event_type='interview' ORDER BY COALESCE(e.start_time,i.first_received_at),i.first_received_at,e.id`).all(applicationId);
    let previous = null;
    for (const row of rows) {
      const anchored = row.confirmed_kind !== null ? row.confirmed_ordinal : row.declared_ordinal;
      const compatible = previous && (row.ordinal_scope || 'process') === previous.scope && (row.kind === previous.kind || previous.scope === 'process' && row.kind === 'unknown');
      const inferred = row.confirmed_kind === null && !anchored && previous?.ordinal && previous.status === 'completed' && row.state !== 'cancelled' && compatible ? previous.ordinal + 1 : null;
      db.prepare('UPDATE mail_interviews SET inferred_ordinal=?,reason=? WHERE event_id=?').run(inferred,
        anchored ? '已确认或原文明示' : inferred ? '依据上一场已完成面试推断，等待确认' : '起始轮次或前序阶段待确认', row.event_id);
      if (row.state !== 'cancelled') previous = { ordinal: anchored || inferred, status: row.status, kind: row.confirmed_kind || row.kind, scope: row.ordinal_scope || 'process' };
    }
  }
  function applySingle(id, candidate, { force = false, target_event_id, recordKey } = {}) {
    const message = db.prepare('SELECT * FROM mail_messages WHERE id=?').get(id);
    if (!message) throw new MailError('邮件不存在', 404);
    if (candidate.company != null && (typeof candidate.company !== 'string' || candidate.company.length > 200) || candidate.position != null && (typeof candidate.position !== 'string' || candidate.position.length > 300)) throw new MailError('公司或岗位格式无效');
    const statedAliases = (Array.isArray(candidate.company_aliases) ? candidate.company_aliases : []).filter((name) => typeof name === 'string' && Array.isArray(candidate.evidence) && candidate.evidence.some((e) => e.field === 'company_alias'
      && e.value === name && typeof e.quote === 'string' && mailFactsText(message.body).includes(e.quote)
      && normalizeName(e.quote).includes(normalizeName(candidate.company)) && normalizeName(e.quote).includes(normalizeName(name))));
    if (statedAliases.length) {
      const identities = new Set([candidate.company, ...statedAliases].map((name) => knownCompany(name)?.id).filter(Boolean));
      if (identities.size > 1) return pending(id, '原文明示的别名对应多个已有档案，请核对后合并');
      const c = identities.size ? db.prepare('SELECT * FROM companies WHERE id=?').get([...identities][0]) : company(candidate.company);
      if ([candidate.company, ...statedAliases].some((name) => conflictsWithLegalName(c, name))) return pending(id, '原文法人名称与既有别名归属不同，请核对后确认');
      for (const name of [candidate.company, ...statedAliases]) db.prepare('INSERT OR IGNORE INTO mail_company_aliases VALUES(?,?)').run(normalizeName(name), c.id);
    }
    if (candidate.company) {
      const identified = knownCompany(candidate.company);
      const pendingNames = db.prepare("SELECT candidate FROM mail_messages WHERE state='pending'").all().map((m) => JSON.parse(m.candidate).company).filter(Boolean);
      candidate = { ...candidate, company: identified?.name || canonicalCompanySpelling(candidate.company, pendingNames) };
    }
    const domains = companyDomains({ sender: message.sender, text: message.body });
    const portals = (candidate.identifiers || []).filter((i) => i.kind === 'company_portal' && /^[a-f0-9]{64}$/.test(i.value || ''))
      .map((i) => createHash('sha256').update(message.account + '\n' + message.source + '\n' + i.value).digest('hex'));
    if (candidate.company && candidate.position && !candidate.new_application) {
      const matches = new Set();
      for (const domain of domains) for (const evidence of db.prepare('SELECT company_id FROM mail_company_evidence WHERE position_key=? AND kind=\'domain\' AND value=?').all(normalizeName(candidate.position), domain)) {
        const owner = db.prepare('SELECT name FROM companies WHERE id=?').get(evidence.company_id);
        if (owner && compatibleCompany(candidate.company, { ...owner, id: evidence.company_id })) matches.add(evidence.company_id);
      }
      for (const portal of portals) for (const evidence of db.prepare("SELECT company_id FROM mail_company_evidence WHERE position_key=? AND kind='portal' AND value=?").all(normalizeName(candidate.position), portal)) {
        const owner = db.prepare('SELECT name FROM companies WHERE id=?').get(evidence.company_id);
        if (owner && compatibleCompany(candidate.company, { ...owner, id: evidence.company_id })) matches.add(evidence.company_id);
      }
      if (matches.size === 1) {
        const mapped = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(normalizeName(candidate.company));
        if (!mapped || mapped.company_id === [...matches][0]) db.prepare('INSERT OR IGNORE INTO mail_company_aliases VALUES(?,?)').run(normalizeName(candidate.company), [...matches][0]);
      }
    }
    const issuer = candidate.provider || emailAddress(message.sender).split('@')[1] || '';
    const references = (candidate.identifiers || []).filter((i) => ['application', 'requisition', 'booking', 'interview'].includes(i.kind) && i.value);
    const hints = new Set();
    if (issuer) for (const ref of references) for (const row of db.prepare('SELECT application_id FROM mail_application_identifiers WHERE account=? AND source=? AND issuer=? AND kind=? AND value=?').all(message.account, message.source, issuer, ref.kind, String(ref.value))) hints.add(row.application_id);
    const exactCompany = candidate.company && db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(normalizeName(candidate.company));
    if (!hints.size && exactCompany) for (const ref of references.filter((r) => r.kind === 'application')) {
      for (const row of db.prepare('SELECT i.application_id FROM mail_application_identifiers i JOIN mail_applications a ON a.id=i.application_id WHERE i.account=? AND i.source=? AND a.company_id=? AND i.kind=? AND i.value=?').all(message.account, message.source, exactCompany.company_id, ref.kind, String(ref.value))) hints.add(row.application_id);
    }
    if (hints.size > 1 && !candidate.application_id && !candidate.new_application) return pending(id, '来源编号对应多个流程，请确认归属');
    if (hints.size === 1 && !candidate.new_application && !candidate.application_id) {
      const prior = db.prepare('SELECT a.*,c.name AS company FROM mail_applications a JOIN companies c ON c.id=a.company_id WHERE a.id=?').get([...hints][0]);
      const companyAlias = candidate.company && db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(normalizeName(candidate.company));
      if (candidate.company && normalizeName(candidate.company) !== normalizeName(prior.company) && companyAlias?.company_id !== prior.company_id) return pending(id, '来源编号与公司名称不一致，请确认公司别名');
      if (candidate.position && normalizeName(candidate.position) !== prior.position_key) {
        const positionAlias = db.prepare('SELECT canonical FROM mail_position_aliases WHERE company_id=? AND alias_key=?').get(prior.company_id, normalizeName(candidate.position));
        if (normalizeName(positionAlias?.canonical) !== prior.position_key) return pending(id, '来源编号与岗位名称不一致，请确认岗位别名');
      }
      candidate = { ...candidate, company: prior.company, position: prior.position, application_id: prior.id };
    }
    if (candidate.company) {
      const key = normalizeName(candidate.company);
      const alias = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(key);
      let existing = alias ? db.prepare('SELECT a.*,c.name AS company FROM mail_applications a JOIN companies c ON c.id=a.company_id WHERE a.company_id=?').all(alias.company_id) : [];
      // 短品牌与法人名只能在同岗位、同一确切日程的交叉证据下关联，不按前缀直接合并集团子公司。
      if (!alias && candidate.position && candidate.starts_at) {
        const same = db.prepare('SELECT a.*,c.name AS company,e.start_time FROM mail_applications a JOIN companies c ON c.id=a.company_id JOIN mail_interviews i ON i.application_id=a.id JOIN events e ON e.id=i.event_id').all()
          .filter((a) => a.position_key === normalizeName(candidate.position) && Date.parse(a.start_time) === Date.parse(candidate.starts_at)
            && compatibleCompany(candidate.company, a)
            && domains.some((domain) => db.prepare("SELECT 1 FROM mail_company_evidence WHERE company_id=? AND position_key=? AND kind='domain' AND value=?").get(a.company_id, normalizeName(candidate.position), domain)));
        if (same.length === 1) { db.prepare('INSERT OR IGNORE INTO mail_company_aliases VALUES(?,?)').run(key, same[0].company_id); existing = [same[0]]; }
        if (!existing.length) {
          const corroborated = new Map();
          for (const row of db.prepare("SELECT candidate FROM mail_messages WHERE state='pending'").all()) {
            const earlier = JSON.parse(row.candidate);
            if (Date.parse(earlier.starts_at) !== Date.parse(candidate.starts_at) || !sameBrandCandidate(earlier.company, candidate.company) || !earlier.provider || earlier.provider !== candidate.provider) continue;
            for (const a of db.prepare('SELECT a.*,c.name AS company FROM mail_applications a JOIN companies c ON c.id=a.company_id JOIN mail_company_aliases x ON x.company_id=c.id WHERE x.alias_key=? AND a.position_key=?').all(normalizeName(earlier.company), normalizeName(candidate.position))) if (compatibleCompany(candidate.company, a)) corroborated.set(a.company_id, a);
          }
          if (corroborated.size === 1) { const a = [...corroborated.values()][0]; db.prepare('INSERT OR IGNORE INTO mail_company_aliases VALUES(?,?)').run(key, a.company_id); existing = [a]; }
        }
      }
      if (!candidate.position && existing.length && candidate.action === 'rsvp_request' && !candidate.new_application) {
        const matching = existing.filter((a) => db.prepare('SELECT e.*,d.check_in_at FROM mail_interviews i JOIN events e ON e.id=i.event_id LEFT JOIN mail_event_details d ON d.event_id=e.id WHERE i.application_id=?').all(a.id).some((e) => eventInMailWindow(e, candidate)));
        if (matching.length === 1) candidate = { ...candidate, company: matching[0].company, position: matching[0].position, application_id: matching[0].id };
      }
      if (!candidate.position && existing.length === 1 && !candidate.new_application && !candidate.application_id) {
        const slots = db.prepare('SELECT e.*,i.kind,i.first_received_at FROM events e JOIN mail_interviews i ON i.event_id=e.id WHERE i.application_id=?').all(existing[0].id);
        const exact = candidate.starts_at && slots.filter((e) => Date.parse(e.start_time) === Date.parse(candidate.starts_at));
        const following = slots.filter((e) => e.event_type === 'interview' && e.first_received_at >= message.received_at && Date.parse(e.first_received_at) - Date.parse(message.received_at) <= 3 * 86400000);
        const continuation = /恭喜.{0,10}通过(?:了)?(?:业务|技术|线上|初轮)?面试|接下来是.{0,12}测评|后续环节/.test(message.body) && slots.some((e) => e.start_time && Date.parse(e.start_time) < Date.parse(message.received_at) && Date.parse(message.received_at) - Date.parse(e.start_time) < 7 * 86400000);
        const offerAfterHr = candidate.event_type === 'offer' && slots.filter((e) => e.kind === 'hr' && e.start_time && Date.parse(e.start_time) < Date.parse(message.received_at)).length === 1;
        const meetingSlots = new Set();
        for (const ref of (candidate.identifiers || []).filter((r) => ['meeting', 'meeting_number'].includes(r.kind))) {
          for (const row of db.prepare('SELECT event_id FROM mail_event_references WHERE kind=? AND value=?').all(ref.kind, ref.value)) {
            const slot = slots.find((s) => s.id === row.event_id);
            if (slot?.start_time && Date.parse(slot.start_time) >= Date.parse(message.received_at) && Math.abs(Date.parse(slot.start_time) - Date.parse(candidate.starts_at)) < 7 * 86400000) meetingSlots.add(slot.id);
          }
        }
        if (exact?.length === 1 || meetingSlots.size === 1 || ['booking_request', 'booking_confirmation'].includes(candidate.action) && following.length === 1 || continuation || offerAfterHr) {
          candidate = { ...candidate, company: existing[0].company, position: existing[0].position, application_id: existing[0].id,
            context_reason: exact?.length ? '同流程确切日程' : following.length ? '唯一后续正式安排' : '明确流程延续' };
        }
      }
    }
    if (!candidate.company) return pending(id, '公司待确认');
    const identifiedCompany = db.prepare('SELECT a.company_id,c.name FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id WHERE a.alias_key=?').get(normalizeName(candidate.company));
    if (identifiedCompany) candidate = { ...candidate, company: identifiedCompany.name };
    if (candidate.round?.ordinal != null && (!Number.isInteger(candidate.round.ordinal) || candidate.round.ordinal < 1 || candidate.round.ordinal > 50)) return pending(id, '原文轮次格式待确认');
    if (!['booking_request', 'booking_confirmation', 'schedule', 'reminder', 'reschedule', 'cancel', 'application', 'result', 'referral', 'report', 'rsvp_request', 'preparation_request', 'attachment', 'notice'].includes(candidate.action)) return pending(id, '消息行为待确认');
    if (candidate.starts_at && !Number.isFinite(Date.parse(candidate.starts_at))) throw new MailError('时间格式无效');
    if (candidate.ends_at && !Number.isFinite(Date.parse(candidate.ends_at))) throw new MailError('截止时间格式无效');
    if (candidate.starts_at && candidate.ends_at && Date.parse(candidate.ends_at) < Date.parse(candidate.starts_at)) return pending(id, '结束时间早于开始时间，请确认');
    if (!candidate.position) return recordUnassigned({ db, id, message, candidate, companyId: identifiedCompany?.company_id, clock, recordKey, isCompanyCompatible: compatibleUnassigned });
    const app = application(candidate);
    for (const domain of domains) db.prepare('INSERT OR IGNORE INTO mail_company_evidence VALUES(?,?,\'domain\',?)').run(app.company_id, normalizeName(app.position), domain);
    for (const portal of portals) db.prepare("INSERT OR IGNORE INTO mail_company_evidence VALUES(?,?,'portal',?)").run(app.company_id, normalizeName(app.position), portal);
    if (issuer) for (const ref of references) db.prepare('INSERT OR IGNORE INTO mail_application_identifiers VALUES(?,?,?,?,?,?)').run(message.account, message.source, issuer, ref.kind, String(ref.value), app.id);
    db.prepare('UPDATE mail_messages SET application_id=?,company_id=? WHERE id=?').run(app.id, app.company_id, id);
    if (['referral', 'report', 'preparation_request', 'attachment', 'notice'].includes(candidate.action) || candidate.availability === 'on_demand') {
      db.prepare("UPDATE mail_messages SET state='resolved',reason='参考资料已关联，不新增日程' WHERE id=?").run(id);
      return { state: 'resolved', application_id: app.id };
    }
    if (candidate.action === 'application') { db.prepare("UPDATE mail_messages SET state='resolved',reason='投递回执' WHERE id=?").run(id); return { state: 'resolved', application_id: app.id }; }
    if (candidate.action === 'result' && candidate.event_type !== 'offer') {
      if (!['rejected', 'accepted'].includes(candidate.outcome)) return pending(id, '结果性质待确认');
      db.prepare('INSERT OR REPLACE INTO mail_application_results VALUES(?,?,?,?)').run(id, app.id, candidate.outcome, message.received_at);
      db.prepare("UPDATE mail_messages SET state='resolved',reason='应聘结果已归档，不新建面试' WHERE id=?").run(id);
      return { state: 'resolved', application_id: app.id };
    }
    let events = db.prepare('SELECT e.*,i.state AS mail_state,i.declared_ordinal,d.check_in_at FROM events e JOIN mail_interviews i ON e.id=i.event_id LEFT JOIN mail_event_details d ON d.event_id=e.id WHERE i.application_id=? AND e.event_type=?').all(app.id, candidate.event_type || 'interview');
    const linked = linkedRecordEvents(db, id, recordKey, normalizeName(candidate.position)).map((e) => ({ ...e, ...db.prepare('SELECT state AS mail_state,declared_ordinal FROM mail_interviews WHERE event_id=?').get(e.id) }));
    let target = linked[0] || findUnassigned({ db, message, candidate, companyId: app.company_id, isCompanyCompatible: compatibleUnassigned });
    if (target_event_id) {
      const explicit = events.find((e) => e.id === Number(target_event_id));
      if (!explicit) throw new MailError('目标面试不属于该应聘流程');
      if (target && target.id !== explicit.id && db.prepare('SELECT 1 FROM mail_unassigned_events WHERE event_id=?').get(target.id)) {
        if (target.user_overridden || target.time_overridden || target.time_verified || target.status === 'completed'
          || eventFacts(db, target.id)?.confirmed_kind != null) return pending(id, '待归属日程已有人工修改，请先核对并保留该日程');
        db.prepare('INSERT OR IGNORE INTO mail_links SELECT message_id,? FROM mail_links WHERE event_id=?').run(explicit.id, target.id);
        db.prepare('INSERT OR IGNORE INTO mail_event_references SELECT ?,kind,value FROM mail_event_references WHERE event_id=?').run(explicit.id, target.id);
        db.prepare('DELETE FROM events WHERE id=?').run(target.id);
      }
      target = explicit;
    }
    if (target && !target.mail_state && db.prepare('SELECT event_id FROM mail_unassigned_events WHERE event_id=?').get(target.id)) {
      const extra = eventFacts(db, target.id);
      db.prepare("INSERT INTO mail_interviews(event_id,application_id,state,kind,ordinal_scope,first_received_at,declared_ordinal,confirmed_ordinal,confirmed_kind) VALUES(?,?,'scheduled',?,?,?,?,?,?)").run(target.id, app.id,
        extra?.kind || candidate.round?.kind || 'unknown', extra?.ordinal_scope || 'process', message.received_at, extra?.declared_ordinal || null, extra?.confirmed_ordinal ?? null, extra?.confirmed_kind ?? null);
      db.prepare('UPDATE events SET company=?,company_id=?,position=? WHERE id=?').run(app.company, app.company_id, app.position, target.id);
      db.prepare('DELETE FROM mail_unassigned_events WHERE event_id=?').run(target.id);
    }
    const strong = (candidate.identifiers || []).filter((i) => ['booking', 'interview'].includes(i.kind) && i.value);
    const identified = new Set(strong.map((i) => db.prepare('SELECT event_id FROM mail_identifiers WHERE application_id=? AND kind=? AND value=?').get(app.id, i.kind, String(i.value))?.event_id).filter(Boolean));
    if (identified.size > 1) return pending(id, '来源编号指向不同面试');
    if (!target && identified.size) target = events.find((e) => identified.has(e.id));
    if (!target) {
      const candidates = new Set();
      for (const ref of (candidate.identifiers || []).filter((r) => ['meeting', 'meeting_number'].includes(r.kind))) {
        const matching = db.prepare('SELECT e.id FROM mail_event_references r JOIN events e ON e.id=r.event_id JOIN mail_interviews i ON i.event_id=e.id WHERE i.application_id=? AND r.kind=? AND r.value=?').all(app.id, ref.kind, ref.value);
        for (const match of matching) {
          const e = events.find((row) => row.id === match.id);
          if (e && !['completed', 'declined'].includes(e.status) && Math.abs(Date.parse(e.start_time) - Date.parse(candidate.starts_at)) < 7 * 86400000
            && (Date.parse(e.start_time) >= Date.parse(message.received_at) || ['reschedule', 'reminder'].includes(candidate.action))) candidates.add(e.id);
        }
      }
      if (candidates.size > 1) return pending(id, '会议引用指向多个安排');
      if (candidates.size === 1) target = events.find((e) => candidates.has(e.id));
    }
    if (!target) {
      const same = candidate.starts_at && events.filter((e) => Date.parse(e.start_time) === Date.parse(candidate.starts_at));
      if (same?.length === 1) target = same[0];
      else if (same?.length > 1) return pending(id, '同一时间有多场候选面试');
    }
    if (!target && (['booking_confirmation', 'schedule'].includes(candidate.action) || candidate.action === 'reminder' && candidate.starts_at)) {
      const bookings = events.filter((e) => e.mail_state === 'awaiting_booking');
      if (bookings.length === 1) target = bookings[0];
      else if (bookings.length > 1) return pending(id, '存在多个待预约面试');
    }
    if (!target && candidate.action === 'rsvp_request') {
      const following = events.filter((e) => eventInMailWindow(e, candidate));
      if (following.length === 1) target = following[0];
      else if (following.length > 1) return pending(id, '参与确认可能对应多场安排，请选择具体面试');
    }
    if (!target && candidate.action === 'reschedule' && candidate.previous_starts_at) {
      const old = events.filter((e) => Date.parse(e.start_time) === Date.parse(candidate.previous_starts_at));
      if (old.length === 1) target = old[0];
    }
    if (!target && ['booking_request', 'booking_confirmation'].includes(candidate.action)) {
      const following = events.filter((e) => { const i = db.prepare('SELECT first_received_at FROM mail_interviews WHERE event_id=?').get(e.id);
        const distance = Date.parse(i.first_received_at) - Date.parse(message.received_at);
        return distance >= 0 && distance <= 3 * 86400000 || !candidate.new_arrangement && e.mail_state === 'awaiting_booking' && Math.abs(distance) <= 3 * 86400000
          && (!e.declared_ordinal || !candidate.round?.ordinal || e.declared_ordinal === candidate.round.ordinal)
          || candidate.action === 'booking_confirmation' && !candidate.starts_at && !candidate.new_arrangement && Math.abs(distance) <= 3 * 86400000
          && e.mail_state === 'scheduled' && Date.parse(e.start_time) >= Date.parse(message.received_at) && Date.parse(e.start_time) - Date.parse(message.received_at) <= 7 * 86400000
          && (!e.declared_ordinal || !candidate.round?.ordinal || e.declared_ordinal === candidate.round.ordinal); });
      if (following.length === 1) target = following[0];
    }
    if (target && !force && candidate.round?.ordinal && target.declared_ordinal && candidate.round.ordinal !== target.declared_ordinal) return pending(id, '邮件轮次与关联面试冲突，请确认');
    if (!target && ['reschedule', 'cancel'].includes(candidate.action)) return pending(id, '请指定这封通知对应的面试');
    if (!target && candidate.action === 'reminder' && (!candidate.starts_at || !candidate.position)) return pending(id, '提醒缺少可记录的明确安排');
    if (!target && !force && (recordKey || !db.prepare('SELECT id FROM events WHERE message_id=?').get(message.source_id))) {
      const active = events.filter((e) => !['completed', 'declined'].includes(e.status) && e.mail_state !== 'cancelled');
      const ordinal = candidate.round?.ordinal;
      const independent = active.every((e) => e.start_time && Date.parse(e.start_time) < Date.parse(message.received_at))
        && (candidate.new_arrangement || candidate.action === 'booking_request' || candidate.action === 'reminder');
      if (active.length && !independent && (!ordinal || active.some((e) => !e.declared_ordinal || e.declared_ordinal === ordinal))) return pending(id, '尚有未完成安排，需确认是否新的一场');
    }
    if (!target && !force && !['booking_request', 'booking_confirmation'].includes(candidate.action) && !candidate.starts_at && !candidate.ends_at && !candidate.check_in_at && candidate.event_type !== 'offer') return pending(id, '面试具体安排尚未通知，已保留原文与参与确认要求');
    const incomingState = candidate.event_type === 'offer' ? 'received' : candidate.action === 'cancel' ? 'cancelled' : candidate.action === 'booking_request' || !candidate.starts_at && !candidate.ends_at && !candidate.check_in_at ? 'awaiting_booking' : 'scheduled';
    let canUpdate = true;
    if (!target) {
      // 兼容旧 JSON 导入身份；不会通过相似正文自动合并旧记录。
      target = !recordKey && db.prepare('SELECT * FROM events WHERE message_id=?').get(message.source_id);
      if (target && db.prepare('SELECT event_id FROM mail_interviews WHERE event_id=?').get(target.id)) return pending(id, '旧消息已归属其他流程');
      if (!target) {
        const result = db.prepare(`INSERT INTO events(message_id,company,position,event_type,start_time,end_time,status,raw_snippet,company_id,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'pending',?,?,?,?)`).run(recordKey ? `mail:${id}:${recordKey}:${normalizeName(candidate.position)}` : `mail:${id}`, app.company, app.position, candidate.event_type || 'interview', candidate.starts_at || null, candidate.ends_at || null, message.body, app.company_id, message.received_at, clock());
        target = db.prepare('SELECT * FROM events WHERE id=?').get(Number(result.lastInsertRowid));
      }
      db.prepare(`INSERT INTO mail_interviews(event_id,application_id,state,kind,ordinal_scope,declared_ordinal,first_received_at) VALUES(?,?,?,?,?,?,?)`)
        .run(target.id, app.id, incomingState, candidate.round?.kind || 'unknown', candidate.round?.ordinal_scope || 'process', candidate.round?.ordinal || null, message.received_at);
    } else {
      const latest = db.prepare('SELECT MAX(m.received_at) AS at FROM mail_links l JOIN mail_messages m ON m.id=l.message_id WHERE l.event_id=?').get(target.id).at;
      if (!latest || message.received_at >= latest) {
        if (target.status === 'completed' && candidate.action === 'cancel' && !force) return pending(id, '已完成的面试收到取消通知，请确认');
        if (target.mail_state === 'cancelled' && candidate.action !== 'cancel' && !force) return pending(id, '已取消安排收到新通知，请确认');
        if (!['booking_request', 'reminder', 'rsvp_request'].includes(candidate.action) || candidate.action === 'reminder' && target.mail_state === 'awaiting_booking') {
          updateMailEventTimes(db, target.id, candidate, id, message.received_at);
          db.prepare('UPDATE events SET updated_at=? WHERE id=?').run(clock(), target.id);
          db.prepare('UPDATE mail_interviews SET state=? WHERE event_id=?').run(incomingState === 'awaiting_booking' && (target.start_time || target.check_in_at) ? 'scheduled' : incomingState, target.id);
        }
        if (candidate.round?.ordinal) db.prepare('UPDATE mail_interviews SET declared_ordinal=COALESCE(declared_ordinal,?) WHERE event_id=?').run(candidate.round.ordinal, target.id);
        if (candidate.round?.kind && candidate.round.kind !== 'unknown') db.prepare("UPDATE mail_interviews SET kind=CASE WHEN kind='unknown' THEN ? ELSE kind END WHERE event_id=?").run(candidate.round.kind, target.id);
      } else canUpdate = false;
    }
    if (incomingState === 'cancelled' && canUpdate) db.prepare("UPDATE events SET status=CASE WHEN user_overridden=1 THEN status ELSE 'declined' END,updated_at=? WHERE id=?").run(clock(), target.id);
    if (candidate.round?.ordinal) db.prepare('UPDATE mail_interviews SET declared_ordinal=COALESCE(declared_ordinal,?) WHERE event_id=?').run(candidate.round.ordinal, target.id);
    if (candidate.round?.kind && candidate.round.kind !== 'unknown') db.prepare("UPDATE mail_interviews SET kind=? WHERE event_id=? AND kind='unknown' AND confirmed_kind IS NULL").run(candidate.round.kind, target.id);
    db.prepare('UPDATE mail_interviews SET first_received_at=MIN(first_received_at,?) WHERE event_id=?').run(message.received_at, target.id);
    linkRecordEvent(db, id, recordKey, target.id, normalizeName(candidate.position));
    if (canUpdate) saveEventFacts(db, target.id, candidate, message.received_at, id);
    else backfillResponseDue(db, target.id, candidate);
    for (const i of strong) db.prepare('INSERT OR IGNORE INTO mail_identifiers VALUES(?,?,?,?)').run(app.id, i.kind, String(i.value), target.id);
    for (const ref of (candidate.identifiers || []).filter((r) => ['meeting', 'meeting_number'].includes(r.kind))) db.prepare('INSERT OR IGNORE INTO mail_event_references VALUES(?,?,?)').run(target.id, ref.kind, ref.value);
    db.prepare("UPDATE mail_messages SET state='resolved',reason=NULL WHERE id=?").run(id);
    recompute(app.id);
    return { state: 'resolved', event_id: target.id, application_id: app.id };
  }
  function apply(id, candidate, options = {}) {
    if (!candidate.records) return applySingle(id, candidate, options);
    if (!Array.isArray(candidate.records) || !candidate.records.length || candidate.records.length > 12) throw new MailError('邮件安排数量无效');
    const keys = candidate.records.map((r) => r.record_key);
    if (keys.some((key) => typeof key !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(key)) || new Set(keys).size !== keys.length) throw new MailError('邮件安排标识无效');
    const results = [];
    for (const record of candidate.records) {
      const old = db.prepare('SELECT * FROM mail_records WHERE message_id=? AND record_key=?').get(id, record.record_key);
      if (old?.user_confirmed && options.recordKey !== record.record_key) { results.push({ state: old.state, reason: old.reason }); continue; }
      if (options.recordKey && options.recordKey !== record.record_key && old) { results.push({ state: old.state, reason: old.reason }); continue; }
      db.prepare(`INSERT INTO mail_records(message_id,record_key,candidate,state,company) VALUES(?,?,?,'pending',?)
        ON CONFLICT(message_id,record_key) DO UPDATE SET candidate=excluded.candidate,company=excluded.company`).run(id, record.record_key, JSON.stringify(record), record.company || null);
      const positions = record.positions || (record.position ? [record.position] : []);
      if (!Array.isArray(positions) || positions.length > 12 || positions.some((p) => typeof p !== 'string' || !p.trim()) || new Set(positions.map(normalizeName)).size !== positions.length) throw new MailError('邮件岗位集合无效');
      const slots = [];
      for (const position of positions.length ? positions : [null]) {
        const suppressed = db.prepare('SELECT 1 FROM mail_record_suppressions WHERE message_id=? AND record_key=? AND position_key=?').get(id, record.record_key, normalizeName(position));
        if (suppressed && !(options.recordKey === record.record_key && options.force)) { slots.push({ state: 'ignored' }); continue; }
        if (suppressed) db.prepare('DELETE FROM mail_record_suppressions WHERE message_id=? AND record_key=? AND position_key=?').run(id, record.record_key, normalizeName(position));
        let result;
        try { result = applySingle(id, { ...record, position }, { ...options, recordKey: record.record_key }); }
        catch (e) { if (!(e instanceof MailError)) throw e; result = pending(id, e.message); }
        slots.push(result);
        if (result.event_id) linkRecordEvent(db, id, record.record_key, result.event_id, normalizeName(position));
        if (result.application_id) db.prepare('INSERT OR IGNORE INTO mail_record_applications VALUES(?,?,?)').run(id, record.record_key, result.application_id);
      }
      const unresolved = slots.find((s) => s.state === 'pending');
      const owner = record.company && knownCompany(record.company);
      const state = unresolved ? 'pending' : slots.every((r) => r.state === 'ignored') ? 'ignored' : 'resolved', reason = unresolved?.reason || null;
      db.prepare('UPDATE mail_records SET state=?,reason=?,company=?,company_id=? WHERE message_id=? AND record_key=?').run(state, reason, owner?.name || record.company || null, owner?.id || null, id, record.record_key);
      results.push({ state, reason, event_ids: slots.map((r) => r.event_id).filter(Boolean) });
    }
    const unresolved = results.filter((r) => r.state === 'pending');
    const state = unresolved.length ? 'pending' : 'resolved', reason = unresolved.length ? `${unresolved.length}项安排待确认；已保留其余明确安排` : null;
    db.prepare('UPDATE mail_messages SET state=?,reason=?,application_id=NULL,company_id=NULL WHERE id=?').run(state, reason, id);
    return { state, reason, records: results, event_ids: results.flatMap((r) => r.event_ids || []) };
  }
  function ingest(message, { account = '', historical = false, excludeSelf = true, candidate, refresh = false } = {}) {
    const source = String(message.source || 'imap'), sourceId = String(message.source_id || message.message_id || '');
    const address = emailAddress(account);
    if (!sourceId || !address) throw new MailError('邮件来源标识或账号缺失');
    const id = createHash('sha256').update(JSON.stringify([address, source, sourceId])).digest('hex');
    const existing = db.prepare('SELECT * FROM mail_messages WHERE id=?').get(id);
    if (existing) {
      if (existing.state === 'self_sent_filtered' && !excludeSelf) return atomic(() => ({ ...apply(id, candidate || JSON.parse(existing.candidate)), id }));
      if (refresh && candidate && !existing.user_confirmed && existing.state === 'resolved' && db.prepare('SELECT 1 FROM mail_links WHERE message_id=?').get(id)) {
        return atomic(() => { db.prepare('UPDATE mail_messages SET candidate=? WHERE id=?').run(JSON.stringify(candidate), id); return { ...apply(id, candidate), id, updated: true }; });
      }
      return { state: 'duplicate', id };
    }
    const rfcSource = message.rfc_message_id && db.prepare("SELECT id FROM mail_messages WHERE account=? AND json_extract(envelope,'$.rfc_message_id')=?").get(address, message.rfc_message_id);
    if (rfcSource) return { state: 'duplicate', id: rfcSource.id };
    const when = Number.isFinite(Date.parse(message.received_at)) ? new Date(message.received_at).toISOString() : clock();
    const extracted = candidate || extractMail(message);
    const state = extracted.system_outbound ? 'system_outbound' : excludeSelf && emailAddress(message.sender) === address ? 'self_sent_filtered' : message.read_error ? 'pending' : extracted.relevant === false ? 'ignored' : 'pending';
    return atomic(() => {
      db.prepare('INSERT INTO mail_messages(id,account,source,source_id,received_at,sender,subject,body,envelope,candidate,state,historical,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, address, source, sourceId, when, message.sender || '', String(message.subject || '').slice(0, 1000), String(message.text || '').slice(0, 200000), JSON.stringify({ sent_at: message.sent_at, rfc_message_id: message.rfc_message_id, in_reply_to: message.in_reply_to, references: message.references, urls: message.urls, attachments: message.attachments, attachment_evidence: message.attachment_evidence, attachment_warnings: message.attachment_warnings }), JSON.stringify(extracted), state, historical ? 1 : 0, clock());
      if (state !== 'pending') return { state, id };
      if (message.read_error) return { ...pending(id, message.read_error), id };
      if (extracted.ambiguous && !extracted.records) return { ...pending(id, '邮件包含多个公司、岗位或面试安排，请逐场确认'), id };
      try { const result = apply(id, extracted); if (result.state === 'resolved') reconcilePending(id); return { ...result, id }; }
      catch (e) { if (e instanceof MailError) return { ...pending(id, e.message), id }; throw e; }
    });
  }
  function reconcilePending(excludeId) {
    for (let pass = 0; pass < 3; pass++) {
      let changed = 0;
      for (const row of db.prepare("SELECT * FROM mail_messages WHERE state='pending' AND user_confirmed=0 ORDER BY received_at LIMIT 500").all()) {
        if (row.id === excludeId) continue;
        try { const result = apply(row.id, JSON.parse(row.candidate)); if (result.state === 'resolved') changed++; }
        catch (error) { if (!(error instanceof MailError)) throw error; }
      }
      if (!changed) break;
    }
  }
  function confirmRound(eventId, { ordinal, kind = 'unknown', ordinal_scope = 'process' }) {
    if (ordinal !== null && (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 50)) throw new MailError('轮次应为 1—50 的整数，或留空');
    if (!['unknown', 'technical', 'business', 'hr'].includes(kind) || !['process', 'kind'].includes(ordinal_scope)) throw new MailError('面试类型无效');
    const row = db.prepare("SELECT i.* FROM mail_interviews i JOIN events e ON e.id=i.event_id WHERE i.event_id=? AND e.event_type='interview'").get(eventId);
    if (!row) {
      const partial = db.prepare("SELECT e.id FROM mail_unassigned_events u JOIN events e ON e.id=u.event_id WHERE e.id=? AND e.event_type='interview'").get(eventId);
      if (!partial) throw new MailError('邮件面试记录不存在', 404);
      db.prepare('UPDATE mail_event_details SET confirmed_ordinal=?,confirmed_kind=?,ordinal_scope=? WHERE event_id=?').run(ordinal, kind, ordinal_scope, eventId);
      return { ok: true, stage: kind === 'hr' ? 'hr' : ordinal === 1 ? 'first' : ordinal === 2 ? 'second' : ordinal ? 'other' : '' };
    }
    db.prepare('UPDATE mail_interviews SET confirmed_ordinal=?,confirmed_kind=?,ordinal_scope=? WHERE event_id=?').run(ordinal, kind, ordinal_scope, eventId);
    const stage = kind === 'hr' ? 'hr' : ordinal === 1 ? 'first' : ordinal === 2 ? 'second' : ordinal ? 'other' : '';
    recompute(row.application_id);
    return { ok: true, stage };
  }
  function state() {
    reconcilePending();
    syncSharedSessions(db);
    for (const a of db.prepare('SELECT id FROM mail_applications').all()) recompute(a.id);
    const knownCompanies = db.prepare('SELECT id,name FROM companies').all();
    const pendingNames = db.prepare("SELECT candidate FROM mail_messages WHERE state='pending'").all().map((m) => JSON.parse(m.candidate).company).filter(Boolean);
    const inbox = db.prepare("SELECT m.id,m.company_id,m.sender,m.subject,m.received_at,m.reason,m.candidate,m.state FROM mail_messages m WHERE m.state='pending'").all().map((m) => {
      const data = JSON.parse(m.candidate), matched = db.prepare('SELECT c.id,c.name FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id WHERE a.alias_key=?').get(normalizeName(data.company));
      const suggestions = !matched && data.company ? knownCompanies.filter((c) => sameBrandCandidate(c.name, data.company)).slice(0, 3) : [];
      return { ...m, company_id: matched?.id || m.company_id, company: matched?.name || canonicalCompanySpelling(data.company, pendingNames), candidate: data, company_suggestions: suggestions };
    }).filter((m) => m.company && !m.candidate.records);
    for (const row of db.prepare(`SELECT r.*,m.id,m.subject,m.sender,m.received_at FROM mail_records r JOIN mail_messages m ON m.id=r.message_id
      WHERE r.state='pending' AND m.state='pending'`).all()) {
      const data = JSON.parse(row.candidate);
      if (row.company) inbox.push({ ...row, candidate: data, company_suggestions: [] });
    }
    return { company_inbox: inbox, applications: db.prepare('SELECT a.*,c.name AS company,(SELECT r.outcome FROM mail_application_results r WHERE r.application_id=a.id ORDER BY r.received_at DESC LIMIT 1) AS latest_outcome FROM mail_applications a JOIN companies c ON c.id=a.company_id').all().map((a) => ({ ...a,
      sources: db.prepare("SELECT id,subject,received_at FROM mail_messages m WHERE application_id=? AND state='resolved' AND NOT EXISTS(SELECT 1 FROM mail_links l WHERE l.message_id=m.id) ORDER BY received_at").all(a.id) })),
      interviews: db.prepare('SELECT i.*,e.company,e.position,e.start_time,e.status FROM mail_interviews i JOIN events e ON e.id=i.event_id').all().map((i) => ({ ...i,
        sources: db.prepare('SELECT m.id,m.subject,m.received_at FROM mail_messages m JOIN mail_links l ON l.message_id=m.id WHERE l.event_id=? ORDER BY m.received_at').all(i.event_id),
        effective_ordinal: i.confirmed_kind !== null ? i.confirmed_ordinal : i.declared_ordinal || i.inferred_ordinal,
        effective_kind: i.confirmed_kind || i.kind, round_confirmed: i.confirmed_kind !== null })).concat(db.prepare('SELECT e.*,u.account,d.* FROM mail_unassigned_events u JOIN events e ON e.id=u.event_id JOIN mail_event_details d ON d.event_id=e.id').all().map((i) => ({ ...i,
          partial: true, application_id: null, state: i.status === 'declined' ? 'cancelled' : 'scheduled', effective_kind: i.confirmed_kind || i.kind,
          effective_ordinal: i.confirmed_kind != null ? i.confirmed_ordinal : i.declared_ordinal, round_confirmed: i.confirmed_kind != null,
          sources: db.prepare('SELECT m.id,m.subject,m.received_at FROM mail_messages m JOIN mail_links l ON l.message_id=m.id WHERE l.event_id=? ORDER BY m.received_at').all(i.event_id),
          reason: '岗位未注明，轮次与已知时间单独保留' }))),
      pending: db.prepare("SELECT id,subject,sender,received_at,reason,application_id,candidate FROM mail_messages WHERE state='pending' ORDER BY received_at DESC").all().map((m) => ({ ...m, candidate: JSON.parse(m.candidate) })) };
  }
  function alias({ company_id, alias, position, canonical_position }) {
    const c = db.prepare('SELECT id,name FROM companies WHERE id=?').get(Number(company_id));
    if (!c) throw new MailError('公司不存在', 404);
    if (position) {
      if (!String(canonical_position || '').trim()) throw new MailError('请填写标准岗位名');
      db.prepare('INSERT INTO mail_position_aliases VALUES(?,?,?) ON CONFLICT(company_id,alias_key) DO UPDATE SET canonical=excluded.canonical').run(c.id, normalizeName(position), String(canonical_position).trim());
    } else {
      if (!normalizeName(alias)) throw new MailError('请填写公司别名');
      const other = db.prepare('SELECT * FROM companies').all().find((r) => r.id !== c.id && normalizeName(r.name) === normalizeName(alias));
      if (other) {
        // 合并公司身份，不合并岗位流程和面试；原公司的人工备注仍留存于原档案。
        db.prepare('UPDATE events SET company_id=?,company=? WHERE company_id=? OR company=?').run(c.id, c.name, other.id, other.name);
        db.prepare('UPDATE mail_applications SET company_id=? WHERE company_id=?').run(c.id, other.id);
        db.prepare('UPDATE mail_company_aliases SET company_id=? WHERE company_id=?').run(c.id, other.id);
        db.prepare('UPDATE mail_messages SET company_id=? WHERE company_id=?').run(c.id, other.id);
        db.prepare('INSERT OR IGNORE INTO mail_company_evidence SELECT ?,position_key,kind,value FROM mail_company_evidence WHERE company_id=?').run(c.id, other.id);
        db.prepare('DELETE FROM mail_company_evidence WHERE company_id=?').run(other.id);
      }
      db.prepare('INSERT INTO mail_company_aliases VALUES(?,?) ON CONFLICT(alias_key) DO UPDATE SET company_id=excluded.company_id').run(normalizeName(alias), c.id);
    }
    return { ok: true };
  }
  function resolve(id, patch) {
    return atomic(() => {
      const row = db.prepare('SELECT * FROM mail_messages WHERE id=?').get(id);
      if (!row) throw new MailError('邮件不存在', 404);
      if (patch.ignore) {
        if (patch.record_key) {
          const record = db.prepare('SELECT * FROM mail_records WHERE message_id=? AND record_key=?').get(id, patch.record_key);
          if (!record) throw new MailError('邮件安排不存在', 404);
          db.prepare("UPDATE mail_records SET state='ignored',user_confirmed=1,reason='用户忽略此安排' WHERE message_id=? AND record_key=?").run(id, patch.record_key);
          for (const event of db.prepare('SELECT e.id FROM events e JOIN mail_record_events l ON l.event_id=e.id WHERE l.message_id=? AND l.record_key=?').all(id, patch.record_key)) {
            const other = db.prepare("SELECT 1 FROM mail_links l JOIN mail_messages m ON m.id=l.message_id WHERE l.event_id=? AND l.message_id!=? AND m.state!='ignored'").get(event.id, id);
            const sibling = db.prepare(`SELECT 1 FROM mail_record_events l JOIN mail_records r USING(message_id,record_key)
              WHERE l.event_id=? AND l.message_id=? AND r.state!='ignored' LIMIT 1`).get(event.id, id);
            if (!other && !sibling) db.prepare("UPDATE events SET status='declined' WHERE id=? AND user_overridden=0").run(event.id);
          }
          const pendingRecord = db.prepare("SELECT 1 FROM mail_records WHERE message_id=? AND state='pending'").get(id);
          db.prepare('UPDATE mail_messages SET state=?,reason=? WHERE id=?').run(pendingRecord ? 'pending' : 'resolved', pendingRecord ? '其余安排仍待确认' : null, id);
          return { ok: true, state: pendingRecord ? 'pending' : 'resolved', reason: pendingRecord ? '其余安排仍待确认' : null };
        }
        db.prepare("UPDATE mail_messages SET state='ignored',reason='用户忽略' WHERE id=?").run(id);
        for (const e of db.prepare('SELECT u.event_id FROM mail_unassigned_events u JOIN mail_links l ON l.event_id=u.event_id WHERE l.message_id=?').all(id)) {
          const active = db.prepare("SELECT 1 FROM mail_links l JOIN mail_messages m ON m.id=l.message_id WHERE l.event_id=? AND m.state!='ignored' LIMIT 1").get(e.event_id);
          if (!active) db.prepare("UPDATE events SET status='declined',updated_at=? WHERE id=? AND user_overridden=0").run(clock(), e.event_id);
        }
        return { ok: true };
      }
      const original = JSON.parse(row.candidate);
      if (original.records) {
        const record = original.records.find((r) => r.record_key === patch.record_key);
        if (!record) throw new MailError('请选择要确认的具体安排');
        const { record_key, ...fields } = patch;
        if (record.positions?.length > 1 && fields.position && !fields.positions) throw new MailError('这项安排关联多个岗位，请保留岗位集合或分别核对');
        Object.assign(record, fields);
        if (record.positions?.length && fields.position && record.positions.length === 1) record.positions = [fields.position];
        db.prepare('UPDATE mail_messages SET candidate=? WHERE id=?').run(JSON.stringify(original), id);
        const result = apply(id, original, { force: !!patch.new_event || !!patch.target_event_id, target_event_id: patch.target_event_id, recordKey: record.record_key });
        db.prepare('UPDATE mail_records SET user_confirmed=1 WHERE message_id=? AND record_key=?').run(id, record.record_key);
        return result;
      }
      const candidate = { ...original, ...patch };
      db.prepare('UPDATE mail_messages SET candidate=?,user_confirmed=1 WHERE id=?').run(JSON.stringify(candidate), id);
      return apply(id, candidate, { force: !!patch.new_event || !!patch.target_event_id, target_event_id: patch.target_event_id });
    });
  }
  return { ingest, resolve, alias: (input) => atomic(() => alias(input)), confirmRound, state, recompute,
    message: (id) => db.prepare('SELECT * FROM mail_messages WHERE id=?').get(id),
    newId: () => randomUUID() };
}
