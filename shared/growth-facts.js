import { inferFocus } from './action-facts.js';
import { DatabaseSync } from 'node:sqlite';

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function day(value) {
  return String(value || '').slice(0, 10);
}

/**
 * 把客户端主库当前业务状态翻译成成长事实。
 *
 * 成长档案过去只读 growth_facts 快照；用户新建/完成 Top Todo 后，快照不会变，
 * 成就自然也不会解锁。这里在每次读取时补一层“当前事实”，让成就跟随真实库更新。
 * id 与 server/growthBridge.js 保持一致，历史快照里的同一事项会被当前标题和重点类别覆盖。
 */
export function dashboardGrowthFacts(db, { clock = () => new Date().toISOString() } = {}) {
  if (!tableExists(db, 'top_todos')) return [];
  const current = clock();
  const at = (value) => Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.parse(current)
    ? new Date(value).toISOString()
    : current;
  const today = day(current);
  const focus = tableExists(db, 'growth_focus')
    ? new Map(db.prepare('SELECT * FROM growth_focus').all().map((row) => [row.todo_id, row.area]))
    : new Map();
  const stages = tableExists(db, 'growth_stages')
    ? new Map(db.prepare('SELECT * FROM growth_stages').all().map((row) => [row.event_id, row.stage]))
    : new Map();
  const facts = [];
  const push = (fact) => {
    fact.data = fact.data || {};
    fact.historical = day(fact.at) !== today;
    facts.push(fact);
  };
  for (const todo of db.prepare('SELECT * FROM top_todos').all()) {
    const area = focus.has(todo.id) ? focus.get(todo.id) : inferFocus(todo.name);
    const data = { title: todo.name, focusArea: area === 'none' ? '' : area };
    push({ id: `todo:${todo.id}:created`, type: 'todo.created', subject: String(todo.id), at: at(todo.created_at), data });
    if (todo.status === 'done') {
      const when = at(todo.done_at || todo.updated_at);
      push({ id: `todo:${todo.id}:done`, type: 'todo.completed', subject: String(todo.id), at: when, data });
      push({ id: `activity:todo:${todo.id}`, type: 'activity', subject: `todo:${todo.id}`, at: when, data });
    }
  }
  if (tableExists(db, 'events')) {
    for (const event of db.prepare('SELECT * FROM events').all()) {
      const data = { title: event.company, eventId: event.id, stage: stages.get(event.id) || '' };
      if (event.event_type === 'offer') {
        push({ id: `offer:${event.id}`, type: 'offer.received', subject: String(event.id), at: at(event.created_at), data });
      }
      if (event.event_type === 'interview' && event.status === 'completed') {
        push({ id: `interview:${event.id}`, type: 'interview.completed', subject: String(event.id), at: at(event.start_time || event.updated_at), data });
      }
      if (['processed', 'completed'].includes(event.status) && event.start_time && Date.parse(event.start_time) <= Date.parse(current)) {
        const start = at(event.start_time);
        const endAt = event.end_time && Date.parse(event.end_time) >= Date.parse(start) ? at(event.end_time) : start;
        push({ id: `activity:calendar:${event.id}`, type: 'activity', subject: `event:${event.id}`, at: start, endAt, data });
      }
    }
  }
  return facts;
}

/** 直接读取库并补当前事实，供主进程服务和验收脚本共用。 */
export function readGrowthFacts(file, { clock } = {}) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const stored = tableExists(db, 'growth_facts')
      ? db.prepare('SELECT * FROM growth_facts ORDER BY at DESC LIMIT 500').all().map((row) => ({
        ...row,
        data: (() => { try { return JSON.parse(row.data || '{}'); } catch { return {}; } })(),
        historical: !!row.historical,
      }))
      : [];
    return [...stored, ...dashboardGrowthFacts(db, { clock })];
  } finally {
    db.close();
  }
}
