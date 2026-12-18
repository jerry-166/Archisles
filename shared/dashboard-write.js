import { reviewMail } from './mail-review.js';
import { createHash } from 'node:crypto';
/**
 * 求职数据写入层：客户端直接写本地 SQLite（与 Web 端同一份库），口径逐条对应 server/routes.js。
 *
 * 只接受白名单操作，不接受任意 SQL；每个操作返回结果对象或抛错，由 IPC 层包成 {ok,data} / {ok:false,error}。
 * 客户端扩展只有一条：todo.reorder —— 拖拽到任意位置时整组重写序号，
 * Web 端只有逐位上移/下移（POST /top-todos/:id/move），逐位调用太啰嗦。
 */
import { createMailStore } from '../domain/server/mailStore.js';
import { DatabaseSync } from 'node:sqlite';
import { parseDailyText, parseTopTodoText } from '../domain/server/dailyText.js';
import { ensureEventFacts, hydrateEvent } from '../domain/server/mailEventFacts.js';
import { sharedMemberIds, syncSharedSessions } from '../domain/server/mailShared.js';
import { ensureRecruitmentSchema } from './recruitment-store.js';

const PRIORITIES = ['P0', 'P1', 'P2'];
const TODO_STATUSES = ['active', 'done'];
const EVENT_STATUSES = ['pending', 'processed', 'completed', 'declined', 'expired'];
const EVENT_TYPES = ['written_test', 'interview', 'assessment', 'offer'];
const SCOPES = ['event', 'session'];
const POSTING_STATUSES = ['pending', 'interested', 'applied', 'ignored'];
const EVENT_TIME_KEYS = ['start_time', 'end_time', 'check_in_at', 'check_in_closes_at'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const now = () => new Date().toISOString();
const text = (value) => String(value ?? '').trim();

/** 读写打开；busy_timeout 让客户端与 Web 端同时写库时不至于立刻报 SQLITE_BUSY。 */
export function openDashboardWriter(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

export function createDashboardWriter(db) {
  // 事件的签到字段存在 mail_event_details；旧库可能没有这张表，写时间前先保证它存在。
  ensureEventFacts(db);
  // 招聘来源表与 job_postings 的 source_id 等列：旧库首次打开写入层时补齐（幂等）。
  ensureRecruitmentSchema(db);
  const transaction = (run) => {
    if (db.isTransaction) return run();
    db.exec('BEGIN IMMEDIATE');
    try { const result = run(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ } throw error; }
  };
  // 新条目排到指定优先级组末尾
  const nextSortOrder = (priority) =>
    (db.prepare("SELECT MAX(sort_order) AS m FROM top_todos WHERE status='active' AND priority=?").get(priority).m ?? 0) + 1;
  // 归一化某优先级组内序号为 1..n（相对顺序不变）：事项跨组离开后压实原组空位
  const normalizeGroup = (priority) => {
    const rows = db.prepare("SELECT id FROM top_todos WHERE status='active' AND priority=? ORDER BY sort_order, id").all(priority);
    const update = db.prepare('UPDATE top_todos SET sort_order=? WHERE id=?');
    rows.forEach((row, index) => update.run(index + 1, row.id));
  };
  const todoRow = (id) => {
    const row = db.prepare('SELECT * FROM top_todos WHERE id=?').get(Number(id));
    if (!row) throw new Error('事项不存在');
    return row;
  };
  const saveDayNote = (date, note) => db
    .prepare("INSERT INTO daily_days(entry_date, note, updated_at) VALUES(?,?,?) ON CONFLICT(entry_date) DO UPDATE SET note=excluded.note, updated_at=excluded.updated_at")
    .run(date, text(note), now());

  /* ------------------------------ 公司融合 ------------------------------ */

  // 融合记录：把每次融合的迁移明细存下来，撤销时按 id 原样搬回，不靠名称再猜一遍。
  db.exec(`CREATE TABLE IF NOT EXISTS company_merges(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id INTEGER NOT NULL,
    source_names TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );`);
  const hasTable = (name) => !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // 与抽取层同一套归一化：NFKC、去空白、转小写；别名表主键就是它。
  const companyKey = (value) => String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  const companyRow = (id) => {
    const row = db.prepare('SELECT * FROM companies WHERE id=?').get(Number(id));
    if (!row) throw new Error('公司不存在');
    return row;
  };
  const sourceSnapshot = (row) => {
    const eventRows = db.prepare('SELECT id FROM events WHERE company_id=?').all(row.id);
    // 文本同名但没挂公司 id 的条目（手工建的、早年导入的）也一并收进来，否则融合后还留一个孤岛。
    const looseRows = db.prepare('SELECT id FROM events WHERE company_id IS NULL AND company=?').all(row.name);
    const eventIds = eventRows.map((item) => item.id);
    const looseEventIds = looseRows.map((item) => item.id).filter((id) => !eventIds.includes(id));
    const positionAliases = db.prepare('SELECT alias_key, canonical FROM mail_position_aliases WHERE company_id=?').all(row.id);
    const evidence = db.prepare('SELECT position_key, kind, value FROM mail_company_evidence WHERE company_id=?').all(row.id);
    return {
      id: row.id, name: row.name, status: row.status, notes: row.notes || '',
      latest_stage: row.latest_stage || null, first_contact_at: row.first_contact_at || null,
      eventIds,
      marks: hasTable('career_marks') ? db.prepare('SELECT id FROM career_marks WHERE company_id=?').all(row.id).map(item => item.id) : [],
      looseEventIds,
      messageIds: hasTable('mail_messages') ? db.prepare('SELECT id FROM mail_messages WHERE company_id=?').all(row.id).map((item) => item.id) : [],
      applicationIds: hasTable('mail_applications') ? db.prepare('SELECT id FROM mail_applications WHERE company_id=?').all(row.id).map((item) => item.id) : [],
      aliasKeys: hasTable('mail_company_aliases') ? db.prepare('SELECT alias_key FROM mail_company_aliases WHERE company_id=?').all(row.id).map((item) => item.alias_key) : [],
      positionAliases,
      evidence
    };
  };
  const mergeNotes = (targetNotes, source) => {
    const sourceNote = text(source.notes);
    if (!sourceNote) return targetNotes;
    const line = source.name === text(targetNotes) ? sourceNote : `【${source.name}】${sourceNote}`;
    return targetNotes ? `${targetNotes}\n${line}` : line;
  };
  const earliest = (a, b) => {
    if (!a) return b || null;
    if (!b) return a;
    return Date.parse(a) <= Date.parse(b) ? a : b;
  };

  const writer = {
    'todo.create'({ name, priority = 'P1', source }) {
      if (source) return transaction(() => {
        if (!['event','sma','posting','material'].includes(source.kind) || !source.id) throw new Error('来源无效');
        const { id } = writer['todo.create']({ name, priority });
        db.exec('CREATE TABLE IF NOT EXISTS task_sources(todo_id INTEGER PRIMARY KEY REFERENCES top_todos(id) ON DELETE CASCADE, kind TEXT, source_id TEXT)');
        db.prepare('INSERT OR REPLACE INTO task_sources VALUES(?,?,?)').run(id,source.kind,String(source.id));
        return { id };
      });
      const title = text(name);
      if (!title) throw new Error('事项名称不能为空');
      if (!PRIORITIES.includes(priority)) throw new Error('优先级无效');
      const result = db.prepare('INSERT INTO top_todos(name, priority, sort_order, created_at, updated_at) VALUES(?,?,?,?,?)')
        .run(title, priority, nextSortOrder(priority), now(), now());
      return { id: Number(result.lastInsertRowid) };
    },

    /** 改名 / 改优先级（重排到新组末尾）/ 完成-重开切换（置或清 done_at）。 */
    'todo.update'({ id, name, priority, status }) {
      const current = todoRow(id);
      const sets = [];
      const params = [];
      if (name !== undefined) {
        const title = text(name);
        if (!title) throw new Error('事项名称不能为空');
        sets.push('name=?');
        params.push(title);
      }
      if (priority !== undefined && !PRIORITIES.includes(priority)) throw new Error('优先级无效');
      if (status !== undefined && !TODO_STATUSES.includes(status)) throw new Error('状态无效');
      if (status === 'done' && current.status === 'active') { sets.push('done_at=?'); params.push(now()); }
      else if (status === 'active' && current.status === 'done') sets.push('done_at=NULL');
      if (priority !== undefined) { sets.push('priority=?'); params.push(priority); }
      if (status !== undefined) { sets.push('status=?'); params.push(status); }
      // 改优先级或重开时追加到目标组末尾，不打断组内现有顺序
      const finalPriority = priority !== undefined ? priority : current.priority;
      const reopening = status === 'active' && current.status === 'done';
      const priorityChanged = priority !== undefined && priority !== current.priority;
      if (priorityChanged || reopening) { sets.push('sort_order=?'); params.push(nextSortOrder(finalPriority)); }
      sets.push('updated_at=?');
      params.push(now(), current.id);
      db.prepare(`UPDATE top_todos SET ${sets.join(', ')} WHERE id=?`).run(...params);
      if (priorityChanged) transaction(() => normalizeGroup(current.priority));
      return { id: current.id };
    },

    'todo.delete'({ id }) {
      const result = db.prepare('DELETE FROM top_todos WHERE id=?').run(Number(id));
      if (!result.changes) throw new Error('事项不存在');
      return { id: Number(id) };
    },

    /** 组内与邻居换位；到组边界即无操作，不跨组升降级。 */
    'todo.move'({ id, direction }) {
      if (direction !== 'up' && direction !== 'down') throw new Error('移动方向无效');
      const current = todoRow(id);
      if (current.status !== 'active') throw new Error('已完成的事项不能排序');
      const group = db.prepare("SELECT id FROM top_todos WHERE status='active' AND priority=? ORDER BY sort_order, id").all(current.priority);
      const index = group.findIndex((row) => row.id === current.id);
      const target = direction === 'up' ? index - 1 : index + 1;
      if (target < 0 || target >= group.length) return { id: current.id, moved: false };
      [group[index], group[target]] = [group[target], group[index]];
      transaction(() => {
        const update = db.prepare('UPDATE top_todos SET sort_order=? WHERE id=?');
        group.forEach((row, position) => update.run(position + 1, row.id));
      });
      db.prepare('UPDATE top_todos SET updated_at=? WHERE id=?').run(now(), current.id);
      return { id: current.id, moved: true };
    },

    /** 客户端扩展：整组按给定顺序重写序号，ids 必须恰好是该组当前的全部进行中事项。 */
    'todo.reorder'({ priority, ids }) {
      if (!PRIORITIES.includes(priority)) throw new Error('优先级无效');
      if (!Array.isArray(ids) || !ids.length) throw new Error('排序列表不能为空');
      const group = db.prepare("SELECT id FROM top_todos WHERE status='active' AND priority=? ORDER BY sort_order, id").all(priority).map((row) => row.id);
      const wanted = ids.map(Number);
      if (wanted.length !== group.length || new Set(wanted).size !== wanted.length || wanted.some((id) => !group.includes(id))) {
        throw new Error('排序列表与当前分组不一致');
      }
      transaction(() => {
        const update = db.prepare('UPDATE top_todos SET sort_order=?, updated_at=? WHERE id=?');
        wanted.forEach((id, index) => update.run(index + 1, now(), id));
      });
      return { priority, count: wanted.length };
    },

    /** 批量导入：按 name 全表去重（含 done），重复导入无副作用。 */
    'todo.import'({ text: raw }) {
      const items = parseTopTodoText(raw);
      let added = 0;
      let skipped = 0;
      transaction(() => {
        const existing = new Set(db.prepare('SELECT name FROM top_todos').all().map((row) => row.name));
        const insert = db.prepare('INSERT INTO top_todos(name, priority, sort_order, created_at, updated_at) VALUES(?,?,?,?,?)');
        for (const item of items) {
          if (existing.has(item.name)) { skipped += 1; continue; }
          insert.run(item.name, item.priority, nextSortOrder(item.priority), now(), now());
          existing.add(item.name);
          added += 1;
        }
      });
      return { added, skipped };
    },

    /** 手账便签升级为新 Top Todo（单向：内容快照进 name，之后两边独立演化；原便签保留）。 */
    'todo.fromDaily'({ entryId, name, priority = 'P1' }) {
      const entry = db.prepare('SELECT * FROM daily_entries WHERE id=?').get(Number(entryId));
      if (!entry) throw new Error('便签不存在');
      if (db.prepare('SELECT id FROM top_todos WHERE source_daily_entry_id=?').get(entry.id)) throw new Error('这张便签已经升级过事项');
      if (!PRIORITIES.includes(priority)) throw new Error('优先级无效');
      const title = text(name) || entry.content;
      const result = db.prepare('INSERT INTO top_todos(name, priority, sort_order, source_daily_entry_id, created_at, updated_at) VALUES(?,?,?,?,?,?)')
        .run(title, priority, nextSortOrder(priority), entry.id, now(), now());
      return { id: Number(result.lastInsertRowid) };
    },

    'todoItem.create'({ todoId, content }) {
      const body = text(content);
      if (!body) throw new Error('小行动内容不能为空');
      todoRow(todoId);
      const result = db.prepare('INSERT INTO top_todo_items(todo_id, content, created_at, updated_at) VALUES(?,?,?,?)').run(Number(todoId), body, now(), now());
      return { id: Number(result.lastInsertRowid) };
    },

    'todoItem.update'({ id, content, done }) {
      const current = db.prepare('SELECT * FROM top_todo_items WHERE id=?').get(Number(id));
      if (!current) throw new Error('小行动不存在');
      if (content !== undefined) {
        const body = text(content);
        if (!body) throw new Error('小行动内容不能为空');
        db.prepare('UPDATE top_todo_items SET content=?, updated_at=? WHERE id=?').run(body, now(), current.id);
      }
      if (done !== undefined) {
        // 勾选记完成时间，取消清空（再勾重新记时）
        db.prepare('UPDATE top_todo_items SET done=?, done_at=?, updated_at=? WHERE id=?').run(done ? 1 : 0, done ? now() : null, now(), current.id);
      }
      return { id: current.id };
    },

    'todoItem.delete'({ id }) {
      const result = db.prepare('DELETE FROM top_todo_items WHERE id=?').run(Number(id));
      if (!result.changes) throw new Error('小行动不存在');
      return { id: Number(id) };
    },

    /** 追加一条便签：自动排到当天末尾。 */
    'daily.create'({ entry_date: date, content, note }) {
      if (!DATE.test(String(date || ''))) throw new Error('日期格式无效');
      const body = text(content);
      if (!body) throw new Error('便签内容不能为空');
      const max = db.prepare('SELECT MAX(sort_order) AS m FROM daily_entries WHERE entry_date=?').get(date).m ?? 0;
      const result = db.prepare('INSERT INTO daily_entries(entry_date, content, sort_order, created_at, updated_at) VALUES(?,?,?,?,?)')
        .run(date, body, max + 1, now(), now());
      if (note !== undefined && text(note)) saveDayNote(date, note);
      return { id: Number(result.lastInsertRowid) };
    },

    'daily.update'({ id, content }) {
      const body = text(content);
      if (!body) throw new Error('便签内容不能为空');
      const result = db.prepare('UPDATE daily_entries SET content=?, updated_at=? WHERE id=?').run(body, now(), Number(id));
      if (!result.changes) throw new Error('便签不存在');
      return { id: Number(id) };
    },

    'daily.delete'({ id }) {
      const result = db.prepare('DELETE FROM daily_entries WHERE id=?').run(Number(id));
      if (!result.changes) throw new Error('便签不存在');
      return { id: Number(id) };
    },

    /** 某天的备注（日期旁边的小字，如「教师节」）。 */
    'daily.note'({ date, note }) {
      if (!DATE.test(String(date || ''))) throw new Error('日期格式无效');
      saveDayNote(date, note);
      return { date };
    },

    /** 周维度的一句话总结（week_key = 该周周一日期）。 */
    'daily.weekNote'({ weekKey, note }) {
      if (!DATE.test(String(weekKey || ''))) throw new Error('周标识无效');
      db.prepare("INSERT INTO weekly_notes(week_key, note, updated_at) VALUES(?,?,?) ON CONFLICT(week_key) DO UPDATE SET note=excluded.note, updated_at=excluded.updated_at")
        .run(weekKey, text(note), now());
      return { weekKey };
    },

    /** 批量导入手账文本：按 (日期, 内容) 去重，重复导入无副作用。 */
    'daily.import'({ text: raw }) {
      const days = parseDailyText(raw);
      let added = 0;
      let skipped = 0;
      transaction(() => {
        for (const day of days) {
          if (day.note) saveDayNote(day.date, day.note);
          const existing = new Set(db.prepare('SELECT content FROM daily_entries WHERE entry_date=?').all(day.date).map((row) => row.content));
          let max = db.prepare('SELECT MAX(sort_order) AS m FROM daily_entries WHERE entry_date=?').get(day.date).m ?? 0;
          const insert = db.prepare('INSERT INTO daily_entries(entry_date, content, sort_order, created_at, updated_at) VALUES(?,?,?,?,?)');
          for (const content of day.entries) {
            if (existing.has(content)) { skipped += 1; continue; }
            insert.run(day.date, content, ++max, now(), now());
            added += 1;
          }
        }
      });
      return { days: days.length, added, skipped };
    },

    /* ------------------------------ 求职日程 ------------------------------ */

    /**
     * 手动新建安排：message_id 留空，邮件重导的 UPSERT 不会覆盖手动事件；
     * 三个保护位全置 1 —— 手动录入即用户确认值，重读邮件不覆盖时间与状态。
     */
    'event.create'(input) {
      const company = text(input.company);
      if (!company) throw new Error('公司名称不能为空');
      if (!EVENT_TYPES.includes(input.event_type)) throw new Error('安排类型无效');
      const times = {};
      for (const key of ['start_time', 'end_time']) {
        const value = input[key] || null;
        if (value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) throw new Error('时间格式无效');
        times[key] = value;
      }
      if (times.start_time && times.end_time && Date.parse(times.end_time) < Date.parse(times.start_time)) throw new Error('结束时间不能早于开始时间');
      const result = db.prepare(`INSERT INTO events(message_id,company,position,event_type,start_time,end_time,location,status,user_overridden,time_overridden,time_verified,created_at,updated_at)
        VALUES(NULL,?,?,?,?,?,?,'pending',1,1,1,?,?)`)
        .run(company, text(input.position) || null, input.event_type, times.start_time, times.end_time, text(input.location) || null, now(), now());
      return { id: Number(result.lastInsertRowid) };
    },

    /** 改状态；scope=session 时整场共享安排一起改，已婉拒的成员保持原样。 */
    'event.status'({ id, status, scope = 'event' }) {
      if (!SCOPES.includes(scope)) throw new Error('修改范围无效');
      if (!EVENT_STATUSES.includes(status)) throw new Error('状态无效');
      const eventId = Number(id);
      if (!db.prepare('SELECT 1 FROM events WHERE id=?').get(eventId)) throw new Error('日程不存在');
      const ids = scope === 'session' ? sharedMemberIds(db, eventId) : [eventId];
      transaction(() => {
        const update = db.prepare('UPDATE events SET status=?, user_overridden=1, updated_at=? WHERE id=?');
        for (const memberId of ids) {
          const current = db.prepare('SELECT status FROM events WHERE id=?').get(memberId);
          if (!current) continue;
          // 整场共享时，别把已经单独婉拒的公司一起改回去
          if (memberId !== eventId && current.status === 'declined' && status !== 'declined') continue;
          update.run(status, now(), memberId);
        }
        syncSharedSessions(db);
      });
      return { id: eventId, ids, status };
    },

    /** 改时间：手动值等同用户确认，同时置 time_overridden 与 time_verified，重读邮件不会覆盖。 */
    'event.time'(input) {
      const { id, scope = 'event' } = input;
      if (!SCOPES.includes(scope)) throw new Error('修改范围无效');
      const eventId = Number(id);
      const existing = hydrateEvent(db, db.prepare('SELECT * FROM events WHERE id=?').get(eventId));
      if (!existing) throw new Error('日程不存在');
      const patch = {};
      for (const key of EVENT_TIME_KEYS) {
        if (!Object.hasOwn(input, key)) continue;
        const value = input[key] || null;
        if (value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) throw new Error('时间格式无效');
        patch[key] = value;
      }
      if (!Object.keys(patch).length) throw new Error('没有要修改的时间');
      const value = (key) => (Object.hasOwn(patch, key) ? patch[key] : existing[key] || null);
      const next = { start: value('start_time'), end: value('end_time'), checkIn: value('check_in_at'), closes: value('check_in_closes_at') };
      if (next.start && next.end && Date.parse(next.end) < Date.parse(next.start)) throw new Error('结束时间不能早于开始时间');
      if (next.checkIn && next.closes && Date.parse(next.closes) < Date.parse(next.checkIn)) throw new Error('签到截止不能早于签到开始');
      transaction(() => {
        const ids = scope === 'session' ? sharedMemberIds(db, eventId) : [eventId];
        const update = db.prepare('UPDATE events SET start_time=?, end_time=?, time_overridden=1, time_verified=1, updated_at=? WHERE id=?');
        const saveFacts = db.prepare('INSERT INTO mail_event_details(event_id,check_in_at,check_in_closes_at) VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET check_in_at=excluded.check_in_at, check_in_closes_at=excluded.check_in_closes_at');
        for (const memberId of ids) {
          update.run(next.start, next.end, now(), memberId);
          saveFacts.run(memberId, next.checkIn, next.closes);
        }
        syncSharedSessions(db);
      });
      return { id: eventId, patch };
    },

    /** 标记「时间识别正确」或撤销；只动 time_verified，不改时间本身。 */
    'event.verify'({ id, verified = true, scope = 'event' }) {
      if (!SCOPES.includes(scope)) throw new Error('修改范围无效');
      const eventId = Number(id);
      if (!db.prepare('SELECT 1 FROM events WHERE id=?').get(eventId)) throw new Error('日程不存在');
      transaction(() => {
        const ids = scope === 'session' ? sharedMemberIds(db, eventId) : [eventId];
        const update = db.prepare('UPDATE events SET time_verified=?, updated_at=? WHERE id=?');
        for (const memberId of ids) update.run(verified ? 1 : 0, now(), memberId);
      });
      return { id: eventId, verified: !!verified };
    },

    /** 真删除：原文保留，关联记录标记为用户忽略，重读邮件不会把安排建回来。 */
    'event.delete'({ id, scope = 'event' }) {
      if (!SCOPES.includes(scope)) throw new Error('修改范围无效');
      const eventId = Number(id);
      const result = transaction(() => {
        const ids = scope === 'session' ? sharedMemberIds(db, eventId) : [eventId];
        const sources = new Set(ids.flatMap((memberId) => db.prepare('SELECT message_id FROM mail_links WHERE event_id=?').all(memberId)
          .map((row) => row.message_id)));
        const recordLinks = ids.flatMap((memberId) => db.prepare('SELECT * FROM mail_record_events WHERE event_id=?').all(memberId));
        const suppress = db.prepare('INSERT OR REPLACE INTO mail_record_suppressions(message_id,record_key,position_key,reason) VALUES(?,?,?,?)');
        for (const link of recordLinks) suppress.run(link.message_id, link.record_key, link.position_key, '用户删除日程');
        let changes = 0;
        for (const memberId of ids) {
          changes += db.prepare('DELETE FROM events WHERE id=?').run(memberId).changes;
          db.prepare('DELETE FROM reminders_log WHERE event_id=?').run(memberId);
        }
        for (const link of recordLinks) {
          if (db.prepare('SELECT 1 FROM mail_record_events WHERE message_id=? AND record_key=?').get(link.message_id, link.record_key)) continue;
          db.prepare("UPDATE mail_records SET state='ignored',user_confirmed=1,reason=? WHERE message_id=? AND record_key=?")
            .run('用户删除此安排，原文保留', link.message_id, link.record_key);
        }
        for (const source of sources) {
          const records = db.prepare('SELECT state FROM mail_records WHERE message_id=?').all(source);
          if (records.length && records.some((row) => row.state !== 'ignored')) {
            db.prepare('UPDATE mail_messages SET state=? WHERE id=?')
              .run(records.some((row) => row.state === 'pending') ? 'pending' : 'resolved', source);
          } else if (!db.prepare('SELECT 1 FROM mail_links WHERE message_id=?').get(source)) {
            db.prepare("UPDATE mail_messages SET state='ignored',user_confirmed=1,reason=? WHERE id=?")
              .run('用户删除日程，原文保留', source);
          }
        }
        syncSharedSessions(db);
        return { changes, ids };
      });
      if (!result.changes) throw new Error('日程不存在');
      return result;
    },

    /* ------------------------------ 公司档案融合 ------------------------------ */

    /**
     * 手动补一家公司档案：接入流程后大多由邮件自动建，但名片、线下投递这类没进过邮件的也要能记。
     * 名称同时登记成别名，之后提取到同一家时能直接认到这里。
     */
    'company.create'({ name, notes }) {
      const finalName = text(name);
      if (!finalName) throw new Error('公司名称不能为空');
      if (finalName.length > 60) throw new Error('公司名称太长，最多 60 个字');
      const key = companyKey(finalName);
      if (!key) throw new Error('公司名称不能只有标点');
      if (db.prepare('SELECT id FROM companies WHERE name=?').get(finalName)) throw new Error(`已经有「${finalName}」这家公司`);
      // 写法不同但归一化后同名（全半角、空格、大小写）也算同一家，不能再建一份
      const sameKey = db.prepare('SELECT name FROM companies').all().find((row) => companyKey(row.name) === key);
      // 撞上别人的别名，说明这名字已经指向另一家；建新档只会让邮件归错，应该先融合
      const owner = hasTable('mail_company_aliases')
        ? db.prepare('SELECT c.name FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id WHERE a.alias_key=?').get(key)
        : null;
      if (sameKey && owner && owner.name === sameKey.name) {
        throw new Error(`已有名称相同的「${sameKey.name}」，且「${finalName}」已登记为「${owner.name}」的别名，先融合这两家`);
      }
      if (sameKey) throw new Error(`已有名称相同的「${sameKey.name}」，先融合这两家`);
      if (owner) throw new Error(`「${finalName}」已登记为「${owner.name}」的别名，先融合这两家再补档案`);
      return transaction(() => {
        const inserted = db.prepare("INSERT INTO companies(name,status,notes) VALUES(?,'applying',?)").run(finalName, text(notes) || null);
        const id = Number(inserted.lastInsertRowid);
        if (hasTable('mail_company_aliases')) {
          db.prepare('INSERT INTO mail_company_aliases(alias_key,company_id) VALUES(?,?) ON CONFLICT(alias_key) DO UPDATE SET company_id=excluded.company_id').run(key, id);
        }
        return { id, name: finalName };
      });
    },

    /** 改备注：公司档案里点「编辑」直接改，不动名称与别名的绑定。 */
    'company.update'({ id, notes }) {
      const company = companyRow(id);
      const value = text(notes);
      if (value.length > 500) throw new Error('备注太长，最多 500 字');
      db.prepare('UPDATE companies SET notes=? WHERE id=?').run(value || null, company.id);
      return { id: company.id, notes: value };
    },

    /**
     * 别名表归公司档案：邮件抽取和学习资料的文件名匹配共用同一份 mail_company_aliases。
     * 一个写法只能指向一家公司，撞上别家就拒绝，让用户先融合，避免两边归错。
     */
    'company.alias.add'({ id, alias }) {
      const company = companyRow(id);
      const value = text(alias);
      if (!value) throw new Error('别名不能为空');
      if (value.length > 60) throw new Error('别名太长，最多 60 个字');
      const key = companyKey(value);
      if (!key) throw new Error('别名不能只有标点');
      if (!hasTable('mail_company_aliases')) throw new Error('本地库没有别名表，先跑一次邮件同步');
      const owner = db.prepare('SELECT c.id,c.name FROM mail_company_aliases a JOIN companies c ON c.id=a.company_id WHERE a.alias_key=?').get(key);
      if (owner && Number(owner.id) !== company.id) throw new Error(`「${value}」已经是「${owner.name}」的别名，先融合这两家`);
      db.prepare('INSERT INTO mail_company_aliases(alias_key,company_id) VALUES(?,?) ON CONFLICT(alias_key) DO UPDATE SET company_id=excluded.company_id').run(key, company.id);
      return { id: company.id, alias: key };
    },

    'company.alias.remove'({ id, alias }) {
      const company = companyRow(id);
      const key = companyKey(alias);
      if (!key) throw new Error('别名不能为空');
      if (!hasTable('mail_company_aliases')) return { removed: false };
      const row = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(key);
      if (!row) return { removed: false };
      if (Number(row.company_id) !== company.id) throw new Error('这个别名不属于这家公司');
      // 公司名本身就是它的主写法，删掉会让档案自己认不出来，直接拦下。
      if (key === companyKey(company.name)) throw new Error('公司名称本身就是主写法，不能删除');
      const outcome = db.prepare('DELETE FROM mail_company_aliases WHERE alias_key=? AND company_id=?').run(key, company.id);
      return { removed: !!outcome.changes };
    },

    /**
     * 把若干「其实是同一家」的公司并到目标公司：日程、邮件、岗位流程、别名一起搬，
     * 来源公司名与它原有的别名都登记成目标公司的别名，之后新邮件按别名自动归到这里。
     * 备注、首末联系时间、最近阶段取并集；整个迁移在一条事务里，失败不留半截数据。
     */
    'company.merge'({ sourceIds, targetId, name }) {
      const target = companyRow(targetId);
      const ids = [...new Set((Array.isArray(sourceIds) ? sourceIds : [sourceIds])
        .map((value) => Number(value)).filter((value) => Number.isFinite(value)))].filter((id) => id !== target.id);
      const sources = ids.map(companyRow);
      if (!sources.length) throw new Error('请选择要融合进来的公司');
      const finalName = text(name) || target.name;
      if (finalName !== target.name) {
        // 允许改成正要被融合掉的那家公司的名字（融合后它就不存在了），其他撞名仍然拒绝
        const clash = db.prepare('SELECT id FROM companies WHERE name=? AND id<>?').get(finalName, target.id);
        if (clash && !ids.includes(clash.id)) throw new Error(`已有一家公司叫「${finalName}」，请直接融合到它`);
      }
      return transaction(() => {
        const audit = {
          target: { id: target.id, name: target.name, notes: target.notes || '', latest_stage: target.latest_stage || null, first_contact_at: target.first_contact_at || null },
          finalName,
          sources: [],
          addedAliasKeys: []
        };
        let notes = target.notes || '';
        let latestStage = target.latest_stage || null;
        let firstContact = target.first_contact_at || null;
        let eventCount = 0;
        let messageCount = 0;

        for (const source of sources) {
          const snapshot = sourceSnapshot(source);
          // 目标这边本来就有的岗位别名/证据不算冲突复制，撤销时不能把它们删掉
          const targetPositionKeys = new Set(db.prepare('SELECT alias_key FROM mail_position_aliases WHERE company_id=?').all(target.id).map((row) => row.alias_key));
          const targetEvidence = new Set(db.prepare("SELECT position_key || '|' || kind || '|' || value AS k FROM mail_company_evidence WHERE company_id=?").all(target.id).map((row) => row.k));
          snapshot.positionAliasConflicts = snapshot.positionAliases.filter((row) => targetPositionKeys.has(row.alias_key)).map((row) => row.alias_key);
          snapshot.evidenceConflicts = snapshot.evidence.filter((row) => targetEvidence.has(`${row.position_key}|${row.kind}|${row.value}`)).map((row) => `${row.position_key}|${row.kind}|${row.value}`);

          // 日程：按 id 精确搬（含文本同名未挂 id 的），文本统一成最终公司名
          for (const eventId of [...snapshot.eventIds, ...snapshot.looseEventIds]) db.prepare('UPDATE events SET company_id=?, company=? WHERE id=?').run(target.id, finalName, eventId);
          if (snapshot.messageIds.length) db.prepare('UPDATE mail_messages SET company_id=? WHERE company_id=?').run(target.id, source.id);
          if (snapshot.marks.length) db.prepare('UPDATE career_marks SET company_id=? WHERE company_id=?').run(target.id, source.id);
          if (snapshot.applicationIds.length) db.prepare('UPDATE mail_applications SET company_id=? WHERE company_id=?').run(target.id, source.id);

          // 岗位别名与证据：目标已有同键时保留目标值，其余搬过来
          const insertPosition = db.prepare('INSERT INTO mail_position_aliases(company_id,alias_key,canonical) VALUES(?,?,?) ON CONFLICT(company_id,alias_key) DO NOTHING');
          for (const row of snapshot.positionAliases) insertPosition.run(target.id, row.alias_key, row.canonical);
          db.prepare('DELETE FROM mail_position_aliases WHERE company_id=?').run(source.id);
          db.prepare('INSERT OR IGNORE INTO mail_company_evidence(company_id,position_key,kind,value) SELECT ?,position_key,kind,value FROM mail_company_evidence WHERE company_id=?').run(target.id, source.id);
          db.prepare('DELETE FROM mail_company_evidence WHERE company_id=?').run(source.id);

          // 别名整体改指向；主键冲突时以目标公司为准
          db.prepare('UPDATE OR REPLACE mail_company_aliases SET company_id=? WHERE company_id=?').run(target.id, source.id);

          notes = mergeNotes(notes, source);
          latestStage = latestStage || source.latest_stage || null;
          firstContact = earliest(firstContact, source.first_contact_at);
          eventCount += snapshot.eventIds.length + snapshot.looseEventIds.length;
          messageCount += snapshot.messageIds.length;
          audit.sources.push(snapshot);
        }

        // 先删来源公司行，再改名：否则改成某来源的名字会撞 companies.name 唯一约束
        for (const source of sources) db.prepare('DELETE FROM companies WHERE id=?').run(source.id);
        db.prepare('UPDATE companies SET name=?, notes=?, latest_stage=?, first_contact_at=? WHERE id=?')
          .run(finalName, notes || null, latestStage, firstContact, target.id);
        db.prepare('UPDATE events SET company=? WHERE company_id=?').run(finalName, target.id);

        // 名称本身也登记成别名：来源公司名、最终名、改名前的目标名，将来抽取都能认出来
        const names = [finalName, target.name, ...sources.map((source) => source.name)];
        const insertAlias = db.prepare('INSERT INTO mail_company_aliases(alias_key,company_id) VALUES(?,?) ON CONFLICT(alias_key) DO UPDATE SET company_id=excluded.company_id');
        for (const value of names) {
          const key = companyKey(value);
          if (!key) continue;
          const row = db.prepare('SELECT company_id FROM mail_company_aliases WHERE alias_key=?').get(key);
          if (!row) audit.addedAliasKeys.push(key);
          insertAlias.run(key, target.id);
        }

        const result = db.prepare('INSERT INTO company_merges(target_id, source_names, payload, created_at) VALUES(?,?,?,?)')
          .run(target.id, sources.map((source) => source.name).join(' / '), JSON.stringify(audit), now());
        return {
          mergeId: Number(result.lastInsertRowid), targetId: target.id, name: finalName,
          merged: sources.map((source) => source.name), events: eventCount, messages: messageCount
        };
      });
    },

    /** 撤销一次融合：按记录里的 id 把日程/邮件/岗位搬回重建的公司，并恢复目标公司字段。 */
    'company.mergeUndo'({ id }) {
      const record = db.prepare('SELECT * FROM company_merges WHERE id=?').get(Number(id));
      if (!record) throw new Error('融合记录不存在或已撤销');
      const audit = JSON.parse(record.payload);
      return transaction(() => {
        const target = companyRow(audit.target.id);
        // 先把目标名改回去，释放被占用的名字
        if (target.name !== audit.target.name) {
          db.prepare('UPDATE companies SET name=? WHERE id=?').run(audit.target.name, target.id);
          db.prepare('UPDATE events SET company=? WHERE company_id=?').run(audit.target.name, target.id);
        }
        for (const source of audit.sources) {
          if (db.prepare('SELECT id FROM companies WHERE id=?').get(source.id)) throw new Error(`撤销失败：「${source.name}」的档案占位已被重新使用`);
          db.prepare('INSERT INTO companies(id,name,status,first_contact_at,latest_stage,notes) VALUES(?,?,?,?,?,?)')
            .run(source.id, source.name, source.status || 'applying', source.first_contact_at || null, source.latest_stage || null, source.notes || null);
          for (const mark of source.marks || []) db.prepare('UPDATE career_marks SET company_id=? WHERE id=? AND company_id=?').run(source.id, mark, target.id);
          for (const eventId of source.eventIds) db.prepare('UPDATE events SET company_id=?, company=? WHERE id=?').run(source.id, source.name, eventId);
          for (const eventId of source.looseEventIds || []) db.prepare('UPDATE events SET company_id=NULL, company=? WHERE id=?').run(source.name, eventId);
          for (const messageId of source.messageIds) db.prepare('UPDATE mail_messages SET company_id=? WHERE id=?').run(source.id, messageId);
          for (const applicationId of source.applicationIds) db.prepare('UPDATE mail_applications SET company_id=? WHERE id=?').run(source.id, applicationId);
          const insertAlias = db.prepare('INSERT OR REPLACE INTO mail_company_aliases(alias_key,company_id) VALUES(?,?)');
          for (const key of source.aliasKeys) insertAlias.run(key, source.id);
          const insertPosition = db.prepare('INSERT OR REPLACE INTO mail_position_aliases(company_id,alias_key,canonical) VALUES(?,?,?)');
          const conflicts = new Set(source.positionAliasConflicts || []);
          for (const row of source.positionAliases) {
            insertPosition.run(source.id, row.alias_key, row.canonical);
            if (!conflicts.has(row.alias_key)) db.prepare('DELETE FROM mail_position_aliases WHERE company_id=? AND alias_key=?').run(audit.target.id, row.alias_key);
          }
          const evidenceConflicts = new Set(source.evidenceConflicts || []);
          const insertEvidence = db.prepare('INSERT OR IGNORE INTO mail_company_evidence(company_id,position_key,kind,value) VALUES(?,?,?,?)');
          for (const row of source.evidence) {
            insertEvidence.run(source.id, row.position_key, row.kind, row.value);
            if (!evidenceConflicts.has(`${row.position_key}|${row.kind}|${row.value}`)) {
              db.prepare('DELETE FROM mail_company_evidence WHERE company_id=? AND position_key=? AND kind=? AND value=?').run(audit.target.id, row.position_key, row.kind, row.value);
            }
          }
        }
        for (const key of audit.addedAliasKeys || []) db.prepare('DELETE FROM mail_company_aliases WHERE alias_key=? AND company_id=?').run(key, audit.target.id);
        db.prepare('UPDATE companies SET name=?, notes=?, latest_stage=?, first_contact_at=? WHERE id=?')
          .run(audit.target.name, audit.target.notes || null, audit.target.latest_stage, audit.target.first_contact_at, audit.target.id);
        db.prepare('DELETE FROM company_merges WHERE id=?').run(Number(id));
        return { id: Number(id), targetId: audit.target.id, restored: audit.sources.map((source) => source.name) };
      });
    },

    /* ------------------------------ 招聘机会 ------------------------------ */

    // 仅在本人确认后追加岗位，不覆盖已有备注，也不制造邮件或日程。
    'company.archive'({ id, archived }) {
      const row = companyRow(id);
      db.exec('CREATE TABLE IF NOT EXISTS career_archive(company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE)');
      if (archived) db.prepare('INSERT OR IGNORE INTO career_archive VALUES(?)').run(row.id);
      else db.prepare('DELETE FROM career_archive WHERE company_id=?').run(row.id);
      return { id: row.id };
    },

    'analysis.candidate'({ sourceId, serverId, item, fetchedAt }) {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM wechat_messages WHERE source_id=? AND server_id=? AND expired=0').get(sourceId, serverId);
        if (!row || row.fetched_at !== fetchedAt) throw new Error('聊天快照已变化或过期，请重新读取');
        const source = [row.title,row.content,row.url,row.record_items_json].filter(Boolean).join('\n');
        const fields = { msg_time: row.msg_time, server_id: serverId };
        for (const field of ['company','position','location','batch','apply_url']) {
          const value = text(item[field]);
          if (value && (!source.includes(value) || value.length > 500)) throw new Error('结果与快照不一致，请重新分析');
          fields[field] = value;
        }
        if (!fields.company || !fields.position) throw new Error('请核实公司与岗位');
        if (fields.apply_url && !/^https?:\/\/[^\s]+$/i.test(fields.apply_url)) throw new Error('链接无效');
        const key = 'ai:' + createHash('sha256').update(JSON.stringify([sourceId,serverId,fields.company,fields.position,fields.batch])).digest('hex');
        const prior = db.prepare('SELECT id FROM job_postings WHERE source_id=? AND server_id=? AND company=? AND position=?').get(sourceId, serverId,fields.company,fields.position);
        if (prior) return { existing: true };
        fields.extras = { batch: fields.batch, extractor: 'ollama-qwen3-0.6b-v1' };
        const stamp = now();
        const result = db.prepare("INSERT OR IGNORE INTO recruitment_candidates(source_id,message_id,server_id,fields_json,raw_snippet,reason,created_at,updated_at) VALUES(?,?,?,?,?,'本地模型 · 需人工核对',?,?)")
          .run(sourceId,key,serverId,JSON.stringify(fields),text(item.evidence).slice(0,240),stamp,stamp);
        return { existing: !result.changes };
      });
    },
    'application.save'({ kind, id, archive, companyId, name, role }) {
      return transaction(() => {
        const sma = kind === 'sma';
        const table = sma ? 'sma_postings' : 'job_postings';
        const before = db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(Number(id));
        if (!before) throw new Error('招聘机会已失效');
        const operation = sma ? 'smaPosting.status' : 'posting.status';
        const original = archive && companyId ? companyRow(companyId) : null;
        const previous = original && hasTable('career_marks') ? db.prepare('SELECT * FROM career_marks WHERE company_id=? ORDER BY id').all(original.id) : [];
        writer[operation]({ id, status: 'applied' });
        let company = null;
        let marks = [];
        if (archive) {
          const target = original || writer['company.create']({ name });
          if (role) writer['company.appendRole']({ id: target.id, name: target.name, role });
          writer['company.mark']({ companyId: target.id, kind, id, role });
          company = companyRow(target.id);
          marks = db.prepare('SELECT * FROM career_marks WHERE company_id=? ORDER BY id').all(target.id);
        }
        db.exec('CREATE TABLE IF NOT EXISTS application_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, posting INTEGER, snapshot TEXT)');
        const after = db.prepare('SELECT * FROM ' + table + ' WHERE id=?').get(Number(id));
        const undoId = db.prepare('INSERT INTO application_changes(kind,posting,snapshot) VALUES(?,?,?)').run(kind,Number(id),JSON.stringify({ original, previous, company, marks, status: before.status, oldTime: before.updated_at, after })).lastInsertRowid;
        return { undoId, companyId: company?.id };
      });
    },
    'application.undo'({ kind, id }) {
      return transaction(() => {
        const change = hasTable('application_changes') && db.prepare('SELECT * FROM application_changes WHERE kind=? AND posting=? ORDER BY id DESC LIMIT 1').get(kind,Number(id));
        if (!change) throw new Error('没有可撤销的新投递');
        const { original, previous, company, marks, status, oldTime, after } = JSON.parse(change.snapshot);
        const table = kind === 'sma' ? 'sma_postings' : 'job_postings';
        const check = (a,b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('记录已有后续更改，请先核对，未执行撤销'); };
        check(db.prepare('SELECT * FROM '+table+' WHERE id=?').get(Number(id)),after);
        if (company) {
          check(companyRow(company.id),company);
          check(db.prepare('SELECT * FROM career_marks WHERE company_id=? ORDER BY id').all(company.id),marks);
          db.prepare('DELETE FROM career_marks WHERE company_id=?').run(company.id);
          for (const m of previous) db.prepare('INSERT INTO career_marks(id,company_id,source,source_key,role,batch,title,marked_at) VALUES(?,?,?,?,?,?,?,?)').run(m.id,m.company_id,m.source,m.source_key,m.role,m.batch,m.title,m.marked_at);
          if (original) db.prepare('UPDATE companies SET notes=? WHERE id=?').run(original.notes,original.id);
          else {
            for (const t of ['events','mail_applications','mail_company_evidence','mail_position_aliases','career_archive','materials']) {
              if (hasTable(t) && db.prepare('PRAGMA table_info('+t+')').all().some(c=>c.name==='company_id') && db.prepare('SELECT 1 FROM '+t+' WHERE company_id=?').get(company.id)) throw new Error('新公司已有其他关联，无法整体撤销');
            }
            if (hasTable('mail_company_aliases')) {
              db.prepare('DELETE FROM mail_company_aliases WHERE company_id=? AND alias_key=?').run(company.id,companyKey(company.name));
              if (db.prepare('SELECT 1 FROM mail_company_aliases WHERE company_id=?').get(company.id)) throw new Error('新公司已有别名，无法整体撤销');
            }
            db.prepare('DELETE FROM companies WHERE id=?').run(company.id);
          }
        }
        db.prepare('UPDATE '+table+' SET status=?,updated_at=? WHERE id=?').run(status,oldTime,Number(id));
        db.prepare('DELETE FROM application_changes WHERE id=?').run(change.id);
        return { status };
      });
    },
    'company.mark'({ companyId, kind, id, role }) {
      return transaction(() => {
        const company = companyRow(companyId);
        const sma = kind === 'sma';
        const row = db.prepare(sma ? 'SELECT * FROM sma_postings WHERE id=?' : 'SELECT * FROM job_postings WHERE id=?').get(Number(id));
        if (!row || row.status !== 'applied') throw new Error('投递状态已改变，请重新确认');
        const source = sma ? 'sma' : row.source_id || 'wechat:legacy';
        const key = String((sma ? row.rid : row.message_id) || row.id);
        db.exec(`CREATE TABLE IF NOT EXISTS career_marks (
          id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id),
          source TEXT NOT NULL, source_key TEXT NOT NULL, role TEXT NOT NULL, batch TEXT NOT NULL,
          title TEXT NOT NULL, marked_at TEXT NOT NULL, UNIQUE(source, source_key, role))`);
        const roles = [...new Set(text(role).split(/[、,，;；]/).map(text).filter(Boolean))];
        if (roles.length) db.prepare("DELETE FROM career_marks WHERE source=? AND source_key=? AND company_id=? AND role=''").run(source, key, company.id);
        else if (db.prepare('SELECT 1 FROM career_marks WHERE source=? AND source_key=? AND company_id=?').get(source, key, company.id)) return { companyId };
        for (const position of roles.length ? roles : ['']) {
          const prior = db.prepare('SELECT company_id FROM career_marks WHERE source=? AND source_key=? AND role=?').get(source,key,position);
          if (prior && prior.company_id !== company.id) throw new Error('这次投递已有其他归属，请先在原档案解除');
          db.prepare('INSERT OR IGNORE INTO career_marks(company_id,source,source_key,role,batch,title,marked_at) VALUES(?,?,?,?,?,?,?)')
            .run(company.id,source,key,position,text(row.batch),text(row.company),now());
        }
        return { companyId };
      });
    },

    'company.unlink'({ id, companyId }) {
      return { removed: db.prepare('DELETE FROM career_marks WHERE id=? AND company_id=?').run(Number(id), Number(companyId)).changes };
    },

    'company.appendRole'({ id, name, role }) {
      return transaction(() => {
        const company = companyRow(id);
        if (company.name !== name) throw new Error('档案名称已变，请重新核对');
        const value = text(role);
        if (!value || value.length > 120 || /[\r\n]/.test(value)) throw new Error('请填写 120 字以内的岗位');
        const line = '已投递 · ' + value;
        const notes = company.notes || '';
        if (notes.split(/\r?\n/).includes(line)) return { id: company.id };
        const next = notes ? notes + '\n' + line : line;
        if (next.length > 500) throw new Error('档案备注已满，请整理后重试');
        db.prepare('UPDATE companies SET notes=? WHERE id=?').run(next, company.id);
        return { id: company.id };
      });
    },

    'mail.local.resolve'({ id, patch, acceptMissingPosition }) {
      const mail = createMailStore({ db });
      const row = mail.message(String(id));
      if (!row || row.state !== 'pending') throw new Error('本地邮件已处理或不存在');
      return reviewMail(db, mail, String(id), patch || {}, acceptMissingPosition === true);
    },

    'event.stage'({ id, stage }) {
      if (!['', 'first', 'second', 'hr'].includes(stage)) throw new Error('轮次无效');
      const row = db.prepare("SELECT id FROM events WHERE id=? AND event_type='interview'").get(Number(id));
      if (!row) throw new Error('没有找到该场面试');
      db.exec('CREATE TABLE IF NOT EXISTS growth_stages(event_id INTEGER PRIMARY KEY, stage TEXT NOT NULL)');
      if (!stage) db.prepare('DELETE FROM growth_stages WHERE event_id=?').run(row.id);
      else db.prepare('INSERT OR REPLACE INTO growth_stages(event_id,stage) VALUES(?,?)').run(row.id, stage);
      return { id: row.id, stage };
    },

    'posting.status'({ id, status }) {
      if (!POSTING_STATUSES.includes(status)) throw new Error('状态无效');
      const postingId = Number(id);
      const result = db.prepare('UPDATE job_postings SET status=?, updated_at=? WHERE id=?').run(status, now(), postingId);
      if (!result.changes) throw new Error('招聘记录不存在');
      return { id: postingId, status };
    },

    /** 手动捞回被过滤掉的条目：置 user_overridden，后续重算过滤不再回刷。 */
    'posting.recover'({ id }) {
      const postingId = Number(id);
      const result = db.prepare("UPDATE job_postings SET filter_status='kept', filter_reason=?, user_overridden=1, updated_at=? WHERE id=?")
        .run('手动捞回', now(), postingId);
      if (!result.changes) throw new Error('招聘记录不存在');
      return { id: postingId };
    },

    /** 校招库条目与招聘机会不是一张表，状态各自独立存。 */
    'smaPosting.status'({ id, status }) {
      if (!POSTING_STATUSES.includes(status)) throw new Error('状态无效');
      if (!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sma_postings'").get()) throw new Error('本地库没有校招库');
      const postingId = Number(id);
      const result = db.prepare('UPDATE sma_postings SET status=?, updated_at=? WHERE id=?').run(status, now(), postingId);
      if (!result.changes) throw new Error('校招库条目不存在');
      return { id: postingId, status };
    }
  };
  return writer;
}

/** 把渲染进程传来的操作名映射到写入层；返回 {ok,data} 或 {ok:false,error}，不抛错。 */
export function createDashboardWriteApi(writer) {
  return (operation, payload) => {
    if (typeof operation !== 'string' || !Object.hasOwn(writer, operation)) return { ok: false, error: '不支持的写入操作' };
    try {
      return { ok: true, data: writer[operation](payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}) };
    } catch (error) {
      return { ok: false, error: error.message || '写入失败' };
    }
  };
}
