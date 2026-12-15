import { createHash, randomUUID } from 'node:crypto';

// 共享的是一次考试，不是公司身份。没有明确统一考试依据时不按时间碰撞归并。
export function sharedExamEvidence(message, event) {
  if (event.event_type !== 'written_test' || !message.account || !event.start_time) return null;
  const text = String(message.text || ''), subject = String(message.subject || '');
  // 同封明确列出的多个入围岗位共用一次统一考试；仅在同一来源记录内关联。
  if (message.source_message_id && message.record_key && message.record_candidate?.shared_within_source
    && message.record_candidate.positions?.length > 1 && /入围岗位为/.test(text) && /统一(?:线下|线上|在线)?考试|共用.{0,10}(?:笔试|考试)/.test(text)) {
    const batch = (subject + '\n' + text).match(/(20\d{2})(?:年度|届)?(?:全国)?校园招聘/)?.[1] || '';
    const start = Date.parse(event.start_time), end = event.end_time ? Date.parse(event.end_time) : null;
    if (!Number.isFinite(start) || end != null && (!Number.isFinite(end) || end <= start)) return null;
    const organizer = event.company;
    const key = createHash('sha256').update(JSON.stringify([message.account.toLowerCase(), message.source_message_id, message.record_key, start, end])).digest('hex');
    return { key, organizer, batch, paper: '', city: '', start_time: event.start_time, end_time: event.end_time || null, reason: '同封通知明示多个岗位共用一次统一考试' };
  }
  if (!event.end_time) return null;
  const batch = (subject + '\n' + text).match(/(20\d{2})(?:年度|届)?(?:全国)?校园招聘/)?.[1];
  if (!batch) return null;
  const unified = /在线统一笔试/.test(subject + text);
  const sharedScore = /仅组织一场笔试[\s\S]{0,100}成绩[\s\S]{0,50}(?:各招聘机构|各机构)/.test(text);
  if (!unified && !sharedScore) return null;
  const header = subject.match(/^(.+?)(?:20\d{2})(?:年度|届)?校园招聘在线统一笔试/)?.[1];
  const unifiedIssuer = text.match(/参加\s*([^\n，,。！!]{2,50}?)(?:20\d{2}(?:年度|届)?校园招聘)?在线统一笔试/)?.[1];
  const prose = text.match(/(?:参加|通过)\s*([^\n，,。！!]{2,50}?)(?:20\d{2}(?:年度|届)?校园招聘|在线统一笔试)/)?.[1];
  const organizer = (header || (unified ? unifiedIssuer : prose) || '').trim();
  if (!organizer || !text.includes(organizer) || /[【】\n]/.test(organizer)) return null;
  const start = Date.parse(event.start_time), end = Date.parse(event.end_time);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const field = (label) => text.match(new RegExp(label + '\\s*[:：]\\s*([^\\n]+)'))?.[1]?.trim() || '';
  const scope = { organizer, batch, paper: field('笔试科目'), city: field('笔试城市') };
  const key = createHash('sha256').update(JSON.stringify([message.account.toLowerCase(), scope, start, end])).digest('hex');
  return { key, ...scope, start_time: event.start_time, end_time: event.end_time,
    reason: sharedScore ? '原文明示一场统一笔试，成绩在各机构通用' : '原文明示集团在线统一笔试' };
}

export function projectSharedExams(rows) {
  const sessions = new Map();
  for (const row of rows) {
    const evidence = sharedExamEvidence(row.message, row.event);
    if (!evidence) continue;
    if (!sessions.has(evidence.key)) sessions.set(evidence.key, { ...evidence, members: [] });
    const session = sessions.get(evidence.key);
    if (!session.members.some((member) => member.event_id === row.event.id)) session.members.push({
      event_id: row.event.id, company: row.event.company, position: row.event.position || null,
    });
  }
  return [...sessions.values()].filter((session) => session.members.length > 1);
}

