import { createHash, randomUUID } from 'node:crypto';
import { ensureEventFacts, hydrateEvent, hydrateEvents, eventActionTime, eventExpiryTime, eventReminderRevision } from './mailEventFacts.js';
import { syncSharedSessions, collapseReminderSessions } from './mailShared.js';

const smtpPaused = 'SMTP 自动投递已关闭';

export function createReminderAudit({ db, sendEmail, broadcast = () => {}, clock = () => new Date().toISOString(), emailEnabled = () => true }) {
  ensureEventFacts(db);
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_tasks(id TEXT PRIMARY KEY,event_id INTEGER NOT NULL,revision TEXT NOT NULL,offset_minutes INTEGER NOT NULL,channel TEXT NOT NULL,due_at TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,created_at TEXT NOT NULL,finished_at TEXT);
    CREATE TABLE IF NOT EXISTS reminder_attempts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,state TEXT NOT NULL,message_id TEXT,origin_token TEXT,error TEXT);
    CREATE INDEX IF NOT EXISTS idx_reminder_due ON reminder_tasks(state,due_at);
    CREATE TABLE IF NOT EXISTS outbound_messages(message_id TEXT PRIMARY KEY,purpose TEXT NOT NULL,token TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL);`);
  for (const [name, type] of [['shared_session_id', 'TEXT'], ['event_snapshot', 'TEXT'], ['superseded_by', 'TEXT'], ['resume_state', 'TEXT']]) {
    if (!db.prepare('PRAGMA table_info(reminder_tasks)').all().some((column) => column.name === name)) db.exec(`ALTER TABLE reminder_tasks ADD COLUMN ${name} ${type}`);
  }
  db.prepare("UPDATE reminder_tasks SET state='unknown',reason='服务中断，发送结果待核对' WHERE state='sending'").run();
  db.prepare("UPDATE reminder_attempts SET state='unknown',error='服务中断，发送结果待核对' WHERE state='sending'").run();
  let ticking = false;
  const latestAttempt = db.prepare('SELECT state,error,finished_at FROM reminder_attempts WHERE task_id=? ORDER BY started_at DESC,rowid DESC LIMIT 1');
  const previousState = (task) => task.state === 'cancelled' ? task.resume_state || latestAttempt.get(task.id)?.state || task.state : task.state;
  const retire = db.prepare(`UPDATE reminder_tasks SET
    resume_state=CASE WHEN ?='cancelled' AND state IN ('failed','unknown') THEN state ELSE resume_state END,
    state=?,reason=?,finished_at=? WHERE id=? AND state IN ('scheduled','failed','unknown')`);
  const currentEvents = () => collapseReminderSessions(hydrateEvents(db, db.prepare('SELECT * FROM events').all()));
  const memberIds = (event) => event.shared_members?.map((member) => member.event_id) || [event.id];
  const snapshot = (event) => JSON.stringify(Object.fromEntries(['id', 'company', 'position', 'event_type', 'start_time', 'end_time', 'check_in_at', 'check_in_closes_at', 'shared_session_id', 'shared_members'].map((key) => [key, event[key]])));
  function reconcile() {
    syncSharedSessions(db);
    const now = clock(), valid = new Set();
    const events = currentEvents();
    for (const e of events) {
      const start = Date.parse(eventActionTime(e)), end = Date.parse(eventExpiryTime(e));
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const rules = db.prepare('SELECT offset_minutes,channel FROM reminder_rules WHERE event_type=? AND enabled=1').all(e.event_type);
      for (const rule of rules) {
        const offset = rule.offset_minutes;
        const channels = rule.channel === 'browser' || rule.channel === 'email' ? [rule.channel] : ['browser', 'email'];
        for (const channel of channels) {
        const revision = eventReminderRevision(e);
        const id = createHash('sha256').update(JSON.stringify([e.shared_session_id || e.id, revision, offset, channel])).digest('hex');
        valid.add(id);
        const due = new Date(start - offset * 60000).toISOString();
        const mailState = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mail_interviews'").get()
          ? db.prepare('SELECT state FROM mail_interviews WHERE event_id=?').get(e.id)?.state : null;
        const active = ['pending', 'processed'].includes(e.status) && mailState !== 'cancelled';
        const prior = db.prepare('SELECT * FROM reminder_tasks WHERE id=?').get(id);
        const expired = end <= Date.parse(now);
        const wasExpected = prior && ['scheduled', 'failed', 'unknown', 'missed'].includes(prior.state);
        const state = expired && wasExpected ? 'missed' : !active ? 'cancelled' : expired ? 'skipped' : 'scheduled';
        // 旧日志仅在事件未被改期时继承，避免部署后重发；之后按日程版本独立审计。
        const old = db.prepare('SELECT sent_at FROM reminders_log WHERE event_id=? AND offset_minutes=? AND channel=?').get(e.id, offset, channel);
        const hasEarlierPlan = db.prepare('SELECT id FROM reminder_tasks WHERE event_id=? AND offset_minutes=? AND channel=?').get(e.id, offset, channel);
        const ids = memberIds(e), placeholders = ids.map(() => '?').join(',');
        const previous = e.shared_session_id ? db.prepare(`SELECT * FROM reminder_tasks WHERE (event_id IN (${placeholders}) OR superseded_by=?) AND revision=? AND offset_minutes=? AND channel=? AND id<>?`)
          .all(...ids, id, revision, offset, channel, id).map((task) => ({ ...task, state: previousState(task) })) : [];
        const sent = previous.find((task) => task.state === 'accepted');
        const uncertain = previous.some((task) => ['unknown', 'sending'].includes(task.state));
        const failed = previous.some((task) => task.state === 'failed');
        const legacy = !hasEarlierPlan && old && Date.parse(old.sent_at) >= Date.parse(e.updated_at || e.created_at);
        const inherited = state === 'scheduled' && (sent ? 'accepted' : uncertain ? 'unknown' : failed ? 'failed' : legacy ? 'accepted' : null);
        const inheritedReason = sent ? '共享安排继承已发送记录' : uncertain ? '共享安排存在待核对发送结果' : failed ? '共享安排此前发送失败' : legacy ? '从旧发送记录继承' : null;
        db.prepare('INSERT OR IGNORE INTO reminder_tasks(id,event_id,revision,offset_minutes,channel,due_at,state,reason,created_at,finished_at,shared_session_id,event_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(id, e.id, revision, offset, channel, due, inherited || state, inherited ? inheritedReason : state === 'skipped' ? '历史过期不补发' : state === 'cancelled' ? '日程已结束或取消' : null,
            now, inherited === 'accepted' ? sent?.finished_at || old?.sent_at || now : state === 'scheduled' ? null : now, e.shared_session_id || null, snapshot(e));
        db.prepare("UPDATE reminder_tasks SET event_id=?,event_snapshot=?,superseded_by=NULL WHERE id=? AND state IN ('scheduled','failed','unknown')").run(e.id, snapshot(e), id);
        if (e.shared_session_id) {
          db.prepare(`UPDATE reminder_tasks SET superseded_by=? WHERE event_id IN (${placeholders}) AND revision=? AND offset_minutes=? AND channel=? AND id<>?`)
            .run(id, ...ids, revision, offset, channel, id);
          if (prior?.state === 'unknown' && prior.reason === '共享安排存在待核对发送结果' && (sent || !uncertain && failed)) {
            db.prepare('UPDATE reminder_tasks SET state=?,reason=?,finished_at=? WHERE id=?').run(sent ? 'accepted' : 'failed', sent ? '共享安排继承已发送记录' : '共享安排此前发送失败', sent?.finished_at || now, id);
          }
        }
        if (state === 'scheduled' && (prior?.state === 'cancelled' || prior?.state === 'skipped' && prior.reason === smtpPaused && emailEnabled())) {
          const latest = latestAttempt.get(id);
          const outcome = prior.resume_state || latest?.state || inherited;
          const resumed = outcome === 'sending' ? 'unknown' : outcome || 'scheduled';
          const reason = resumed === 'scheduled' ? '日程恢复或提醒重新启用'
            : latest?.error || inheritedReason || (resumed === 'unknown' ? '此前投递结果待核对' : null);
          db.prepare('UPDATE reminder_tasks SET state=?,reason=?,finished_at=?,resume_state=NULL WHERE id=?')
            .run(resumed, reason, latest?.finished_at || sent?.finished_at || null, id);
        }
        if (state !== 'scheduled') retire.run(state, state, state === 'missed' ? '已登记的提醒未成功执行，日程已过期' : state === 'skipped' ? '日程已过期' : '日程已结束或取消', now, id);
      }
      }
    }
    for (const t of db.prepare("SELECT id FROM reminder_tasks WHERE state IN ('scheduled','failed','unknown')").all()) {
      if (!valid.has(t.id)) retire.run('cancelled', 'cancelled', '日程删除、改期或提醒规则停用', now, t.id);
    }
  }
  async function tick() {
    if (ticking) return;
    ticking = true;
    const result = { accepted: 0, failed: 0, skipped: 0 };
    try {
      reconcile();
      const due = db.prepare("SELECT * FROM reminder_tasks WHERE state='scheduled' AND due_at<=? ORDER BY due_at").all(clock());
      for (const task of due) {
        const currentTask = db.prepare('SELECT state,superseded_by FROM reminder_tasks WHERE id=?').get(task.id);
        if (currentTask?.state !== 'scheduled' || currentTask.superseded_by) continue;
        const event = hydrateEvent(db, db.prepare('SELECT * FROM events WHERE id=?').get(task.event_id));
        if (!event) continue;
        if (task.channel === 'email' && !emailEnabled()) {
          result.skipped += db.prepare("UPDATE reminder_tasks SET state='skipped',reason=?,finished_at=? WHERE id=? AND state='scheduled'").run(smtpPaused, clock(), task.id).changes;
          continue;
        }
        const id = randomUUID(), token = randomUUID(), messageId = `<${randomUUID()}@job-dashboard.local>`;
        if (!db.prepare("UPDATE reminder_tasks SET state='sending' WHERE id=? AND state='scheduled' AND superseded_by IS NULL").run(task.id).changes) continue;
        db.prepare("INSERT INTO reminder_attempts(id,task_id,started_at,state,message_id,origin_token) VALUES(?,?,?,'sending',?,?)").run(id, task.id, clock(), task.channel === 'email' ? messageId : null, token);
        try {
          const delivered = task.channel === 'email' ? await sendEmail(event, { messageId, token }) : (broadcast({ type: 'reminder', payload: event }), { ok: true });
          if (!delivered?.ok) throw new Error(delivered?.reason === 'smtp_not_configured' ? 'SMTP 未配置，尚未发送' : '发送未成功');
          // 发送期间可能发生改期/取消：旧尝试记录保留，新版本另行安排。
          db.prepare("UPDATE reminder_attempts SET state='accepted',finished_at=?,message_id=COALESCE(?,message_id) WHERE id=?").run(clock(), delivered.messageId || null, id);
          db.prepare("UPDATE reminder_tasks SET state='accepted',finished_at=?,reason=NULL WHERE id=?").run(clock(), task.id);
          for (const eventId of memberIds(event)) db.prepare('INSERT OR REPLACE INTO reminders_log(event_id,offset_minutes,channel,sent_at) VALUES(?,?,?,?)').run(eventId, task.offset_minutes, task.channel, clock());
          result.accepted++;
        } catch (error) {
          const reason = error.message === 'SMTP 未配置，尚未发送' ? error.message : '发送失败，请检查网络与 SMTP 配置';
          db.prepare("UPDATE reminder_attempts SET state='failed',finished_at=?,error=? WHERE id=?").run(clock(), reason, id);
          db.prepare("UPDATE reminder_tasks SET state='failed',finished_at=?,reason=? WHERE id=?").run(clock(), reason, task.id);
          result.failed++;
        }
      }
      return result;
    } finally { ticking = false; }
  }
  function retry(id) {
    const task = db.prepare('SELECT * FROM reminder_tasks WHERE id=?').get(id);
    if (!task || !['failed', 'unknown'].includes(task.state)) throw new Error('仅失败或待核对任务可以重试');
    reconcile();
    const current = db.prepare('SELECT * FROM reminder_tasks WHERE id=?').get(id);
    if (!['failed', 'unknown'].includes(current.state)) throw new Error('任务已取消或过期');
    const event = currentEvents().find((event) => task.shared_session_id ? event.shared_session_id === task.shared_session_id : event.id === task.event_id && !event.shared_session_id);
    if (!event || !['pending', 'processed'].includes(event.status) || Date.parse(eventExpiryTime(event)) <= Date.parse(clock()) || eventReminderRevision(event) !== task.revision) throw new Error('日程已取消、改期或过期');
    db.prepare("UPDATE reminder_tasks SET state='scheduled',reason='用户要求重试' WHERE id=?").run(id);
    return { ok: true };
  }
  function state() {
    reconcile();
    const now = clock();
    const rows = db.prepare(`SELECT t.*,COALESCE(e.company,json_extract(t.event_snapshot,'$.company')) AS company,COALESCE(e.position,json_extract(t.event_snapshot,'$.position')) AS position FROM reminder_tasks t LEFT JOIN events e ON e.id=t.event_id ORDER BY t.due_at DESC LIMIT 300`).all();
    const totals = db.prepare(`SELECT state,COUNT(*) AS count FROM reminder_tasks WHERE due_at<=? AND superseded_by IS NULL AND state NOT IN ('cancelled','skipped') GROUP BY state`).all(now);
    const counts = Object.fromEntries(totals.map((r) => [r.state, r.count]));
    const due = totals.reduce((sum, r) => sum + r.count, 0);
    const onTime = db.prepare("SELECT COUNT(*) AS n FROM reminder_tasks WHERE due_at<=? AND superseded_by IS NULL AND state='accepted' AND julianday(finished_at)<=julianday(due_at)+60.0/86400").get(now).n;
    const attempts = db.prepare("SELECT a.*,t.channel,t.event_id,COALESCE(e.company,json_extract(t.event_snapshot,'$.company')) AS company FROM reminder_attempts a JOIN reminder_tasks t ON t.id=a.task_id LEFT JOIN events e ON e.id=t.event_id ORDER BY a.started_at DESC LIMIT 300").all();
    return { tasks: rows.map((t) => {
      const data = JSON.parse(t.event_snapshot || '{}');
      const companies = [...new Set((data.shared_members || []).map((member) => member.company))];
      return { ...t, event_snapshot: undefined, company: companies.length ? companies.join(' / ') : t.company,
        overdue: !t.superseded_by && t.state === 'scheduled' && Date.parse(t.due_at) < Date.parse(now) - 60000 };
    }), attempts,
      summary: { due, accepted: counts.accepted || 0, failed: counts.failed || 0, unknown: counts.unknown || 0, missed: counts.missed || 0, on_time: onTime,
        success_rate: due ? (counts.accepted || 0) / due : null, on_time_rate: due ? onTime / due : null,
        overdue: db.prepare("SELECT COUNT(*) AS n FROM reminder_tasks WHERE superseded_by IS NULL AND state='scheduled' AND due_at<?").get(new Date(Date.parse(now) - 60000).toISOString()).n } };
  }
  async function test(send) {
    const identity = { messageId: `<${randomUUID()}@job-dashboard.local>`, token: randomUUID() };
    db.prepare("INSERT INTO outbound_messages VALUES(?,'test',?,'sending',?)").run(identity.messageId, identity.token, clock());
    try {
      const result = await send(identity);
      db.prepare('UPDATE outbound_messages SET state=? WHERE message_id=?').run(result.ok ? 'accepted' : 'failed', identity.messageId);
      if (result.messageId && result.messageId !== identity.messageId) db.prepare("INSERT OR IGNORE INTO outbound_messages VALUES(?,'test',?,?,?)").run(result.messageId, identity.token, result.ok ? 'accepted' : 'failed', clock());
      return result;
    } catch (e) { db.prepare("UPDATE outbound_messages SET state='failed' WHERE message_id=?").run(identity.messageId); throw e; }
  }
  return { reconcile, tick, retry, state, test,
    isOutbound: (id) => !!id && (!!db.prepare('SELECT id FROM reminder_attempts WHERE message_id=?').get(id) || !!db.prepare('SELECT message_id FROM outbound_messages WHERE message_id=?').get(id)) };
}
