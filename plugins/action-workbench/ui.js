import { h, button, field, input, select, localDate, dateLabel, prioritySelect, pageHeader, empty, dialogForm, confirmDelete, pageSlice, pageControls } from '../../shared/ui.js';
import { createCompletionMessage } from '../../shared/completion-copy.js';
import { focusLabels, inferFocus } from '../../shared/action-facts.js';
import { icon } from '../../renderer/v030/icons.js';
import { protoButton, showPopover } from '../../renderer/v030/shell-parts.js';
import { bindTodoOrder, inlineText, layoutNotes } from './interaction.js';

const nextCompletionMessage = createCompletionMessage();
const tones = { P0: 'red', P1: 'amber', P2: 'blue' };
const noteColors = [
  ['#fff3b0', '#ebce6b', '-1deg'], ['#cde7fd', '#93c5f5', '.8deg'], ['#ffd9e2', '#f2a9be', '-.6deg'],
  ['#e4f3cf', '#acd184', '.6deg'], ['#e9def9', '#c3afeb', '-.5deg'],
];

export function mount(root, context) {
  const { data, pageId, uiState, run, toast } = context;
  uiState.pendingItems ||= new Set();
  const target = context.locate ? context.recordId : undefined;
  if (pageId === 'todos' && target) {
    uiState.expanded = [...new Set([...(uiState.expanded || []), target])];
    const todo = data.todos.find((row) => row.id === target);
    if (todo) {
      if (uiState.todoPriority && uiState.todoPriority !== todo.priority) uiState.todoPriority = '';
      if (uiState.todoStatus && uiState.todoStatus !== todo.status) uiState.todoStatus = '';
      if (todo.status === 'done') uiState.showDone = true;
    }
  }
  if (pageId === 'daily' && target) {
    const entry = data.entries.find((row) => row.id === target);
    if (entry) {
      uiState.date = entry.date;
      uiState.journalMonth = entry.date.slice(0, 7);
    }
  }
  const safeRun = async (command, payload, message) => {
    const result = await run(command, payload);
    if (message) toast(message);
    return result;
  };
  const editTodo = (todo) => dialogForm({
    title: '编辑重点事项',
    content: h('div', { className: 'form-stack' }, field('事项名称', input('name', todo.name, { required: true, maxlength: 200 })), field('优先级', prioritySelect('priority', todo.priority)), field('成长标签', select('focus_area', todo.focus_area ?? inferFocus(todo.name), [['', '普通事项'], ...Object.entries(focusLabels)])), h('p', { className: 'muted tiny' }, '标签用于记录开始关注和完成整理，不推断实际能力。可按事项的实际用途调整。')),
    onSave: (values) => safeRun('todo.update', { id: todo.id, ...values }, '事项已更新'),
  });
  const newTodo = () => dialogForm({
    title: '新建重点事项', initialFocus: 'empty', description: '把需要持续推进的事情放在这里，再逐步拆成小行动。',
    content: h('div', { className: 'form-stack' }, field('事项名称', input('name', '', { required: true, maxlength: 200, placeholder: '例如：把项目经历讲清楚' })), field('优先级', prioritySelect())),
    onSave: (values) => safeRun('todo.create', values, '新的重点，已记下'), submitLabel: '创建事项',
  });
  const execute = (fn) => async () => { try { await fn(); } catch (e) { toast(e.message, true); } };
  function quickEntry(key, label, caption, create, additional, className) {
    const field = input(key, '', { className: 'control', required: true, maxlength: key === 'todo-title' ? 200 : 2000, placeholder: label, 'aria-label': label, 'data-draft': true });
    const submit = h('button', { type: 'submit', className: 'btn primary', disabled: !!uiState[key] }, caption);
    const form = h('form', { className, async onSubmit(event) {
      event.preventDefault();
      if (uiState[key] || !field.value.trim()) return;
      uiState[key] = true;
      submit.disabled = true;
      const draft = field.value;
      const clear = () => {
        uiState[key] = false;
        const current = document.querySelector(`main input[name="${key}"]`);
        if (current?.value === draft && context.isCurrent()) current.value = '';
      };
      try { await create(draft, clear); }
      catch (error) { toast(error.message, true); }
      finally {
        uiState[key] = false;
        const current = document.querySelector(`main input[name="${key}"]`);
        if (current?.form && context.isCurrent()) current.form.querySelector('button[type="submit"]').disabled = false;
      }
    } }, key === 'todo-title' && icon('plus', 14), field, additional, submit);
    return form;
  }
  function todoCard(todo, group, index) {
    const completed = todo.status === 'done';
    const expanded = !!uiState.expanded?.includes(todo.id);
    const toggle = button(expanded ? '▾' : '▸', () => {
      uiState.expanded ||= [];
      uiState.expanded = expanded ? uiState.expanded.filter((id) => id !== todo.id) : [...uiState.expanded, todo.id];
      context.refresh();
    }, { className: 'icon-button', 'aria-label': `${expanded ? '收起' : '展开'}${todo.name}`, 'aria-expanded': expanded });
    const progress = todo.items.filter((item) => item.done).length;
    const library = context.pluginData?.('learning-materials');
    const linked = library?.materials.filter((material) => todo.material_ids?.includes(material.id)) || [];
    const chooseMaterials = () => {
      const existing = new Set(todo.material_ids || []);
      const materials = library.materials.filter((material) => !material.missing || existing.has(material.id));
      const editable = new Set(materials.map((material) => material.id));
      const options = materials.map((material) => h('label', { className: 'setting-toggle' }, h('input', { type: 'checkbox',
        name: 'related-material', value: material.id, checked: existing.has(material.id) }), material.title));
      const content = h('div', { className: 'form-stack' }, options.length ? options : h('p', {}, '暂无可选择的本地资料。'));
      dialogForm({ title: '关联学习资料', description: todo.name, content, onSave: options.length ? () => {
        const saved = [...content.querySelectorAll('input:checked')].map((control) => control.value);
        return run('todo.update', { id: todo.id, material_ids: [...existing].filter((id) => !editable.has(id)).concat(saved) });
      } : undefined });
    };
    const title = inlineText(context, { id: todo.id, value: todo.name, label: '编辑事项名称', className: 'todo-title',
      onSave: (name) => run('todo.update', { id: todo.id, name }) });
    const priority = button(todo.priority, () => {
      const close = showPopover(priority, ['P0', 'P1', 'P2'].map((level) => button(level, () => {
        close();
        return execute(() => run('todo.update', { id: todo.id, priority: level }))();
      })));
    }, { className: `tag prio ${tones[todo.priority]}`, 'aria-label': `调整${todo.name}的优先级` });
    const deleteTodo = () => confirmDelete('删除重点事项', `“${todo.name}”及其子项将被删除，原手账便签会保留。`, () => safeRun('todo.delete', { id: todo.id }, '事项已删除'));
    const more = protoButton(icon('more', 14), () => {
      const action = (name, operation, disabled = false) => button(name, () => { close(); return operation(); }, { disabled });
      const close = showPopover(more, [
        action('编辑事项', () => editTodo(todo)),
        library && action('关联学习资料', chooseMaterials),
        !completed && action('上移', execute(() => run('todo.move', { id: todo.id, direction: 'up' })), index === 0),
        !completed && action('下移', execute(() => run('todo.move', { id: todo.id, direction: 'down' })), index === group.length - 1),
        action('删除事项', deleteTodo),
      ]);
    }, 'small ghost icon-only', { 'aria-label': '事项更多操作' });
    const actions = h('div', { className: 'row-actions' },
      protoButton(completed ? '重新打开' : icon('check', 14), execute(() => safeRun('todo.update', { id: todo.id, status: completed ? 'active' : 'done' }, completed ? '事项已重新打开' : context.preferences?.completionToasts === false ? null : nextCompletionMessage())), 'small ghost', { 'aria-label': `${completed ? '重新打开' : '完成'}${todo.name}` }), more);
    const card = h('article', { className: `card todo-card ${completed ? 'completed' : ''}`, 'data-record-id': todo.id },
      h('div', { className: 'todo-summary' },
        !completed && h('button', { type: 'button', className: 'todo-drag-handle', 'aria-label': `拖动排序 ${todo.name}`, title: '拖动排序' }, '⋮⋮'),
        toggle, priority,
        h('div', { className: 'todo-main row-main' }, h('div', { className: 'row-title' }, title), h('div', { className: 'todo-meta row-meta' }, `${progress} / ${todo.items.length} 个小行动已完成`, h('span', { className: 'source-tag' }, `成长标签：${focusLabels[todo.focus_area ?? inferFocus(todo.name)] || '普通事项'}`),
          todo.source_daily_entry_id && button('来自手账', () => context.navigate({ pluginId: 'action-workbench', pageId: 'daily', recordId: todo.source_daily_entry_id }, { remember: true }),
            { className: 'text-link tiny', 'aria-label': '查看手账来源' }),
          linked.length > 0 && h('span', { className: 'material-hint', tabindex: '0' }, `关联 ${linked.length} 篇资料`,
            h('span', { className: 'material-peek' }, linked.slice(0, 6).map((row) => button(row.title, () => context.navigate({
              pluginId: 'learning-materials', pageId: 'materials', recordId: row.id,
            }, { remember: true }), { className: 'text-link' })))))), actions));
    if (expanded) {
      const list = h('div', { className: 'item-list', tabindex: todo.items.length > 5 ? '0' : null, 'aria-label': `${todo.name}的小行动` });
      for (const item of todo.items) {
        list.append(h('div', { className: `item-row subtask ${item.done ? 'done' : ''}`, 'data-view-key': item.id }, h('input', { type: 'checkbox', checked: item.done, 'aria-label': `完成子项：${item.content}`, 'data-focus-key': 'complete-item', async onChange(event) {
          const control = event.target;
          try { await run('item.update', { id: item.id, done: control.checked }); }
          catch (error) { control.checked = item.done; toast(error.message, true); }
        } }),
          inlineText(context, { id: item.id, value: item.content, label: '编辑小行动', className: `item-content ${item.done ? 'is-done' : ''}`, multiline: true,
            onSave: (content) => run('item.update', { id: item.id, content }) }),
          item.done_at && h('span', { className: 'tiny muted' }, new Date(item.done_at).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })),
          button('×', () => confirmDelete('删除小行动', '删除后不会影响其他子项。', () => run('item.delete', { id: item.id })), { className: 'icon-button subtle', 'aria-label': `删除子项：${item.content}` })));
      }
      const add = input('content', '', { required: true, maxlength: 2000, placeholder: '记一笔进展，或添加下一步行动…', 'aria-label': `为${todo.name}添加小行动`, 'data-draft': true, 'data-focus-key': 'new-item' });
      const pending = uiState.pendingItems.has(todo.id);
      const addButton = h('button', { type: 'submit', disabled: pending, 'aria-busy': pending || null }, '添加');
      const error = h('p', { className: 'form-error', role: 'alert' });
      const form = h('form', { className: 'item-add', onSubmit: async (event) => {
        event.preventDefault(); if (uiState.pendingItems.has(todo.id)) return;
        uiState.pendingItems.add(todo.id);
        addButton.disabled = true;
        addButton.setAttribute('aria-busy', 'true');
        const draft = add.value;
        let committed = false;
        try {
          await run('item.create', { todo_id: todo.id, content: draft }, () => {
            committed = true;
            uiState.pendingItems.delete(todo.id);
            const current = [...document.querySelectorAll('main [data-record-id]')].find((node) => node.dataset.recordId === todo.id)?.querySelector('[data-draft]');
            if (current?.value === draft) current.value = '';
          });
        } catch (e) {
          error.textContent = e.message;
          if (!error.isConnected) toast(e.message, true);
        } finally {
          uiState.pendingItems.delete(todo.id);
          addButton.disabled = false;
          addButton.removeAttribute('aria-busy');
          if (!committed && !addButton.isConnected) context.refresh();
        }
      } }, add, addButton);
      card.append(h('div', { className: 'todo-detail' }, list, form, error));
    }
    return card;
  }
  function renderTodos() {
    const active = data.todos.filter((t) => t.status === 'active'), done = data.todos.filter((t) => t.status === 'done');
    const header = pageHeader('行动工作台 / 重点事项', 'Top Todo', '把重要的事向前推进，展开记录每一步');
    root.append(header);
    root.append(h('div', { className: 'chips todo-overview' }, h('span', { className: 'tag' }, h('strong', {}, active.length), ' 进行中'),
      h('span', { className: 'tag red' }, h('strong', {}, active.filter((todo) => todo.priority === 'P0').length), ' P0'),
      h('span', { className: 'tag green' }, h('strong', {}, done.length), ' 已完成')));
    const quickPriority = select('quickPriority', uiState.quickPriority || 'P1', ['P0', 'P1', 'P2'].map((level) => [level, level]),
      { className: 'control', 'aria-label': '新事项优先级', onChange: (event) => { uiState.quickPriority = event.target.value; } });
    root.append(quickEntry('todo-title', '输入重点事项，Enter 连续添加…', '添加',
      (name, committed) => run('todo.create', { name, priority: quickPriority.value }, committed), quickPriority, 'quick-create todo-create v030-sticky'));
    if (!data.todos.length) { root.append(empty('从一件重要的事开始', '直接创建重点事项，也可以把每日手账中的便签升级过来。', button('创建第一个事项', newTodo))); return; }
    if (target && !data.todos.some((todo) => todo.id === target)) root.append(h('p', { className: 'warning-banner', role: 'status' }, '来源事项已删除或暂时不可用。'));
    const groups = [['P0', '优先处理', '先把精力留给它们'], ['P1', '重要事项', '值得认真推进的事情'], ['P2', '持续推进', '为下一步留一点空间']];
    const setFilter = (key) => (event) => {
      uiState[key] = event.target.value;
      uiState.todoPages = {};
      context.refresh();
    };
    const query = input('todoSearch', uiState.todoQuery || '', { className: 'control', type: 'search', placeholder: '搜索事项或小行动…', 'aria-label': '搜索事项或小行动' });
    query.addEventListener('input', () => { uiState.todoQuery = query.value; uiState.todoPages = {}; context.refresh(); });
    const density = context.preferences.density || 'comfortable';
    root.append(h('div', { className: 'filter-card' }, h('div', { className: 'filter-row todo-filters' }, query,
      select('todoPriority', uiState.todoPriority || '', [['', '全部优先级'], ...groups.map(([key, name]) => [key, `${key} · ${name}`])], { 'aria-label': '事项优先级', onChange: setFilter('todoPriority') }),
      select('todoStatus', uiState.todoStatus || '', [['', '全部状态'], ['active', '进行中'], ['done', '已完成']], { 'aria-label': '事项状态', onChange: setFilter('todoStatus') }),
      h('span', { className: 'spacer' }), h('div', { className: 'segment' }, [['comfortable', '舒适'], ['compact', '紧凑']].map(([mode, title]) =>
        button(title, () => context.setPreference({ density: mode }), { className: density === mode ? 'active' : '', 'aria-pressed': density === mode }))),
      protoButton('清空筛选', () => { Object.assign(uiState, { todoPriority: '', todoStatus: '', todoQuery: '', todoPages: {} }); context.refresh(); }, 'ghost small'))));
    uiState.todoPages ||= {};
    const renderPage = (section, rows, key, label, sortable = false) => {
      const result = pageSlice(rows, uiState.todoPages[key], 20, target ?? context.returnRecordId);
      uiState.todoPages[key] = result.page;
      const stack = h('div', { className: 'stack todo-stack', 'data-priority-group': sortable ? key : null });
      result.rows.forEach((todo, index) => stack.append(todoCard(todo, rows, index + result.page * 20)));
      if (!rows.length) stack.append(h('div', { className: 'todo-empty-drop' }, `移到 ${key}`));
      else if (sortable) stack.append(h('div', { className: 'todo-drop-zone', 'aria-hidden': 'true' }));
      section.append(stack);
      const pagination = pageControls(result, (page) => {
        uiState.todoPages[key] = page;
        return context.refresh();
      }, `${label}分页`);
      if (pagination) section.append(pagination);
    };
    const priority = uiState.todoPriority;
    const term = (uiState.todoQuery || '').trim().toLowerCase();
    const matches = (todo) => [todo.name, ...todo.items.map((item) => item.content)].some((value) => value.toLowerCase().includes(term));
    if (uiState.todoStatus !== 'done') for (const [level, name, hint] of groups) {
      if (priority && priority !== level) continue;
      const rows = active.filter((t) => t.priority === level && matches(t));
      const section = h('section', { className: `priority-section ${rows.length ? '' : 'hidden-priority'}`, 'data-priority-section': level, 'aria-label': `${level} ${name}` },
        h('div', { className: 'group-head' }, h('span', { className: `tag ${tones[level]}` }, level), h('h3', {}, name),
          h('span', { className: 'count' }, `${rows.length} 项`), h('span', { className: 'line' })));
      renderPage(section, rows, level, name, true);
      root.append(section);
    }
    const completed = done.filter((todo) => (!priority || todo.priority === priority) && matches(todo));
    if (uiState.todoStatus !== 'done' && !active.some((todo) => (!priority || todo.priority === priority) && matches(todo))) {
      root.append(empty('没有符合条件的进行中事项', '调整筛选或添加重点事项。'));
    }
    if (uiState.todoStatus !== 'active' && completed.length) {
      const title = `已完成的事项 · ${completed.length}`;
      const details = uiState.todoStatus === 'done' ? h('section', { className: 'done-section' }, h('h2', {}, title))
        : h('details', { className: 'done-section', open: uiState.showDone }, h('summary', { 'data-focus-key': 'completed-todos' }, title));
      if (details.tagName === 'DETAILS') details.addEventListener('toggle', () => { if (details.isConnected) uiState.showDone = details.open; });
      renderPage(details, completed, 'done', '已完成事项');
      root.append(details);
    } else if (uiState.todoStatus === 'done') {
      root.append(empty('没有符合条件的已完成事项', '可切换优先级或查看其他状态。'));
    }
  }
  function renderDaily() {
    uiState.date ||= localDate();
    const selectedDate = uiState.date;
    const entries = data.entries.filter((entry) => entry.date === selectedDate);
    uiState.journalMonth ||= selectedDate.slice(0, 7);
    const month = uiState.journalMonth;
    const counts = new Map(), bySource = new Map(data.todos.filter((todo) => todo.source_daily_entry_id).map((todo) => [todo.source_daily_entry_id, todo]));
    for (const entry of data.entries) counts.set(entry.date, (counts.get(entry.date) || 0) + 1);
    const day = (value) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
    const showDate = (date) => {
      uiState.date = date;
      uiState.journalMonth = date.slice(0, 7);
      uiState.journalPage = 0;
    };
    const showMonth = (value) => {
      const firstDate = data.entries.find((entry) => entry.date.startsWith(value + '-'))?.date;
      showDate(firstDate || `${value}-01`);
      context.refresh();
    };
    const moveMonth = (offset) => {
      const date = new Date(`${month}-01T12:00:00`);
      date.setMonth(date.getMonth() + offset);
      showMonth(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`);
    };
    const selectDay = (date) => { showDate(date); context.refresh(); };
    const monthly = new Date(`${month}-01T12:00`);
    const start = (monthly.getDay() + 6) % 7;
    const days = new Date(monthly.getFullYear(), monthly.getMonth() + 1, 0).getDate();
    const monthTotal = [...counts].filter(([key]) => key.startsWith(month + '-')).reduce((sum, [, count]) => sum + count, 0);
    const yesterday = new Date(`${localDate()}T12:00`);
    if (!counts.has(localDate())) yesterday.setDate(yesterday.getDate() - 1);
    let streak = 0;
    while (counts.has(day(yesterday))) { streak++; yesterday.setDate(yesterday.getDate() - 1); }
    const weekly = () => {
      const start = new Date(`${selectedDate}T12:00`);
      start.setDate(start.getDate() - (start.getDay() + 6) % 7);
      const week = Array.from({ length: 7 }, (_, index) => { const date = new Date(start); date.setDate(date.getDate() + index); return day(date); });
      const rows = data.entries.filter((entry) => week.includes(entry.date));
      const close = dialogForm({ title: '本周手账周报', description: `${week[0]} — ${week.at(-1)}`,
        content: h('div', { className: 'form-stack' }, h('p', {}, `已记 ${week.filter((date) => counts.has(date)).length} 天 · ${rows.length} 张便签 · 升级 ${rows.filter((entry) => bySource.has(entry.id)).length} 项`),
          week.map((date) => protoButton(`${dateLabel(date)} · ${counts.get(date) || 0} 张`, () => { close(); selectDay(date); }))),
      });
    };
    const annotation = () => dialogForm({ title: '编辑这一天的小注脚', description: dateLabel(selectedDate),
      content: field('小注脚', input('content', data.annotations?.[selectedDate] || '', { maxlength: 500 })),
      onSave: ({ content }) => run('daily.annotation', { date: selectedDate, content }),
    });
    root.append(pageHeader('行动工作台 / 每日手账', '每日手账', '月历只负责找日子，屏幕主要留给你的便签'));
    const monthInput = input('journalMonth', month, {
      type: 'month', 'aria-label': '手账月份', onChange: ({ target: monthInput }) => { if (monthInput.value) showMonth(monthInput.value); },
    });
    const upgradedCount = entries.filter((entry) => bySource.has(entry.id)).length;
    root.append(h('section', { className: 'journal-overview' },
      h('div', { className: 'journal-month' }, h('div', { className: 'journal-month-head' },
        protoButton('‹', () => moveMonth(-1), 'small ghost', { 'aria-label': '上个月' }), monthInput,
        protoButton('›', () => moveMonth(1), 'small ghost', { 'aria-label': '下个月' })),
      h('div', { className: 'journal-weekdays' }, ['一', '二', '三', '四', '五', '六', '日'].map((value) => h('span', {}, value))),
      h('div', { className: 'journal-month-grid' },
        Array.from({ length: start }, () => h('span', { className: 'journal-month-blank' })),
        Array.from({ length: days }, (_, index) => {
          const key = `${month}-${String(index + 1).padStart(2, '0')}`, count = counts.get(key) || 0;
          return button(h('span', {}, index + 1), () => selectDay(key), { className: `journal-month-day ${count ? `lv${Math.min(4, count)}` : ''} ${key === selectedDate ? 'selected' : ''}`,
            'aria-label': `${key} · ${count} 张便签`, 'aria-pressed': key === selectedDate });
        })),
      h('div', { className: 'journal-month-foot' }, h('span', {}, `本月 ${monthTotal} 张`), h('span', {}, `连续记录 ${streak} 天`))),
      h('div', { className: 'journal-day-panel' },
        h('div', { className: 'journal-day-top' }, h('div', {}, h('h2', {}, dateLabel(selectedDate)),
          h('p', {}, `${entries.length} 条记录 · ${upgradedCount} 条已升级为 Top Todo`)),
        h('div', { className: 'app-actions' }, protoButton('日志本', context.showLogbook, 'small ghost'),
          protoButton('周报', weekly, 'small ghost'), protoButton('回到今天', () => selectDay(localDate()), 'small ghost'))),
        h('div', { className: 'journal-stats-inline' }, [['当日便签', entries.length], ['长成事项', upgradedCount], ['连续天数', streak]].map(([label, count]) =>
          h('span', {}, h('strong', {}, count), label))),
        h('div', { className: 'journal-day-quote' }, h('span', {}, data.annotations?.[selectedDate] || '小注脚'),
          protoButton('编辑', annotation, 'small ghost')))));
    root.append(quickEntry('journal-content', '这一天干了啥？写一句，回车贴上去 ✍️', '贴上去 📌',
      (content, committed) => run('daily.create', { date: selectedDate, content }, () => { uiState.journalPage = 0; committed(); }),
      h('span', { className: 'tag blue' }, dateLabel(selectedDate)), 'quick-create journal-create journal-compose journal-compose-line v030-sticky'));
    if (target && !data.entries.some((entry) => entry.id === target)) root.append(h('p', { className: 'warning-banner', role: 'status' }, '原手账已删除，仍可返回重点事项。'));
    root.append(h('div', { className: 'journal-notes-head' }, h('h3', {}, '这一天的便签 ', h('span', {}, `${entries.length} 张`))));
    if (!entries.length) { root.append(empty('这一天还没有便签', '写一句贴上去吧。')); return () => {}; }
    const cards = h('div', { className: 'journal-grid' });
    const result = pageSlice(entries, uiState.journalPage, 20, target ?? context.returnRecordId);
    uiState.journalPage = result.page;
    for (const [index, entry] of result.rows.entries()) {
      const upgraded = bySource.get(entry.id);
      const colorIndex = entry.id.split('').reduce((sum, char) => sum + char.charCodeAt(0), 0) % noteColors.length;
      const [paper, edge, tilt] = noteColors[colorIndex];
      const note = h('article', { className: 'note-card', 'data-entry-id': entry.id },
          upgraded ? button('🎯', () => context.navigate({ pluginId: 'action-workbench', pageId: 'todos', recordId: upgraded.id }, { remember: true }),
            { className: 'note-target', 'aria-label': '查看升级后的 Top Todo' }) : button('↑', () => dialogForm({
            title: '升级为 Top Todo', description: '便签会保留。升级后，便签与重点事项各自维护。',
            content: h('div', { className: 'form-stack' }, field('事项名称', input('name', entry.content.slice(0, 200), { required: true, maxlength: 200 })), field('优先级', prioritySelect())),
            submitLabel: '升级为事项', onSave: (values) => safeRun('daily.promote', { id: entry.id, ...values }, '已升级，在 Top Todo 中继续推进'),
          }), { className: 'note-corner left', 'aria-label': '升级为 Top Todo' }),
        button('✕', () => confirmDelete('删除手账便签', '已升级的 Top Todo 会保留。', () => safeRun('daily.delete', { id: entry.id }, '便签已删除')), { className: 'note-corner right', 'aria-label': '撕掉这张便签' }),
        h('span', { className: 'note-number' }, result.page * 20 + index + 1),
        h('span', { className: 'note-emoji', 'aria-hidden': 'true' }, /面试/.test(entry.content) ? '🎤' : /投递/.test(entry.content) ? '📮' : /整理/.test(entry.content) ? '🧐' : '✍️'),
        h('p', {}, inlineText(context, { id: entry.id, value: entry.content, label: '编辑手账便签', className: 'note-content', multiline: true,
          onSave: (content) => run('daily.update', { id: entry.id, content }) })),
        h('footer', {}, `${new Date(entry.created_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}${upgraded ? ' · 已升级' : ''}`));
      for (const [name, value] of Object.entries({ '--tilt': tilt, '--note-bg': paper, '--note-border': edge, '--tape': edge + '88' })) note.style.setProperty(name, value);
      cards.append(note);
    }
    root.append(cards);
    const pagination = pageControls(result, (page) => { uiState.journalPage = page; return context.refresh(); }, '当天手账分页');
    if (pagination) root.append(pagination);
    return layoutNotes(cards);
  }
  let dispose;
  if (pageId === 'daily') dispose = renderDaily();
  else { renderTodos(); dispose = bindTodoOrder(root, context); }
  if (target) queueMicrotask(() => [...root.querySelectorAll('[data-record-id], [data-entry-id]')]
    .find((node) => (node.dataset.recordId || node.dataset.entryId) === target)?.scrollIntoView({ block: 'center' }));
  return dispose;
}