export function ensureSharedSessions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_shared_sessions(id TEXT PRIMARY KEY,match_key TEXT UNIQUE NOT NULL,organizer TEXT NOT NULL,batch TEXT NOT NULL,paper TEXT,city TEXT,start_time TEXT,end_time TEXT,members_snapshot TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS mail_shared_members(event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,session_id TEXT NOT NULL REFERENCES mail_shared_sessions(id),active INTEGER NOT NULL DEFAULT 1);
    CREATE INDEX IF NOT EXISTS idx_shared_session ON mail_shared_members(session_id,active);`);
}

export function syncSharedSessions(db) {
  ensureSharedSessions(db);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_links'").get()) return;
  db.exec('SAVEPOINT shared_sync');
  try {
    const rows = db.prepare(`SELECT e.*,m.id AS source_message_id,m.account,m.subject,m.body FROM events e
      JOIN mail_links l ON l.event_id=e.id JOIN mail_messages m ON m.id=l.message_id WHERE e.event_type='written_test' AND m.state IN ('resolved','pending')`).all();
    const candidates = new Map(), byEvent = new Map();
    for (const row of rows) {
      const record = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_records'").get()
        ? db.prepare('SELECT r.record_key,r.candidate FROM mail_records r JOIN mail_record_events l ON l.message_id=r.message_id AND l.record_key=r.record_key WHERE r.message_id=? AND l.event_id=?').get(row.source_message_id, row.id) : null;
      const evidence = sharedExamEvidence({ account: row.account, subject: row.subject, text: row.body, source_message_id: row.source_message_id,
        record_key: record?.record_key, record_candidate: record && JSON.parse(record.candidate) }, row);
      if (!evidence) continue;
      if (!byEvent.has(row.id)) byEvent.set(row.id, new Set());
      byEvent.get(row.id).add(evidence.key);
      if (!candidates.has(evidence.key)) candidates.set(evidence.key, { evidence, members: new Map() });
      candidates.get(evidence.key).members.set(row.id, { event_id: row.id, company: row.company, position: row.position || null });
    }
    const previous = new Map(db.prepare('SELECT * FROM mail_shared_members').all().map((row) => [row.event_id, row]));
    db.prepare('UPDATE mail_shared_members SET active=0').run();
    for (const { evidence, members } of candidates.values()) {
      const eligible = [...members.values()].filter((member) => byEvent.get(member.event_id).size === 1);
      if (!eligible.length) continue;
      let session = db.prepare('SELECT * FROM mail_shared_sessions WHERE match_key=?').get(evidence.key);
      if (!session && eligible.length > 1) {
        const oldIds = new Set(eligible.map((member) => previous.get(member.event_id)?.session_id));
        if (oldIds.size === 1 && !oldIds.has(undefined)) {
          const oldId = [...oldIds][0];
          const oldMembers = [...previous.values()].filter((member) => member.session_id === oldId);
          if (oldMembers.every((member) => members.has(member.event_id))) session = db.prepare('SELECT * FROM mail_shared_sessions WHERE id=?').get(oldId);
        }
      }
      // 已形成的安排删掉一条来源后继续保留身份，避免再次提醒。
      if (!session && eligible.length < 2) continue;
      const id = session?.id || randomUUID();
      db.prepare(`INSERT INTO mail_shared_sessions(id,match_key,organizer,batch,paper,city,start_time,end_time,members_snapshot) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET match_key=excluded.match_key,organizer=excluded.organizer,batch=excluded.batch,paper=excluded.paper,city=excluded.city,start_time=excluded.start_time,end_time=excluded.end_time,members_snapshot=excluded.members_snapshot`)
        .run(id, evidence.key, evidence.organizer, evidence.batch, evidence.paper, evidence.city, evidence.start_time, evidence.end_time, JSON.stringify(eligible));
      for (const member of eligible) db.prepare('INSERT INTO mail_shared_members(event_id,session_id,active) VALUES(?,?,1) ON CONFLICT(event_id) DO UPDATE SET session_id=excluded.session_id,active=1')
        .run(member.event_id, id);
    }
    db.exec('RELEASE shared_sync');
  } catch (error) { db.exec('ROLLBACK TO shared_sync; RELEASE shared_sync'); throw error; }
}

export function sharedMemberIds(db, id) {
  const member = db.prepare('SELECT session_id FROM mail_shared_members WHERE event_id=? AND active=1').get(id);
  return member ? db.prepare('SELECT event_id FROM mail_shared_members WHERE session_id=? AND active=1 ORDER BY event_id').all(member.session_id).map((row) => row.event_id) : [id];
}

export function annotateSharedEvents(db, events) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_shared_members'").get()) return events;
  const groups = new Map();
  for (const member of db.prepare(`SELECT m.session_id,e.id AS event_id,e.company,e.position,e.status FROM mail_shared_members m
    JOIN events e ON e.id=m.event_id WHERE m.active=1 ORDER BY e.id`).all()) {
    if (!groups.has(member.session_id)) groups.set(member.session_id, []);
    groups.get(member.session_id).push({ event_id: member.event_id, company: member.company, position: member.position, status: member.status });
  }
  const memberships = new Map(db.prepare('SELECT event_id,session_id FROM mail_shared_members WHERE active=1').all().map((row) => [row.event_id, row.session_id]));
  return events.map((event) => {
    const id = memberships.get(event.id);
    return id ? { ...event, shared_session_id: id, shared_members: groups.get(id) || [] } : event;
  });
}

export function collapseReminderSessions(events) {
  const grouped = new Map();
  for (const event of events) {
    const key = event.shared_session_id || `event:${event.id}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(event);
  }
  return [...grouped.values()].map((members) => {
    if (!members[0].shared_session_id) return members[0];
    const completed = members.find((event) => event.status === 'completed');
    return completed || members.find((event) => ['pending', 'processed'].includes(event.status)) || members[0];
  });
}
