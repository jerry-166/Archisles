import { randomUUID } from 'node:crypto';
import { inferFocus, focusLabels, setActionFacts } from '../../shared/action-facts.js';

const priorities = ['P0', 'P1', 'P2'];
const now = () => new Date().toISOString();
function text(value, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(`内容不能为空，且不能超过 ${max} 字`);
  return value.trim();
}
function priority(value = 'P1') {
  if (!priorities.includes(value)) throw new Error('优先级必须为 P0、P1 或 P2');
  return value;
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new Error('日期无效');
  return value;
}
function find(rows, id) {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error('记录不存在，可能已经删除');
  return row;
}
const order = (a, b) => a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
function group(data, level) { return data.todos.filter((t) => t.status === 'active' && t.priority === level).sort(order); }
function normalize(data, level) { group(data, level).forEach((t, index) => { t.sort_order = index; }); }
function addTodo(data, payload, source = null) {
  const level = priority(payload.priority);
  const row = { id: randomUUID(), name: text(payload.name, 200), priority: level, status: 'active', done_at: null,
    source_daily_entry_id: source, sort_order: group(data, level).length, items: [], created_at: now(), updated_at: now(), focus_area: payload.focus_area ?? inferFocus(payload.name) };
  if (row.focus_area !== '' && !Object.hasOwn(focusLabels, row.focus_area)) throw new Error('重点提升分类无效');
  data.todos.push(row);
  setActionFacts(data, row);
  return row;
}

