const company = "COALESCE(e.company,json_extract(t.event_snapshot,'$.company'))";
const taskSource = 'reminder_tasks t LEFT JOIN events e ON e.id=t.event_id';
const sources = {
  messages: {
    source: 'mail_messages m',
    columns: 'm.id,m.sender,m.subject,m.received_at,m.state,m.reason,m.historical',
    date: 'm.received_at', state: 'm.state', term: "m.subject || ' ' || m.sender", key: 'm.id',
  },
  jobs: {
    source: 'mail_sync_jobs j',
    columns: 'j.*',
    date: 'j.created_at', state: 'j.state', term: 'j.account', key: 'j.rowid',
  },
  tasks: {
    source: taskSource,
    columns: `t.id,t.channel,t.event_id,t.due_at,t.state,t.reason,t.offset_minutes,t.finished_at,t.superseded_by,${company} AS company`,
    date: 't.due_at', state: 't.state', channel: 't.channel', term: company, key: 't.id',
  },
  attempts: {
    source: 'reminder_attempts a JOIN reminder_tasks t ON t.id=a.task_id LEFT JOIN events e ON e.id=t.event_id',
    columns: `a.id,a.task_id,t.event_id,a.started_at,a.finished_at,a.state,a.error,t.channel,${company} AS company`,
    date: 'a.started_at', state: 'a.state', channel: 't.channel', term: company, key: 'a.rowid',
  },
};

export function readMailHistory(db, { kind, page = 0, limit = 20, query, state, channel, from, to, taskId }) {
  const entry = Object.hasOwn(sources, kind) && sources[kind];
  if (!entry) throw new Error('历史类型不支持');
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('历史分页范围无效');
  }
  const conditions = [];
  const values = [];
  const add = (condition, value) => { conditions.push(condition); values.push(value); };
  if (query) {
    if (typeof query !== 'string' || query.length > 200) throw new Error('搜索词不能超过 200 个字符');
    add(`instr(lower(COALESCE(${entry.term},'')),lower(?))>0`, query.trim());
  }
  if (state) {
    if (typeof state !== 'string' || state.length > 50) throw new Error('历史状态无效');
    add(`${entry.state}=?`, state);
  }
  if (channel) {
    if (!entry.channel || !['browser', 'email'].includes(channel)) throw new Error('提醒渠道无效');
    add(`${entry.channel}=?`, channel);
  }
  for (const [value, operator] of [[from, '>='], [to, '<']]) {
    if (!value) continue;
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('历史筛选日期无效');
    add(`julianday(${entry.date})${operator}julianday(?)`, value);
  }
  if (from && to && Date.parse(from) >= Date.parse(to)) throw new Error('结束日期必须晚于起始日期');
  if (taskId != null && (kind === 'tasks' || kind === 'attempts')) add('t.id=?',taskId);
  const scope = `FROM ${entry.source}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${scope}`).get(...values).n;
  const count = Math.ceil(total / limit);
  const current = Math.min(page, Math.max(count - 1, 0));
  const rows = db.prepare(`SELECT ${entry.columns} ${scope} ORDER BY ${entry.date} DESC,${entry.key} DESC LIMIT ? OFFSET ?`)
    .all(...values, limit, current * limit);
  return { rows, total, count, page: current };
}
