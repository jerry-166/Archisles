import { ensureSharedSessions, annotateSharedEvents } from './mailShared.js';

export function ensureEventFacts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_event_details(event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    check_in_at TEXT,check_in_closes_at TEXT,interview_mode TEXT,availability TEXT,declared_ordinal INTEGER,kind TEXT DEFAULT 'unknown',
    confirmed_ordinal INTEGER,confirmed_kind TEXT,ordinal_scope TEXT DEFAULT 'process',last_received_at TEXT);`);
  // 事实变更日志：后续邮件覆盖事件上已有时间事实时留痕，便于审计与回溯。
  // 建表使用 IF NOT EXISTS，已有 data/dashboard.db 启动时会自动补建，不迁移、不改旧列。
  db.exec(`CREATE TABLE IF NOT EXISTS mail_event_fact_changes(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    field_name TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT NOT NULL,
    message_id TEXT,
    changed_at TEXT NOT NULL);`);
  // 同一事件、字段、新旧值与来源邮件的组合只记一次，重复导入保持幂等；
  // message_id 使用 COALESCE 处理空值，避免 SQLite 唯一索引对 NULL 不生效。
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_fact_changes_unique
    ON mail_event_fact_changes(event_id, field_name, old_value, new_value, COALESCE(message_id, ''));`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_mail_fact_changes_event ON mail_event_fact_changes(event_id);');
  ensureSharedSessions(db);
  if (!db.prepare('PRAGMA table_info(mail_event_details)').all().some((c) => c.name === 'response_due_at')) db.exec('ALTER TABLE mail_event_details ADD COLUMN response_due_at TEXT');
  if (!db.prepare('PRAGMA table_info(mail_event_details)').all().some((c) => c.name === 'preparation_actions')) db.exec('ALTER TABLE mail_event_details ADD COLUMN preparation_actions TEXT');
}

// 两个时间值是否表示同一瞬间；非日期字段退化为字符串比较。
const sameInstant = (left, right) => {
  if (left == null || right == null) return left == null && right == null;
  const a = Date.parse(left), b = Date.parse(right);
  return Number.isFinite(a) && Number.isFinite(b) ? a === b : String(left) === String(right);
};

// 仅在“已有值被新值真正覆盖”时写入日志：补空（旧值为空）不算覆盖，同一瞬间也不算变更，
// 清空旧值（新值为空）不属于“被后续邮件覆盖”的语义，同样不记录。
export function recordFactChange(db, eventId, fieldName, oldValue, newValue, messageId, changedAt) {
  if (oldValue == null || newValue == null || sameInstant(oldValue, newValue)) return false;
  db.prepare(`INSERT OR IGNORE INTO mail_event_fact_changes(event_id,field_name,old_value,new_value,message_id,changed_at)
    VALUES(?,?,?,?,?,?)`).run(eventId, fieldName, String(oldValue), String(newValue), messageId || null, changedAt || new Date().toISOString());
  return true;
}

export const eventFacts = (db, id) => db.prepare('SELECT * FROM mail_event_details WHERE event_id=?').get(id);