export async function createPlugin(ctx) {
  await ctx.initialize({ version: 1, entries: [], todos: [] });
  const initial = ctx.read();
  if (initial?.version !== 1 || !Array.isArray(initial.entries) || !Array.isArray(initial.todos)) throw new Error('行动工作台数据格式不受支持');
  if (!Array.isArray(initial.facts)) await ctx.mutate((data) => { data.facts = []; for (const todo of data.todos) setActionFacts(data, todo, true); });
  const mutate = (fn) => ctx.mutate((data, effects) => {
    const result = fn(data, effects);
    effects.emit('action-workbench.changed', { at: now() });
    return result;
  });
  const commands = {
    'daily.create': (payload) => mutate((data) => {
      const row = { id: randomUUID(), date: date(payload.date), content: text(payload.content), created_at: now(), updated_at: now() };
      data.entries.push(row); return row;
    }),
    'daily.update': (payload) => mutate((data) => {
      const row = find(data.entries, payload.id); row.content = text(payload.content); row.updated_at = now(); return row;
    }),
    'daily.delete': (payload) => mutate((data) => { find(data.entries, payload.id); data.entries = data.entries.filter((e) => e.id !== payload.id); }),
    'daily.annotation': ({ date: day, content }) => mutate((data) => {
      const key = date(day);
      if (typeof content !== 'string' || content.length > 500) throw new Error('小注脚不能超过 500 字');
      data.annotations ||= {};
      if (content.trim()) data.annotations[key] = content.trim();
      else delete data.annotations[key];
    }),
    'daily.promote': (payload) => mutate((data) => {
      const entry = find(data.entries, payload.id);
      if (data.todos.some((t) => t.source_daily_entry_id === entry.id)) throw new Error('这张便签已经升级为 Top Todo');
      return addTodo(data, { name: payload.name ?? entry.content.slice(0, 200), priority: payload.priority }, entry.id);
    }),
    'todo.create': (payload) => mutate((data) => addTodo(data, payload)),
    'todo.update': (payload) => mutate((data, effects) => {
      const row = find(data.todos, payload.id);
      const oldPriority = row.priority, oldStatus = row.status;
      if (payload.name !== undefined) row.name = text(payload.name, 200);
      if (payload.priority !== undefined) row.priority = priority(payload.priority);
      if (payload.focus_area !== undefined) {
        if (payload.focus_area !== '' && !Object.hasOwn(focusLabels, payload.focus_area)) throw new Error('重点提升分类无效');
        row.focus_area = payload.focus_area;
      }
      if (payload.material_ids !== undefined) {
        const ids = payload.material_ids;
        if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== 'string')) throw new Error('资料关联无效');
        const known = new Set(ctx.collect('growth.sources').filter((source) => source.kind === 'material' && !source.missing).map((source) => source.id));
        if (ids.some((id) => !known.has(id) && !row.material_ids?.includes(id))) throw new Error('有资料已不存在，请重新选择');
        row.material_ids = [...new Set(ids)];
      }
      if (payload.status !== undefined) {
        if (!['active', 'done'].includes(payload.status)) throw new Error('事项状态无效');
        row.status = payload.status;
      }
      if (row.status !== oldStatus) {
        row.done_at = row.status === 'done' ? now() : null;
        if (row.status === 'done') {
          effects.emit('todo.completed', {
            id: row.id, title: row.name, at: row.done_at,
            itemCount: row.items.length, completedItemCount: row.items.filter((item) => item.done).length,
          });
          if (ctx.config().notifyOnComplete) effects.notify('重点事项已完成', row.name, { pageId: 'todos', recordId: row.id });
        }
      }
      if ((row.priority !== oldPriority || row.status !== oldStatus) && row.status === 'active') row.sort_order = Math.max(-1, ...data.todos.filter((t) => t.id !== row.id && t.status === 'active' && t.priority === row.priority).map((t) => t.sort_order)) + 1;
      normalize(data, oldPriority); normalize(data, row.priority);
      setActionFacts(data, row);
      row.updated_at = now(); return row;
    }),
    'todo.delete': (payload) => mutate((data) => { const row = find(data.todos, payload.id); data.todos = data.todos.filter((t) => t.id !== row.id); normalize(data, row.priority); }),
    'todo.move': (payload) => mutate((data) => {
      const row = find(data.todos, payload.id);
      if (row.status !== 'active') throw new Error('已完成事项不能排序');
      if (!['up', 'down'].includes(payload.direction)) throw new Error('排序方向无效');
      const rows = group(data, row.priority), index = rows.findIndex((t) => t.id === row.id);
      const target = index + (payload.direction === 'up' ? -1 : 1);
      if (target >= 0 && target < rows.length) [rows[index], rows[target]] = [rows[target], rows[index]];
      rows.forEach((t, i) => { t.sort_order = i; });
    }),
    'todo.reorder': (payload) => mutate((data) => {
      const row = find(data.todos, payload.id), level = priority(payload.priority);
      if (row.status !== 'active') throw new Error('已完成事项不能排序');
      const target = group(data, level).filter((item) => item.id !== row.id);
      let index = target.length;
      if (payload.anchorId != null) {
        index = target.findIndex((item) => item.id === payload.anchorId);
        if (index < 0 || !['before', 'after'].includes(payload.placement)) throw new Error('排序位置已变化，请重新拖动');
        if (payload.placement === 'after') index++;
      }
      const oldLevel = row.priority;
      row.priority = level;
      row.updated_at = now();
      target.splice(index, 0, row);
      target.forEach((item, position) => { item.sort_order = position; });
      if (oldLevel !== level) normalize(data, oldLevel);
      return { priority: level, position: index + 1 };
    }),
    'item.create': (payload) => mutate((data) => {
      const todo = find(data.todos, payload.todo_id);
      const row = { id: randomUUID(), content: text(payload.content), done: false, done_at: null, created_at: now(), updated_at: now() };
      todo.items.push(row); todo.updated_at = now(); return row;
    }),
    'item.update': (payload) => mutate((data, effects) => {
      const row = find(data.todos.flatMap((t) => t.items), payload.id);
      if (payload.content !== undefined) row.content = text(payload.content);
      if (payload.done !== undefined) {
        if (typeof payload.done !== 'boolean') throw new Error('子项完成状态无效');
        if (row.done !== payload.done) {
          row.done_at = payload.done ? now() : null;
          if (payload.done) effects.emit('item.completed', { id: row.id, title: row.content, at: row.done_at });
        }
        row.done = payload.done;
      }
      row.updated_at = now(); return row;
    }),
    'item.delete': (payload) => mutate((data) => {
      const todo = data.todos.find((t) => t.items.some((item) => item.id === payload.id));
      if (!todo) throw new Error('子项不存在');
      todo.items = todo.items.filter((item) => item.id !== payload.id);
    }),
  };
  return {
    commands,
    providers: {
      'growth.facts': () => ctx.read().facts || [],
      'growth.sources': () => ctx.read().todos.map((todo) => ({ kind: 'todo', id: todo.id, title: todo.name, pluginId: 'action-workbench', pageId: 'todos' })),
    },
    snapshot() {
      const data = ctx.read();
      data.entries.sort((a, b) => b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id));
      data.todos.sort((a, b) => {
        if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
        return a.status === 'done' ? b.done_at.localeCompare(a.done_at) || a.id.localeCompare(b.id) : priorities.indexOf(a.priority) - priorities.indexOf(b.priority) || order(a, b);
      });
      return data;
    },
    dispose() {},
  };
}
