import { sameCompanySpelling } from './mailIdentity.js';
import { saveEventFacts, backfillResponseDue, eventInMailWindow, updateMailEventTimes } from './mailEventFacts.js';
import { linkedRecordEvents, linkRecordEvent } from './mailRecords.js';

export function findUnassigned({ db, message, candidate, companyId, isCompanyCompatible = () => true }) {
  const matches = new Set();
  if (candidate.action === 'rsvp_request') {
    for (const row of db.prepare('SELECT e.*,d.check_in_at,d.declared_ordinal FROM events e JOIN mail_unassigned_events u ON u.event_id=e.id LEFT JOIN mail_event_details d ON d.event_id=e.id WHERE u.account=? AND e.event_type=?').all(message.account, candidate.event_type)) {
      if (isCompanyCompatible(row, candidate) && sameCompanySpelling(row.company, candidate.company) && eventInMailWindow(row, candidate)
        && (!row.declared_ordinal || !candidate.round?.ordinal || row.declared_ordinal === candidate.round.ordinal)) matches.add(row.id);
    }
  }
  if (['interview', 'assessment', 'written_test'].includes(candidate.event_type) && candidate.starts_at) {
    for (const row of db.prepare('SELECT e.*,d.kind,d.declared_ordinal FROM events e JOIN mail_unassigned_events u ON u.event_id=e.id LEFT JOIN mail_event_details d ON d.event_id=e.id WHERE u.account=? AND e.event_type=?').all(message.account, candidate.event_type)) {
      if (!isCompanyCompatible(row, candidate) || !sameCompanySpelling(row.company, candidate.company) || Date.parse(row.start_time) !== Date.parse(candidate.starts_at)
        || row.end_time && candidate.ends_at && Date.parse(row.end_time) !== Date.parse(candidate.ends_at)) continue;
      if (row.declared_ordinal && candidate.round?.ordinal && row.declared_ordinal !== candidate.round.ordinal
        || row.kind && row.kind !== 'unknown' && candidate.round?.kind && candidate.round.kind !== 'unknown' && row.kind !== candidate.round.kind) continue;
      const incomingTitle = candidate.identifiers?.find((r) => r.kind === 'assessment_title')?.value;
      const titles = db.prepare("SELECT value FROM mail_event_references WHERE event_id=? AND kind='assessment_title'").all(row.id);
      if (!incomingTitle || !titles.length || titles.some((r) => r.value === incomingTitle)) matches.add(row.id);
    }
  }
  for (const ref of (candidate.identifiers || []).filter((r) => ['booking', 'interview', 'meeting', 'meeting_number', 'assessment_title', 'shared_assessment'].includes(r.kind))) {
    for (const row of db.prepare(`SELECT e.* FROM mail_event_references r JOIN events e ON e.id=r.event_id
      JOIN mail_unassigned_events u ON u.event_id=e.id WHERE u.account=? AND (e.company=? OR e.company_id=?) AND e.event_type=? AND r.kind=? AND r.value=?`).all(message.account, candidate.company, companyId || -1, candidate.event_type, ref.kind, ref.value)) {
      const exact = candidate.starts_at && Date.parse(row.start_time) === Date.parse(candidate.starts_at);
      const strong = ['booking', 'interview'].includes(ref.kind) || ref.kind === 'shared_assessment' && ['assessment', 'written_test'].includes(candidate.event_type)
        && /多(?:个职位|份测评)[\s\S]{0,40}(?:不需要重复作答|完成一份即可)/.test(message.body);
      const revision = ['reschedule', 'cancel'].includes(candidate.action) && Date.parse(row.start_time) >= Date.parse(message.received_at);
      if (isCompanyCompatible(row, candidate) && (exact || strong || revision)) matches.add(row.id);
    }
  }
  return matches.size === 1 ? db.prepare('SELECT * FROM events WHERE id=?').get([...matches][0]) : null;
}

// 已知公司但邮件未给出岗位：保留事实，不编造岗位或塞入唯一旧流程。
export function recordUnassigned({ db, id, message, candidate, companyId, clock, recordKey, isCompanyCompatible }) {
  let event = linkedRecordEvents(db, id, recordKey)[0];
  if (!event) event = findUnassigned({ db, message, candidate, companyId, isCompanyCompatible });
  const rescheduleWithoutHistory = candidate.action === 'reschedule' && !db.prepare('SELECT company,company_id FROM events').all()
    .some((e) => sameCompanySpelling(e.company, candidate.company) && (!isCompanyCompatible || isCompanyCompatible(e, candidate)));
  if (!event && ['interview', 'assessment', 'written_test'].includes(candidate.event_type) && (['schedule', 'reminder'].includes(candidate.action) || rescheduleWithoutHistory) && (candidate.starts_at || candidate.ends_at || candidate.check_in_at)) {
    const refs = (candidate.identifiers || []).filter((r) => ['booking', 'interview', 'meeting', 'meeting_number', 'assessment_title', 'shared_assessment'].includes(r.kind));
    if (!event) {
      const result = db.prepare(`INSERT INTO events(message_id,company,company_id,position,event_type,start_time,end_time,status,raw_snippet,created_at,updated_at)
        VALUES(?,?,?,NULL,?,?,?,'pending',?,?,?)`).run('mail:' + id + (recordKey ? ':' + recordKey : ''), candidate.company, companyId || null, candidate.event_type,
        candidate.starts_at || null, candidate.ends_at || null, message.body, message.received_at, clock());
      event = db.prepare('SELECT * FROM events WHERE id=?').get(Number(result.lastInsertRowid));
      db.prepare('INSERT INTO mail_unassigned_events VALUES(?,?)').run(event.id, message.account);
    }
    linkRecordEvent(db, id, recordKey, event.id);
    saveEventFacts(db, event.id, candidate, message.received_at, id);
    for (const ref of refs) db.prepare('INSERT OR IGNORE INTO mail_event_references VALUES(?,?,?)').run(event.id, ref.kind, ref.value);
  }
  if (event) {
    const latest = db.prepare('SELECT MAX(m.received_at) AS at FROM mail_links l JOIN mail_messages m ON m.id=l.message_id WHERE l.event_id=?').get(event.id).at;
    if (!latest || message.received_at >= latest) {
      if (candidate.action === 'cancel') db.prepare("UPDATE events SET status=CASE WHEN user_overridden=1 THEN status ELSE 'declined' END WHERE id=?").run(event.id);
      if (['reschedule', 'schedule', 'reminder'].includes(candidate.action)) updateMailEventTimes(db, event.id, candidate, id, message.received_at);
      saveEventFacts(db, event.id, candidate, message.received_at, id);
    } else backfillResponseDue(db, event.id, candidate);
    linkRecordEvent(db, id, recordKey, event.id);
  }
  db.prepare("UPDATE mail_messages SET state='pending',company_id=?,reason='公司已归档，岗位未注明；不推测具体岗位' WHERE id=?").run(companyId || null, id);
  if (event && !event.position) db.prepare('UPDATE events SET company=?,company_id=? WHERE id=?').run(candidate.company, companyId || null, event.id);
  return { state: 'pending', partial: true, company_id: companyId || null, event_id: event?.id, reason: '公司已归档，岗位未注明' };
}