export function saveEventFacts(db, id, candidate, receivedAt, sourceMessageId) {
  const event = db.prepare('SELECT * FROM events WHERE id=?').get(id);
  const old = eventFacts(db, id) || {};
  const latest = !old.last_received_at || receivedAt >= old.last_received_at;
  const protectedTime = event.time_overridden || event.time_verified;
  const clearOldArrival = latest && candidate.action === 'reschedule' && !protectedTime;
  const checkIn = !latest || protectedTime ? old.check_in_at : candidate.check_in_at || (clearOldArrival ? null : old.check_in_at);
  const closes = !latest || protectedTime ? old.check_in_closes_at : candidate.check_in_closes_at || (clearOldArrival ? null : old.check_in_closes_at);
  // 最新邮件可以更新回复截止；乱序旧信不能回退已有的新值，但可以补全从未写入的截止。
  const responseDue = protectedTime ? old.response_due_at
    : latest ? (candidate.response_due_at || old.response_due_at) : (old.response_due_at || candidate.response_due_at);
  // 只有最新邮件写出的不同值才算“覆盖”；补空与同一瞬间由 recordFactChange 内部过滤。
  if (latest && !protectedTime) {
    recordFactChange(db, id, 'response_due_at', old.response_due_at, responseDue, sourceMessageId, receivedAt);
    recordFactChange(db, id, 'check_in_at', old.check_in_at, checkIn, sourceMessageId, receivedAt);
    recordFactChange(db, id, 'check_in_closes_at', old.check_in_closes_at, closes, sourceMessageId, receivedAt);
  }
  const prep = latest && !protectedTime && Array.isArray(candidate.preparation_actions) && candidate.preparation_actions.length ? JSON.stringify(candidate.preparation_actions) : old.preparation_actions;
  db.prepare(`INSERT OR REPLACE INTO mail_event_details(event_id,check_in_at,check_in_closes_at,interview_mode,availability,declared_ordinal,kind,confirmed_ordinal,confirmed_kind,ordinal_scope,last_received_at,response_due_at,preparation_actions)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, checkIn || null, closes || null, old.interview_mode || candidate.interview_mode || null, old.availability || candidate.availability || null,
    old.declared_ordinal || candidate.round?.ordinal || null, old.kind && old.kind !== 'unknown' ? old.kind : candidate.round?.kind || 'unknown',
    old.confirmed_ordinal ?? null, old.confirmed_kind ?? null, old.confirmed_kind != null ? old.ordinal_scope : candidate.round?.ordinal_scope || old.ordinal_scope || 'process',
    latest ? receivedAt : old.last_received_at, responseDue || null, prep || null);
}

// 乱序到达的旧邮件不参与事件时间/状态更新，但若事件从未记录过回复截止，仍应补上该事实。
export function backfillResponseDue(db, id, candidate) {
  const due = candidate?.response_due_at;
  if (!due) return;
  const event = db.prepare('SELECT * FROM events WHERE id=?').get(id);
  if (!event || event.time_overridden || event.time_verified) return;
  const old = eventFacts(db, id);
  // 已有截止说明后续邮件给出过更新值，旧信不得回退。
  if (!old || old.response_due_at) return;
  db.prepare('UPDATE mail_event_details SET response_due_at=? WHERE event_id=?').run(due, id);
}

export function hydrateEvent(db, event, { shared = true } = {}) {
  if (!event) return event;
  const extra = eventFacts(db, event.id);
  let preparationActions = [];
  try { const parsed = JSON.parse(extra?.preparation_actions || '[]'); if (Array.isArray(parsed)) preparationActions = parsed; } catch { /* 旧数据损坏时保留其他日程字段。 */ }
  const hydrated = { ...event, check_in_at: extra?.check_in_at || null, check_in_closes_at: extra?.check_in_closes_at || null,
    response_due_at: extra?.response_due_at || null,
    preparation_actions: preparationActions,
    interview_mode: extra?.interview_mode || null, availability: extra?.availability || null };
  const result = { ...hydrated, action_at: eventActionTime(hydrated), action_kind: eventActionKind(hydrated) };
  return shared ? annotateSharedEvents(db, [result])[0] : result;
}

export const hydrateEvents = (db, events) => annotateSharedEvents(db, events.map((event) => hydrateEvent(db, event, { shared: false })));

const windowDeadline = (event) => (event.interview_mode === 'asynchronous' || event.availability === 'on_demand') && event.end_time;
export const eventActionTime = (event) => event.check_in_at || windowDeadline(event) || event.start_time || event.end_time || null;
export const eventActionKind = (event) => event.check_in_at ? 'check_in' : windowDeadline(event) ? 'deadline' : event.start_time ? 'start' : event.end_time ? 'deadline' : 'unknown';
export const eventExpiryTime = (event) => event.end_time || event.check_in_closes_at || event.start_time || event.check_in_at || null;
// 普通旧日程沿用原版本键，升级后不会仅因键格式变化重复发送。
export const eventReminderRevision = (event) => `${event.start_time}|${event.end_time || ''}`
  + (event.check_in_at ? `|check-in:${event.check_in_at}|${event.check_in_closes_at || ''}` : windowDeadline(event) && event.start_time ? '|window-deadline' : '');

export function updateMailEventTimes(db, id, candidate, sourceMessageId, receivedAt) {
  const event = db.prepare('SELECT * FROM events WHERE id=?').get(id);
  if (!event || event.time_overridden || event.time_verified) return;
  const changedStart = candidate.action === 'reschedule' && candidate.starts_at
    && Date.parse(candidate.starts_at) !== Date.parse(event.start_time);
  const nextStart = candidate.starts_at || event.start_time;
  const nextEnd = candidate.ends_at || (changedStart ? null : event.end_time);
  // 改期/新日程覆盖已有开始或结束时间时同样留痕，规则不变：补空与同值不记录。
  recordFactChange(db, id, 'start_time', event.start_time, nextStart, sourceMessageId, receivedAt);
  recordFactChange(db, id, 'end_time', event.end_time, nextEnd, sourceMessageId, receivedAt);
  db.prepare('UPDATE events SET start_time=?,end_time=? WHERE id=?').run(nextStart, nextEnd, id);
}

export function eventInMailWindow(event, candidate) {
  const lower = candidate.date_window_start || candidate.starts_on, upper = candidate.date_window_end || lower;
  const time = event.start_time || event.check_in_at;
  if (!lower || !upper || !time) return false;
  const date = String(time).slice(0, 10);
  return date >= lower && date <= upper;
}
