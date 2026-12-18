/**
 * Top Todo 与每日手账的真实数据层。
 *
 * 数据来自本地求职数据库（与 Web 端同一份库）：top_todos / top_todo_items / daily_days / daily_entries / weekly_notes。
 * 页面结构、class 与交互全部沿用原型，本文件只负责：把示例内容换成真实数据、把用户的操作写回库、再按库重绘。
 *
 * 写操作口径见 shared/dashboard-write.js（逐条对应 server/routes.js）；这里只发操作名，不拼 SQL。
 * 原型里「编辑事项 / 添加小行动 / 删除事项 / 撕便签 / 周报」都是演示弹窗，这里换成真实实现。
 */
(() => {
  'use strict';

  const bridge = window.workbench;
  if (!bridge || typeof bridge.api !== 'function' || typeof bridge.write !== 'function') return;
  const api = bridge.api;
  const write = bridge.write;

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
  const pad = (value) => String(value).padStart(2, '0');
  const parse = (value) => { if (!value) return null; const date = new Date(value); return Number.isNaN(date.getTime()) ? null : date; };
  const dayKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const clock = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const monthDay = (date) => `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  const isId = (value) => /^\d+$/.test(String(value ?? ''));

  const ICONS = {
    check: '<path d="M20 6L9 17l-5-5"/>',
    more: '<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    book: '<path d="M4 19V5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M8 7h7"/>'
  };
  const icon = (name, size = 14) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.check}</svg>`;
  const tag = (label, cls = '') => `<span class="tag ${cls}">${esc(label)}</span>`;
  const btn = (label, cls = '', attrs = '') => `<button class="btn ${cls}" ${attrs}>${label}</button>`;

  const PRIORITIES = ['P0', 'P1', 'P2'];
  const PRIO_TONE = { P0: 'red', P1: 'amber', P2: 'blue' };
  const PRIO_NAME = { P0: '优先处理', P1: '重要事项', P2: '之后处理' };
  const prioTag = (priority) => `<span class="tag ${PRIO_TONE[priority] || ''} prio" data-priority="${priority}" title="点击调整优先级">${priority}</span>`;

  const NOTE_PALETTES = [
    { bg: '#fff3b0', border: '#ebce6b', tape: 'rgba(235,206,107,.55)' },
    { bg: '#cde7fd', border: '#93c5f5', tape: 'rgba(147,197,245,.5)' },
    { bg: '#ffd9e2', border: '#f2a9be', tape: 'rgba(242,169,190,.5)' },
    { bg: '#d9f1dd', border: '#9cd6ab', tape: 'rgba(156,214,171,.5)' },
    { bg: '#e8e2fb', border: '#b3a3ee', tape: 'rgba(179,163,238,.45)' }
  ];
  const NOTE_TILTS = [-2, 1.5, -1, 2, -1.5, 1];

  // 便签外观：每张按自己的 id 散列取色/取角度，不按顺序轮转；同一张便签刷新不跳色
  const hashText = (text) => {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  };
  const seedRandom = (seed) => {
    let value = seed >>> 0;
    value ^= value >>> 16;
    value = Math.imul(value, 0x85ebca6b);
    value ^= value >>> 13;
    value = Math.imul(value, 0xc2b2ae35);
    value ^= value >>> 16;
    return value >>> 0;
  };

  function noteLooks(entries) {
    const tones = entries.map((entry) => seedRandom(hashText(`${entry.id}`)) % NOTE_PALETTES.length);
    const countOf = (tone) => tones.reduce((sum, item) => sum + (item === tone ? 1 : 0), 0);
    // 散列可能碰巧偏到一两种颜色上，把多出来的匀给少的那几种，各类别差不超过一张
    for (let guard = 0; guard < NOTE_PALETTES.length * 4; guard += 1) {
      const counts = NOTE_PALETTES.map((_, tone) => countOf(tone));
      const heaviest = counts.indexOf(Math.max(...counts));
      const lightest = counts.indexOf(Math.min(...counts));
      if (counts[heaviest] - counts[lightest] <= 1) break;
      const target = tones.lastIndexOf(heaviest);
      if (target < 0) break;
      tones[target] = lightest;
    }
    // 连着三张同色就挪一格，避免一排过去全是同一种纸
    for (let i = 2; i < tones.length; i += 1) {
      if (tones[i] !== tones[i - 1] || tones[i] !== tones[i - 2]) continue;
      tones[i] = (tones[i] + 1 + (i % 2)) % NOTE_PALETTES.length;
    }
    return entries.map((entry, index) => {
      // 同一张便签的颜色/倾角固定，彼此之间则没有顺序关系
      const seed = seedRandom(hashText(`${entry.id}`));
      return {
        tone: tones[index],
        tilt: (((seed >>> 8) % 41) - 20) / 10,
        emoji: (seed >>> 14) % 5
      };
    });
  }
  const EMOJI_RULES = [
    [/面试|二面/, '🎤'], [/笔试/, '✏️'], [/测评/, '🧪'], [/offer/i, '🎉'], [/投简历|投递|投了|简历/, '📮'],
    [/复盘|总结|整理|梳理/, '🧐'], [/redis/i, '🟥'], [/算法|代码|编程/, '💻'], [/睡|休息/, '😴'], [/饭|吃|奶茶|咖啡/, '🍜']
  ];
  const pickEmoji = (text, index) => (EMOJI_RULES.find(([rule]) => rule.test(text)) || [])[1] || ['✨', '📌', '💫', '🌟', '🍀'][index % 5];

  const state = { todos: [], days: [], weekNotes: {}, errors: [], selectedDate: null, month: null, busy: false };

  /* ------------------------------ 提示与弹窗 ------------------------------ */

  let toastTimer = null;
  function toast(message) {
    const el = $('#global-toast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.textContent = message;
    el.hidden = false;
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  // 自己的确认弹窗：不走原型的 dialogStack，避免和演示弹窗互相覆盖。
  function openDialog({ title, desc = '', body = '', confirm = '确定', cancel = '取消', onConfirm }) {
    let dialog = $('#live-dialog');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.id = 'live-dialog';
      dialog.className = 'prototype-dialog';
      document.body.appendChild(dialog);
    }
    dialog.innerHTML = `<div class="dialog-shell">
      <header class="dialog-head"><div><h2></h2><p></p></div><button class="btn ghost" data-live-close aria-label="关闭">×</button></header>
      <div class="dialog-body"></div>
      <footer class="dialog-footer"><button class="btn" data-live-close>${esc(cancel)}</button><button class="btn primary" data-live-confirm>${esc(confirm)}</button></footer>
    </div>`;
    $('h2', dialog).textContent = title;
    $('header p', dialog).textContent = desc;
    $('.dialog-body', dialog).innerHTML = body;
    const close = () => { if (dialog.open) dialog.close(); };
    $$('[data-live-close]', dialog).forEach((node) => node.addEventListener('click', close));
    $('[data-live-confirm]', dialog).addEventListener('click', async () => {
      const keep = onConfirm ? await onConfirm(dialog) : true;
      if (keep !== false) close();
    });
    if (!dialog.open) dialog.showModal();
    return dialog;
  }

  /* ------------------------------ 数据 ------------------------------ */

  async function load() {
    const [todos, daily, week] = await Promise.all([api('/top-todos'), api('/daily'), api('/daily/week-notes')]);
    if (todos.ok) state.todos = todos.data; else state.errors.push(`任务：${todos.error}`);
    if (daily.ok) state.days = daily.data; else state.errors.push(`手账：${daily.error}`);
    state.weekNotes = week.ok ? (week.data || {}) : {};
  }

  const dayByDate = (date) => state.days.find((day) => day.date === date) || null;
  const entryDate = (entryId) => {
    for (const day of state.days) if (day.entries.some((entry) => String(entry.id) === String(entryId))) return day.date;
    return null;
  };
  const upgradedByEntry = () => new Map(state.todos.filter((todo) => todo.source_daily_entry_id).map((todo) => [String(todo.source_daily_entry_id), todo]));
  // 只在“从事项/搜索定位到某张便签”时跳过“进入手账回到今天”的默认行为。
  // 普通点击导航仍然每次都回到今天，避免第二天打开还停在上次翻到的日期。
  let pendingJournalFocus = null;

  /** 连续记录：从最近一天往回数，连续有便签的天数。 */
  function streak() {
    const dates = new Set(state.days.map((day) => day.date));
    if (!dates.size) return { days: 0, last: null };
    const sorted = [...dates].sort();
    let cursor = sorted[sorted.length - 1];
    let days = 0;
    while (dates.has(cursor)) {
      days += 1;
      const date = new Date(`${cursor}T00:00:00`);
      date.setDate(date.getDate() - 1);
      cursor = dayKey(date);
    }
    return { days, last: sorted[sorted.length - 1] };
  }

  async function runOps(ops, successMessage) {
    if (!ops.length || state.busy) return false;
    state.busy = true;
    try {
      for (const { op, payload } of ops) {
        const result = await write(op, payload);
        if (!result.ok) { toast(`保存失败：${result.error}`); await reload(); return false; }
      }
      await reload();
      // 成就由成长插件单独维护，写库后要重读一次快照；只刷新数据，不重建当前列表。
      if (ops.some(({ op }) => /^(?:todo|event)\./.test(op))) {
        try { await window.workbenchLiveData?.refresh?.(); } catch { /* 成长快照刷新失败不阻塞事项操作 */ }
      }
      // 设置里关掉「任务完成提示」后，只静默完成，不再弹完成文案；失败提示仍然保留。
      const quiet = window.workbenchCompletionToasts === false && /^已完成|^已重新打开/.test(String(successMessage || ''));
      if (successMessage && !quiet) toast(successMessage);
      return true;
    } finally { state.busy = false; }
  }

  async function reload() {
    await load();
    renderAll();
  }

  /* ------------------------------ Top Todo ------------------------------ */

  function subtaskRow(item) {
    return `<div class="subtask${item.done ? ' done' : ''}" data-item-id="${item.id}"><input type="checkbox"${item.done ? ' checked' : ''}><span title="点击直接改">${esc(item.content)}</span><button class="subtask-del" data-subtask-delete title="删除这一步" aria-label="删除${esc(item.content)}">✕</button></div>`;
  }

  function todoCard(todo) {
    const items = todo.items || [];
    const done = items.filter((item) => item.done).length;
    const percent = items.length ? Math.round((done / items.length) * 100) : 0;
    const fromJournal = todo.origin ? `<button class="btn small ghost" data-task-source="${esc(todo.origin.kind)}" data-origin-id="${esc(todo.origin.source_id)}">查看来源 ↗</button>` : todo.source_daily_entry_id ? `<span class="link-note" data-journal-jump="${todo.id}" title="跳到这条事项的来源手账">来自手账</span>` : '';
    return `<article class="card" data-todo-id="${todo.id}">
      <div class="todo-summary">
        <button class="todo-drag-handle" draggable="true" title="拖动调整顺序，也可拖到其他优先级" aria-label="拖动调整事项顺序"><span aria-hidden="true">⠿</span></button>
        <button class="btn ghost icon-only" data-todo-toggle aria-label="展开或收起小行动">›</button>
        ${prioTag(todo.priority)}
        <div class="row-main">
          <div class="row-title"><span class="todo-title" data-todo-title="${esc(todo.name)}" title="点击标题直接修改">${esc(todo.name)}</span></div>
          <div class="row-meta"><span>${done} / ${items.length} 个小行动</span>${fromJournal}</div>
        </div>
        <span class="progress"><i style="width:${percent}%"></i></span>
        <div class="row-actions">${btn(icon('check', 14), 'small ghost', 'data-complete')}${btn(icon('more', 14), 'small ghost', 'data-todo-menu aria-label="事项更多操作"')}</div>
      </div>
      <div class="todo-detail" hidden>${items.map(subtaskRow).join('')}<div class="inline-add"><input class="control" data-subtask-input placeholder="+ 添加下一步，Enter 保存并保持焦点"><button class="btn small" data-subtask-add>添加</button></div></div>
    </article>`;
  }

  /** 分组区整体放进内部滚动容器：录入框与筛选条留在首屏，事项再多页面也不被拉长。 */
  function todoScroller(page) {
    let scroller = page.querySelector('[data-live-scroll="todos"]');
    if (scroller) return scroller;
    const content = $('.app-content', page);
    if (!content) return page;
    const movable = $$(':scope > .group-head, :scope > .stack', content);
    scroller = document.createElement('div');
    scroller.className = 'live-scroll';
    scroller.dataset.liveScroll = 'todos';
    content.append(scroller);
    movable.forEach((node) => scroller.append(node));
    return scroller;
  }

  function ensureGroup(page, priority) {
    const host = todoScroller(page);
    let stack = host.querySelector(`.stack[data-priority-group="${priority}"]`);
    if (stack) return stack;
    const doneHead = $$('.group-head', host).find((head) => !head.dataset.group && head.textContent.includes('已完成'));
    const head = document.createElement('div');
    head.className = 'group-head';
    head.dataset.group = priority;
    head.innerHTML = `${prioTag(priority)}<h3>${PRIO_NAME[priority]}</h3><span class="count">0 项</span><span class="line"></span>`;
    stack = document.createElement('div');
    stack.className = 'stack';
    stack.dataset.priorityGroup = priority;
    stack.style.gap = '8px';
    if (doneHead) doneHead.parentElement.insertBefore(head, doneHead);
    else host.append(head);
    if (doneHead) doneHead.parentElement.insertBefore(stack, doneHead);
    else host.append(stack);
    return stack;
  }

  function renderTodos() {
    const page = $('#page-todos');
    if (!page) return;
    // 重绘前记住展开的卡片和滚动位置：回车新增/勾选后不能把页面“刷”回顶部、把所有展开收起
    const scroller = todoScroller(page);
    const openIds = new Set($$('.card', scroller)
      .filter((card) => { const detail = card.querySelector('.todo-detail'); return detail && !detail.hidden; })
      .map((card) => String(card.dataset.todoId)));
    const scrollTop = scroller.scrollTop;
    const active = state.todos.filter((todo) => todo.status !== 'done');
    const finished = state.todos.filter((todo) => todo.status === 'done');
    for (const priority of PRIORITIES) {
      const stack = ensureGroup(page, priority);
      const head = stack.previousElementSibling;
      const list = active.filter((todo) => todo.priority === priority);
      stack.innerHTML = list.map(todoCard).join('');
      if (head && head.classList.contains('group-head')) {
        const count = $('.count', head);
        if (count) count.textContent = `${list.length} 项`;
        head.hidden = list.length === 0;
      }
      stack.hidden = list.length === 0;
    }

    let doneHead = $$('.group-head', page).find((head) => !head.dataset.group && head.textContent.includes('已完成'));
    if (!doneHead) {
      doneHead = document.createElement('div');
      doneHead.className = 'group-head';
      doneHead.innerHTML = '<h3 style="color:var(--muted)">▸ 已完成</h3><span class="count">0 项</span><span class="line"></span>';
      todoScroller(page).append(doneHead);
    }
    let doneStack = page.querySelector('.stack[data-done-group]');
    if (!doneStack) {
      doneStack = document.createElement('div');
      doneStack.className = 'stack';
      doneStack.dataset.doneGroup = '1';
      doneStack.style.gap = '8px';
      doneHead.insertAdjacentElement('afterend', doneStack);
    }
    doneStack.innerHTML = finished.map(todoCard).join('');
    const doneCount = $('.count', doneHead);
    if (doneCount) doneCount.textContent = `${finished.length} 项`;
    doneHead.hidden = finished.length === 0;
    doneStack.hidden = finished.length === 0;

    const counter = $('.filter-count', page);
    if (counter) {
      const itemCount = state.todos.reduce((sum, todo) => sum + (todo.items || []).length, 0);
      counter.textContent = `${active.length} 项进行中 · ${finished.length} 项已完成 · 共 ${itemCount} 个小行动`;
    }
    const chips = $$('.chips .tag strong', page);
    if (chips[0]) chips[0].textContent = String(active.length);
    if (chips[1]) chips[1].textContent = String(active.filter((todo) => todo.priority === 'P0').length);
    if (chips[2]) chips[2].textContent = String(finished.length);
    applyTodoFilters();
    // 还原展开态与滚动位置，保证“回车之后还停在原处”
    $$('.card', scroller).forEach((card) => {
      if (!openIds.has(String(card.dataset.todoId))) return;
      const detail = card.querySelector('.todo-detail');
      if (!detail) return;
      detail.hidden = false;
      const toggle = card.querySelector('[data-todo-toggle]');
      if (toggle) toggle.textContent = '⌄';
    });
    scroller.scrollTop = scrollTop;
  }

  /** 原型的筛选条没有重绘逻辑，这里补上：搜索、优先级、状态。 */
  function applyTodoFilters() {
    const page = $('#page-todos');
    if (!page) return;
    const bar = $('.filter-card', page);
    if (!bar) return;
    const keyword = ($('.search-control', bar)?.value || '').trim().toLowerCase();
    const selects = $$('select', bar);
    const priority = selects[0]?.value || '全部优先级';
    const status = selects[1]?.value || '全部状态';
    const showDone = status !== '进行中';
    for (const card of $$('.card', page)) {
      const stack = card.closest('.stack');
      const isDone = !!stack?.dataset.doneGroup;
      const text = card.textContent.toLowerCase();
      const cardPriority = $('.tag.prio', card)?.dataset.priority;
      const visible = (showDone || !isDone)
        && (!keyword || text.includes(keyword))
        && (priority === '全部优先级' || cardPriority === priority);
      card.hidden = !visible;
    }
    for (const stack of $$('.stack', page)) {
      const visible = $$(':scope > .card', stack).some((card) => !card.hidden);
      stack.hidden = !visible;
      const head = stack.previousElementSibling;
      if (head && head.classList.contains('group-head')) head.hidden = !visible;
    }
  }

  /** 读 DOM 与库对比，补齐原型没有写回的改动（行内改名、拖拽排序、小行动文本、便签文本）。 */
  function todoOpsFromDom() {
    const page = $('#page-todos');
    if (!page || page.querySelector('.inline-edit')) return [];
    const byId = new Map(state.todos.map((todo) => [String(todo.id), todo]));
    const seen = new Set();
    const ops = [];
    const reorders = [];
    for (const priority of PRIORITIES) {
      const stack = page.querySelector(`.stack[data-priority-group="${priority}"]`);
      if (!stack) continue;
      const ids = [];
      let created = false;
      for (const card of $$(':scope > .card', stack)) {
        const rawId = card.dataset.todoId;
        const title = $('[data-todo-title]', card)?.textContent.trim() || '';
        if (!isId(rawId)) { created = true; ops.push({ op: 'todo.create', payload: { name: title, priority } }); continue; }
        ids.push(Number(rawId));
        seen.add(String(rawId));
        const todo = byId.get(String(rawId));
        if (!todo) continue;
        if (todo.name !== title) ops.push({ op: 'todo.update', payload: { id: todo.id, name: title } });
        if (todo.priority !== priority) ops.push({ op: 'todo.update', payload: { id: todo.id, priority } });
        const items = new Map((todo.items || []).map((item) => [String(item.id), item]));
        const seenItems = new Set();
        for (const row of $$('.todo-detail .subtask', card)) {
          const itemId = row.dataset.itemId;
          const content = $('span', row)?.textContent.trim() || '';
          const done = !!$('input', row)?.checked;
          if (!isId(itemId)) { ops.push({ op: 'todoItem.create', payload: { todoId: todo.id, content } }); continue; }
          seenItems.add(String(itemId));
          const item = items.get(String(itemId));
          if (!item) continue;
          if (item.content !== content) ops.push({ op: 'todoItem.update', payload: { id: item.id, content } });
          if (!!item.done !== done) ops.push({ op: 'todoItem.update', payload: { id: item.id, done } });
        }
        for (const item of todo.items || []) if (!seenItems.has(String(item.id))) ops.push({ op: 'todoItem.delete', payload: { id: item.id } });
      }
      const serverOrder = state.todos.filter((todo) => todo.status !== 'done' && todo.priority === priority).map((todo) => todo.id);
      if (!created && ids.length && ids.length === serverOrder.length && JSON.stringify(ids) !== JSON.stringify(serverOrder)) {
        reorders.push({ op: 'todo.reorder', payload: { priority, ids } });
      }
    }
    const doneStack = page.querySelector('.stack[data-done-group]');
    for (const card of doneStack ? $$(':scope > .card', doneStack) : []) {
      const rawId = card.dataset.todoId;
      if (!isId(rawId)) continue;
      seen.add(String(rawId));
      const todo = byId.get(String(rawId));
      if (todo && todo.status !== 'done') ops.push({ op: 'todo.update', payload: { id: todo.id, status: 'done' } });
    }
    for (const todo of state.todos) if (!seen.has(String(todo.id))) ops.push({ op: 'todo.delete', payload: { id: todo.id } });
    return [...ops, ...reorders];
  }

  /* ------------------------------ 每日手账 ------------------------------ */

  function monthGrid(year, month) {
    const first = new Date(year, month, 1);
    const blanks = (first.getDay() + 6) % 7; // 周一为一周开始
    const total = new Date(year, month + 1, 0).getDate();
    const today = dayKey(new Date());
    const cells = [];
    for (let i = 0; i < blanks; i += 1) cells.push('<span class="journal-month-blank"></span>');
    for (let day = 1; day <= total; day += 1) {
      const date = `${year}-${pad(month + 1)}-${pad(day)}`;
      const count = (dayByDate(date)?.entries || []).length;
      const level = count ? `lv${Math.min(4, Math.ceil(count / 3))}` : '';
      cells.push(`<button class="journal-month-day ${level}${date === state.selectedDate ? ' selected' : ''}" data-heat-day="${date}" title="${month + 1} 月 ${day} 日 · ${count} 张便签${date === today ? ' · 今天' : ''}" aria-label="${month + 1} 月 ${day} 日 ${count} 张便签"><span>${day}</span></button>`);
    }
    return cells.join('');
  }

  function noteCard(entry, index, upgraded, look) {
    const palette = NOTE_PALETTES[look ? look.tone : index % NOTE_PALETTES.length] || NOTE_PALETTES[0];
    const tilt = look ? look.tilt : NOTE_TILTS[index % NOTE_TILTS.length];
    const emojiSeed = look ? look.emoji : index;
    const created = parse(entry.created_at);
    const corner = upgraded
      ? `<button class="note-target" data-todo-link="${upgraded.id}" title="已升级为 Top Todo，点击定位到对应事项">🎯</button>`
      : `<button class="note-corner left" data-note-upgrade title="升级为 Top Todo" aria-label="升级为 Top Todo">↑</button>`;
    return `<article class="note-card" data-entry-id="${entry.id}" data-wall-seq="${index}" style="--tilt:${tilt}deg;--note-bg:${palette.bg};--note-border:${palette.border};--tape:${palette.tape}">${corner}<button class="note-corner right" data-note-delete title="撕掉这张便签" aria-label="撕掉这张便签">✕</button><span class="note-number">${index + 1}</span><span class="note-emoji" title="根据便签内容自动贴图">${pickEmoji(entry.content, emojiSeed)}</span><p title="点击可直接修改">${esc(entry.content)}</p><footer><span>${created ? clock(created) : ''}${upgraded ? ' · 已升级' : ''}</span></footer></article>`;
  }

  function renderJournal() {
    const page = $('#page-daily');
    if (!page) return;
    if (!state.selectedDate) state.selectedDate = dayKey(new Date());
    if (!state.month) state.month = state.selectedDate.slice(0, 7);
    const [year, month] = state.month.split('-').map(Number);
    const day = dayByDate(state.selectedDate);
    const entries = day ? day.entries : [];
    const upgraded = upgradedByEntry();
    const upgradedCount = entries.filter((entry) => upgraded.has(String(entry.id))).length;
    const { days: streakDays } = streak();

    const head = $('.journal-month-head', page);
    if (head) {
      head.innerHTML = `<strong>${month} 月</strong><span>${year}</span><span class="spacer"></span>${btn('‹', 'small ghost', 'data-live-month="-1" aria-label="上个月"')}${btn('›', 'small ghost', 'data-live-month="1" aria-label="下个月"')}<span>颜色 = 便签数</span>`;
    }
    const grid = $('.journal-month-grid', page);
    if (grid) grid.innerHTML = monthGrid(year, month - 1);
    const foot = $('.journal-month-foot', page);
    if (foot) {
      const monthCount = state.days.filter((item) => item.date.startsWith(state.month)).reduce((sum, item) => sum + item.entries.length, 0);
      foot.innerHTML = `<span>本月 ${monthCount} 张</span><span>连续记录 ${streakDays} 天</span>`;
    }

    const selected = parse(`${state.selectedDate}T00:00:00`);
    const title = $('#journal-day-title', page);
    if (title && selected) title.textContent = `${monthDay(selected)} · 周${WEEKDAYS[selected.getDay()]}`;
    const meta = $('#journal-day-meta', page);
    if (meta) meta.textContent = `${entries.length} 条记录${upgradedCount ? ` · ${upgradedCount} 条已升级为 Top Todo` : ' · 只属于这一天'}`;
    const label = $('[data-journal-selected-date]', page);
    if (label && selected) label.textContent = monthDay(selected);
    const count = $('[data-journal-count]', page);
    if (count) count.textContent = `${entries.length} 张`;
    const inline = $$('.journal-stats-inline strong', page);
    if (inline[0]) inline[0].textContent = String(entries.length);
    if (inline[1]) inline[1].textContent = String(upgradedCount);
    if (inline[2]) inline[2].textContent = String(streakDays);
    const quote = $('.journal-day-quote span', page);
    if (quote) quote.textContent = day && day.note ? `小注脚：${day.note}` : '小注脚：这一天还没有备注';

    const wall = $('.journal-grid', page);
    if (!wall) return;
    wall.classList.add('live-scroll');
    // 数据没变就不再重建：避免每次重载都把便签重画一遍（动画重播、滚动位置丢失）
    const signature = `${state.selectedDate}|${entries.map((entry) => `${entry.id}:${entry.content}:${upgraded.has(String(entry.id)) ? 1 : 0}`).join('|')}`;
    if (wall.dataset.liveSignature === signature) return;
    wall.dataset.liveSignature = signature;
    if (!entries.length) {
      wall.innerHTML = '<div class="state-demo journal-empty" data-empty-journal style="width:100%"><div>📔<p>这一天还没有便签，写一句贴上去吧。</p></div></div>';
      return;
    }
    const looks = noteLooks(entries);
    const columns = [[], [], []];
    entries.forEach((entry, index) => columns[index % 3].push(noteCard(entry, index, upgraded.get(String(entry.id)), looks[index])));
    wall.innerHTML = columns.map((cards) => `<div class="wall-col">${cards.join('')}</div>`).join('');
    // 原型那套分列按最矮列补位，重绘后复用一次，两种数据量下的便签位置才一致
    if (typeof window.layoutJournalWall === 'function') window.layoutJournalWall();
  }

  function journalOpsFromDom() {
    const page = $('#page-daily');
    const wall = page && $('.journal-grid', page);
    if (!wall || wall.querySelector('.note-edit')) return [];
    const day = dayByDate(state.selectedDate);
    const serverEntries = new Map((day ? day.entries : []).map((entry) => [String(entry.id), entry]));
    const seen = new Set();
    const ops = [];
    for (const card of $$('.note-card', wall)) {
      const entryId = card.dataset.entryId;
      const content = $('p', card)?.textContent.trim() || '';
      if (!isId(entryId)) { ops.push({ op: 'daily.create', payload: { entry_date: state.selectedDate, content } }); continue; }
      seen.add(String(entryId));
      const entry = serverEntries.get(String(entryId));
      if (entry && entry.content !== content) ops.push({ op: 'daily.update', payload: { id: entry.id, content } });
    }
    for (const entry of day ? day.entries : []) if (!seen.has(String(entry.id))) ops.push({ op: 'daily.delete', payload: { id: entry.id } });
    return ops;
  }

  /* ------------------------------ 今日页两张卡 ------------------------------ */

  const TODAY_LIMIT = 3;

  // 今日只放「最该先动」的三条：先按组内顺序取 P0，P0 不足三条时再用 P1、P2 补齐。
  function todayPicks() {
    const active = state.todos.filter((todo) => todo.status !== 'done');
    const picks = [];
    for (const priority of PRIORITIES) {
      for (const todo of active) {
        if (todo.priority !== priority) continue;
        if (picks.length >= TODAY_LIMIT) return picks;
        picks.push(todo);
      }
    }
    return picks;
  }

  function todayTodoRow(todo) {
    const items = todo.items || [];
    const done = items.filter((item) => item.done).length;
    const percent = items.length ? Math.round((done / items.length) * 100) : 0;
    return `<div class="list-row" data-today-todo="${todo.id}" title="打开 Top Todo 并定位这条事项">
      <span class="tag ${PRIO_TONE[todo.priority] || ''}">${esc(todo.priority)}</span>
      <div class="row-main"><div class="row-title"><span>${esc(todo.name)}</span></div><div class="row-meta"><span>${done} / ${items.length} 个小行动</span></div></div>
      <span class="progress"><i style="width:${percent}%"></i></span>
      ${btn(icon('check', 13), 'small ghost', `data-today-done="${todo.id}" aria-label="完成 ${esc(todo.name)}" title="标记完成"`)}
    </div>`;
  }

  function renderTodayTodos() {
    const page = $('#page-today');
    if (!page) return;
    const card = $$('section.card', page).find((node) => $('.card-head h3', node)?.textContent.trim() === '接下来推进');
    if (!card) return;
    const sub = $('.card-head p', card);
    if (sub) sub.textContent = 'P0 优先 · 最多 3 项';
    $$(':scope > .list-row, :scope > .card-pad', card).forEach((node) => node.remove());
    const picks = todayPicks();
    card.insertAdjacentHTML('beforeend', picks.length
      ? picks.map(todayTodoRow).join('')
      : $('#today-todo-empty').innerHTML);
  }

  /** 从今日页点进某条事项：切到 Top Todo 后高亮并滚到这条，避免落在长列表里找不到。 */
  function openTodo(id) {
    goto('todos');
    const card = document.querySelector(`#page-todos .card[data-todo-id="${id}"]`);
    if (!card) { toast('这条事项可能已被删除'); return; }
    document.querySelectorAll('.jump-highlight').forEach((node) => node.classList.remove('jump-highlight'));
    card.classList.add('jump-highlight');
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => card.classList.remove('jump-highlight'), 2000);
  }

  function renderTodayCards() {
    const page = $('#page-today');
    if (!page) return;
    const stats = $$('.stat', page);
    const active = state.todos.filter((todo) => todo.status !== 'done');
    if (stats[1]) {
      $('.stat-value', stats[1]).textContent = String(active.length);
      $('.stat-note', stats[1]).textContent = `P0 还有 ${active.filter((todo) => todo.priority === 'P0').length} 项`;
    }
    if (stats[3]) {
      const { days, last } = streak();
      const today = dayKey(new Date());
      $('.stat-value', stats[3]).textContent = String(days);
      $('.stat-note', stats[3]).textContent = last === today ? '今天已写手账' : (last ? `上次记录 ${monthDay(parse(`${last}T00:00:00`))} · 今天还没写` : '还没有手账记录');
    }
  }

  function renderAll() {
    renderTodos();
    renderJournal();
    renderTodayCards();
    renderTodayTodos();
  }

  /* ------------------------------ 交互接管 ------------------------------ */

  const inPage = (target, pageId) => !!target.closest(`#page-${pageId}`);
  const goto = (pageId) => {
    const trigger = document.querySelector(`.doc-page.active [data-goto="${pageId}"]`) || document.querySelector(`[data-goto="${pageId}"]`);
    trigger?.click();
  };

  /** 等页面显示后再找便签，避免在隐藏页里 scrollIntoView 无效。 */
  function focusJournalEntry(target) {
    if (!target || !target.date) return false;
    if (target.at && Date.now() - target.at > 15000) return false;
    if (target.date !== state.selectedDate) {
      state.selectedDate = target.date;
      state.month = target.date.slice(0, 7);
      renderJournal();
    }
    const card = document.querySelector(`#page-daily .note-card[data-entry-id="${target.entryId}"]`);
    if (!card) {
      toast('这条便签可能已被删除');
      pendingJournalFocus = null;
      return false;
    }
    document.querySelectorAll('.jump-highlight').forEach((node) => node.classList.remove('jump-highlight'));
    card.classList.add('jump-highlight');
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => card.classList.remove('jump-highlight'), 2000);
    pendingJournalFocus = null;
    return true;
  }

  /** 从 Top Todo、全局搜索或通知定位到某一天的具体便签。 */
  function requestJournalFocus(date, entryId) {
    if (!date) return false;
    const target = { date, entryId: String(entryId ?? ''), at: Date.now() };
    pendingJournalFocus = target;
    state.selectedDate = date;
    state.month = date.slice(0, 7);
    const daily = document.querySelector('#page-daily');
    if (daily?.classList.contains('active')) {
      void load()
        .catch((error) => state.errors.push(`手账刷新：${error.message || error}`))
        .finally(() => setTimeout(() => focusJournalEntry(target), 40));
    } else {
      goto('daily');
    }
    return true;
  }

  // 每日手帐每次进入前重拉一次：在别处写下的便签、升级的 Top Todo 不应该等重启才出现。
  let dailyRefreshing = false;
  let dailyNavigating = false;
  window.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const trigger = target.closest('[data-goto="daily"]');
    if (!trigger) return;
    // 刷新结束后再点一次同一个按钮，这一次放行给原型真正切页。
    if (dailyNavigating) { dailyNavigating = false; return; }
    if (dailyRefreshing) { event.preventDefault(); event.stopPropagation(); return; }
    event.preventDefault();
    event.stopPropagation();
    dailyRefreshing = true;
    void load()
      .catch((error) => state.errors.push(`手账刷新：${error.message || error}`))
      .finally(() => {
        // 普通进入手账回到今天；只有来自事项/搜索/通知的定位才保留目标日期。
        const focus = pendingJournalFocus;
        state.selectedDate = focus?.date || dayKey(new Date());
        state.month = state.selectedDate.slice(0, 7);
        renderAll();
        dailyRefreshing = false;
        dailyNavigating = true;
        trigger.click();
        if (focus) setTimeout(() => focusJournalEntry(focus), 80);
      });
  }, true);

  // 挂在 window 的捕获阶段：原型自己也有一份 document 捕获监听（演示弹窗），
  // 只有更外层先接管，真实删除 / 编辑才不会被“原型只展示不修改”的弹窗抢先。
  window.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    // 今日页「接下来推进」：勾完直接写库，点整行进 Top Todo 并定位
    const todayDone = target.closest('[data-today-done]');
    if (todayDone && inPage(todayDone, 'today')) {
      event.stopPropagation();
      const todo = state.todos.find((item) => String(item.id) === String(todayDone.dataset.todayDone));
      if (!todo || todo.status === 'done') return;
      const anchor = todayDone.getBoundingClientRect();
      void runOps([{ op: 'todo.update', payload: { id: todo.id, status: 'done' } }], '已完成 · 可在「已完成」里重开')
        .then((ok) => {
          if (!ok) return;
          const items = todo.items || [];
          window.dispatchEvent(new CustomEvent('workbench:celebrate', { detail: {
            level: 'full', anchor,
            todo: { id: todo.id, name: todo.name, itemCount: items.length, completedItemCount: items.length }
          } }));
        });
      return;
    }
    const todayOpen = target.closest('[data-today-todo]');
    if (todayOpen && inPage(todayOpen, 'today')) {
      event.stopPropagation();
      openTodo(String(todayOpen.dataset.todayTodo));
      return;
    }
    // 事项卡片：展开 / 完成 / 优先级 / 更多菜单里的真实动作
    const toggle = target.closest('[data-todo-toggle]');
    if (toggle) {
      event.stopPropagation();
      const card = toggle.closest('.card');
      const detail = card && $('.todo-detail', card);
      if (detail) { detail.hidden = !detail.hidden; toggle.textContent = detail.hidden ? '›' : '⌄'; }
      return;
    }
    const complete = target.closest('[data-complete]');
    if (complete && inPage(complete, 'todos')) {
      event.stopPropagation();
      const card = complete.closest('.card');
      const todo = state.todos.find((item) => String(item.id) === String(card?.dataset.todoId));
      if (!todo) return;
      const next = todo.status === 'done' ? 'active' : 'done';
      // 完成会触发列表重绘；重绘后再取按钮 rect 已脱离文档，会得到 0×0，庆祝层就会落在左上角。
      const anchor = complete.getBoundingClientRect();
      void runOps([{ op: 'todo.update', payload: { id: todo.id, status: next } }], next === 'done' ? '已完成 · 可在「已完成」里重开' : '已重新打开')
        .then((ok) => {
          if (ok && next === 'done') {
            const items = todo.items || [];
            window.dispatchEvent(new CustomEvent('workbench:celebrate', { detail: {
              level: 'full', anchor,
              todo: { id: todo.id, name: todo.name, itemCount: items.length, completedItemCount: items.length }
            } }));
          }
        });
      return;
    }
    const priorityOption = target.closest('[data-set-priority]');
    if (priorityOption) {
      event.stopPropagation();
      const menu = priorityOption.closest('.action-menu');
      const card = menu && menu.__card;
      if (menu) menu.remove();
      const todo = state.todos.find((item) => String(item.id) === String(card?.dataset.todoId));
      if (!todo || todo.priority === priorityOption.dataset.setPriority) return;
      void runOps([{ op: 'todo.update', payload: { id: todo.id, priority: priorityOption.dataset.setPriority } }], `已调整为 ${priorityOption.dataset.setPriority}`);
      return;
    }
    const todoDialog = target.closest('.action-menu [data-dialog]');
    const menuCard = todoDialog?.closest('.action-menu')?.__card || null;
    if (todoDialog && menuCard && inPage(menuCard, 'todos') && ['newTodo', 'todoItem', 'todoDelete'].includes(todoDialog.dataset.dialog)) {
      event.stopPropagation();
      event.preventDefault();
      document.querySelectorAll('.action-menu').forEach((node) => node.remove());
      const todo = state.todos.find((item) => String(item.id) === String(menuCard?.dataset.todoId));
      if (!todo) { toast('先选中一条事项'); return; }
      if (todoDialog.dataset.dialog === 'todoDelete') {
        openDialog({
          title: '删除重点事项', desc: todo.name, confirm: '删除',
          body: '<div class="dialog-notice">删除事项会同时移除它的小行动；来源手账便签保留。</div>',
          onConfirm: () => runOps([{ op: 'todo.delete', payload: { id: todo.id } }], '已删除事项')
        });
      } else if (todoDialog.dataset.dialog === 'todoItem') {
        const detail = $('.todo-detail', menuCard);
        if (detail) detail.hidden = false;
        $('[data-subtask-input]', menuCard)?.focus();
      } else {
        openDialog({
          title: '编辑重点事项', desc: '改名与调整优先级', confirm: '保存',
          body: `<label class="form-field full"><span>事项名称 *</span><input data-live-name value="${esc(todo.name)}"></label>
            <label class="form-field"><span>优先级</span><select data-live-priority>${PRIORITIES.map((p) => `<option${p === todo.priority ? ' selected' : ''}>${p}</option>`).join('')}</select></label>`,
          onConfirm: (dialog) => {
            const name = $('[data-live-name]', dialog).value.trim();
            const priority = $('[data-live-priority]', dialog).value;
            if (!name) { toast('事项名称不能为空'); return false; }
            return runOps([{ op: 'todo.update', payload: { id: todo.id, name, priority } }], '已保存事项');
          }
        });
      }
      return;
    }
    const addTodo = target.closest('[data-todo-add]');
    if (addTodo) {
      event.stopPropagation();
      const input = $('#page-todos [data-todo-input]');
      const name = input?.value.trim();
      if (!name) { toast('先写一句要推进的事'); input?.focus(); return; }
      const priority = $('#page-todos [data-todo-priority]')?.value || 'P1';
      void runOps([{ op: 'todo.create', payload: { name, priority } }], `已添加「${name}」`).then((ok) => { if (ok) input.value = ''; input?.focus(); });
      return;
    }
    const addSubtask = target.closest('[data-subtask-add]');
    if (addSubtask) {
      event.stopPropagation();
      const card = addSubtask.closest('.card');
      const input = $('[data-subtask-input]', card);
      const content = input?.value.trim();
      if (!content) { toast('先写一步要做什么'); input?.focus(); return; }
      const todo = state.todos.find((item) => String(item.id) === String(card?.dataset.todoId));
      if (!todo) return;
      // 新增后重绘会换掉输入框，这里把卡片重新展开并把焦点交回去，兑现“保存并保持焦点”
      void runOps([{ op: 'todoItem.create', payload: { todoId: todo.id, content } }], `已添加一步「${content}」`).then((ok) => {
        if (!ok) return;
        const next = document.querySelector(`#page-todos .card[data-todo-id="${todo.id}"]`);
        const detail = next && next.querySelector('.todo-detail');
        if (detail) detail.hidden = false;
        const toggle = next && next.querySelector('[data-todo-toggle]');
        if (toggle) toggle.textContent = '⌄';
        const nextInput = next && next.querySelector('[data-subtask-input]');
        if (nextInput) { nextInput.value = ''; nextInput.focus(); }
      });
      return;
    }
    const deleteSubtask = target.closest('[data-subtask-delete]');
    if (deleteSubtask) {
      event.stopPropagation();
      const row = deleteSubtask.closest('.subtask');
      const itemId = row?.dataset.itemId;
      if (!isId(itemId)) { row?.remove(); return; }
      void runOps([{ op: 'todoItem.delete', payload: { id: Number(itemId) } }], '已删除这一步');
      return;
    }
    const journalJump = target.closest('[data-journal-jump]');
    if (journalJump) {
      event.stopPropagation();
      const todo = state.todos.find((item) => String(item.id) === String(journalJump.dataset.journalJump));
      const date = todo && entryDate(todo.source_daily_entry_id);
      if (!date) { toast('这条事项没有关联的手账'); return; }
      requestJournalFocus(date, todo.source_daily_entry_id);
      return;
    }
    const todoLink = target.closest('[data-todo-link]');
    if (todoLink) {
      event.stopPropagation();
      const card = document.querySelector(`#page-todos .card[data-todo-id="${todoLink.dataset.todoLink}"]`);
      if (!card) { toast('没有找到对应事项，可能已被删除'); return; }
      goto('todos');
      card.classList.add('jump-highlight');
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => card.classList.remove('jump-highlight'), 1800);
      return;
    }

    // 手账：月份切换、日期选择、便签升级与删除、录入
    const monthStep = target.closest('[data-live-month]');
    if (monthStep) {
      event.stopPropagation();
      const [year, month] = state.month.split('-').map(Number);
      const next = new Date(year, month - 1 + Number(monthStep.dataset.liveMonth), 1);
      state.month = `${next.getFullYear()}-${pad(next.getMonth() + 1)}`;
      renderJournal();
      return;
    }
    const heat = target.closest('[data-heat-day]');
    if (heat && /^\d{4}-\d{2}-\d{2}$/.test(heat.dataset.heatDay)) { event.stopPropagation(); selectDate(heat.dataset.heatDay, false); return; }
    const backToday = target.closest('[data-journal-today]');
    if (backToday) { event.stopPropagation(); selectDate(dayKey(new Date()), false); toast('已回到今天'); return; }
    const weekDay = target.closest('[data-journal-week-day]');
    if (weekDay) { event.stopPropagation(); selectDate(weekDay.dataset.journalWeekDay, false); document.querySelector('#live-dialog')?.close(); return; }
    const upgrade = target.closest('[data-note-upgrade]');
    if (upgrade) {
      event.stopPropagation();
      const card = upgrade.closest('.note-card');
      const entry = (dayByDate(state.selectedDate)?.entries || []).find((item) => String(item.id) === String(card?.dataset.entryId));
      if (!entry) { toast('先选中一张便签'); return; }
      openDialog({
        title: '升级为 Top Todo', desc: '内容会快照进事项名，之后两边各自演化', confirm: '升级',
        body: `<label class="form-field full"><span>事项名称 *</span><input data-live-name value="${esc(entry.content)}"></label>
          <label class="form-field"><span>优先级</span><select data-live-priority>${PRIORITIES.map((p) => `<option${p === 'P1' ? ' selected' : ''}>${p}</option>`).join('')}</select></label>`,
        onConfirm: (dialog) => {
          const name = $('[data-live-name]', dialog).value.trim();
          const priority = $('[data-live-priority]', dialog).value;
          if (!name) { toast('事项名称不能为空'); return false; }
          return runOps([{ op: 'todo.fromDaily', payload: { entryId: entry.id, name, priority } }], '已升级为 Top Todo');
        }
      });
      return;
    }
    const noteDelete = target.closest('[data-note-delete]');
    if (noteDelete) {
      event.stopPropagation();
      const card = noteDelete.closest('.note-card');
      const entryId = card?.dataset.entryId;
      if (!isId(entryId)) { card?.remove(); return; }
      openDialog({
        title: '撕掉这张便签', desc: $('p', card)?.textContent.trim() || '', confirm: '撕掉',
        body: '<div class="dialog-notice">便签删除后，已升级的 Top Todo 仍然保留。</div>',
        onConfirm: () => runOps([{ op: 'daily.delete', payload: { id: Number(entryId) } }], '已撕掉便签')
      });
      return;
    }
    const addNote = target.closest('[data-add-journal]');
    if (addNote) { event.stopPropagation(); void createNote(); return; }
    const noteDialog = target.closest('[data-dialog="journalNote"]');
    if (noteDialog) {
      event.stopPropagation();
      event.preventDefault();
      const day = dayByDate(state.selectedDate);
      openDialog({
        title: '编辑这一天的小注脚', desc: state.selectedDate, confirm: '保存',
        body: `<label class="form-field full"><span>小注脚</span><input data-live-note value="${esc(day?.note || '')}" placeholder="例如：教师节"></label>`,
        onConfirm: (dialog) => runOps([{ op: 'daily.note', payload: { date: state.selectedDate, note: $('[data-live-note]', dialog).value } }], '已保存小注脚')
      });
      return;
    }
    const weekly = target.closest('[data-dialog="journalWeekly"]');
    if (weekly) { event.stopPropagation(); event.preventDefault(); openWeekly(); return; }
    const clearFilters = target.closest('[data-clear-filters]');
    if (clearFilters && inPage(clearFilters, 'todos')) setTimeout(applyTodoFilters, 0);
  }, true);

  async function createNote() {
    const input = $('#page-daily [data-journal-input]');
    const content = input?.value.trim();
    if (!content) { toast('先写一句，再把便签贴上去 ✍️'); input?.focus(); return; }
    const ok = await runOps([{ op: 'daily.create', payload: { entry_date: state.selectedDate, content } }], '便签贴好了');
    if (ok) { input.value = ''; input.focus(); }
  }

  function selectDate(date, highlightEntryId) {
    if (!date) return;
    state.selectedDate = date;
    state.month = date.slice(0, 7);
    renderJournal();
    if (!highlightEntryId) return;
    const wall = $('#page-daily .journal-grid');
    if (!wall) return;
    const card = highlightEntryId === true ? null : $(`.note-card[data-entry-id="${highlightEntryId}"]`, wall);
    const target = card || wall;
    target.classList.add('jump-highlight');
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => target.classList.remove('jump-highlight'), 1800);
  }

  /** 周报：按周聚合真实便签，并可写一句周总结。 */
  function openWeekly() {
    const [year, month, day] = state.selectedDate.split('-').map(Number);
    const monday = new Date(year, month - 1, day);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const weekKey = dayKey(monday);
    const days = [];
    for (let i = 0; i < 7; i += 1) {
      const date = new Date(monday);
      date.setDate(monday.getDate() + i);
      days.push({ date: dayKey(date), label: `周${WEEKDAYS[date.getDay()]} ${pad(date.getMonth() + 1)}/${pad(date.getDate())}` });
    }
    const links = upgradedByEntry();
    const week = days.map(({ date, label }) => {
      const entries = dayByDate(date)?.entries || [];
      return { date, label, count: entries.length, upgrades: entries.filter(entry => links.has(String(entry.id))).length };
    });
    const total = week.reduce((sum, item) => sum + item.count, 0);
    const upgrades = week.reduce((sum, item) => sum + item.upgrades, 0);
    const max = Math.max(1, ...week.map(item => item.count));
    const bars = week.map(({ date, label, count, upgrades }) => `
      <button data-journal-week-day="${date}" aria-label="${label}，${count} 张便签，${upgrades} 条已升级" title="查看 ${date} · ${upgrades} 条已升级" aria-current="${state.selectedDate === date}">
        <strong>${count || '·'}</strong><i style="height:${Math.round(count / max * 68) + 3}px"></i>
        <span>${label.slice(0, 2)}</span><small>${label.slice(3)}</small>
      </button>`).join('');
    openDialog({
      title: '手账周报', desc: `${weekKey}  —  ${week[6].date}`, confirm: '保存周总结',
      body: `<section class="week-scene">
        <div><b>${total}</b> 张便签</div><span>记录了 ${week.filter(item => item.count).length} 天　·　${upgrades} 条升级为事项</span>
      </section><div class="week-chart">${bars}</div>
        <label class="form-field full" style="margin-top:12px"><span>这一周的一句话总结</span><input data-live-week value="${esc(state.weekNotes[weekKey] || '')}" placeholder="例如：技术工程复习收尾"></label>`,
      onConfirm: (dialog) => runOps([{ op: 'daily.weekNote', payload: { weekKey, note: $('[data-live-week]', dialog).value } }], '已保存周总结')
    });
  }

  // 行内编辑（标题、小行动、便签）与拖拽排序由原型改 DOM，这里在它之后把改动写回库。
  let syncTimer = null;
  const scheduleSync = () => { clearTimeout(syncTimer); syncTimer = setTimeout(() => { void runOps([...todoOpsFromDom(), ...journalOpsFromDom()]); }, 60); };
  document.addEventListener('focusout', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches('.inline-edit, .note-edit') || target.closest('#page-todos, #page-daily')) scheduleSync();
  });
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches('[data-todo-input]') && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); $('#page-todos [data-todo-add]')?.click(); return; }
    if (target.matches('[data-subtask-input]') && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); target.closest('.inline-add')?.querySelector('[data-subtask-add]')?.click(); return; }
    if (target.matches('[data-journal-input]') && event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void createNote(); return; }
    if (target.matches('.inline-edit, .note-edit') && (event.key === 'Enter' || event.key === 'Escape')) scheduleSync();
  }, true);
  document.addEventListener('drop', (event) => { if (event.target instanceof Element && event.target.closest('#page-todos')) scheduleSync(); });
  document.addEventListener('dragend', () => scheduleSync());
  // 原型的拖拽自动滚动只认 .app-content；分组区改成内部滚动后，这里补上容器内的边缘滚动。
  document.addEventListener('dragover', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const scroller = target.closest('#page-todos [data-priority-group]')?.closest('.live-scroll');
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    const edge = event.clientY < rect.top + 46 ? -1 : event.clientY > rect.bottom - 46 ? 1 : 0;
    if (edge) scroller.scrollTop += edge * 16;
  });
  document.addEventListener('change', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches('#page-todos .subtask input[type="checkbox"]')) {
      const row = target.closest('.subtask');
      const itemId = row?.dataset.itemId;
      if (!isId(itemId)) return;
      // 勾选会触发整行重绘；必须在发请求前抓锚点，否则 await 之后拿到的是一块已脱离文档的 0×0 矩形，庆祝会飘到左上角。
      const checked = target.checked;
      const anchor = target.getBoundingClientRect();
      void runOps([{ op: 'todoItem.update', payload: { id: Number(itemId), done: checked } }]).then((ok) => {
        // 子行动勾上后交给庆祝层按「子行动完成」场景播放；取消勾选不播
        if (ok && checked) window.dispatchEvent(new CustomEvent('workbench:celebrate', { detail: { level: 'item', anchor } }));
      });
      return;
    }
    if (target.closest('#page-todos .filter-card')) applyTodoFilters();
  });
  document.addEventListener('input', (event) => {
    const target = event.target;
    if (target instanceof Element && target.matches('#page-todos .search-control')) applyTodoFilters();
  });

  /* ------------------------------ 启动 ------------------------------ */

  async function start() {
    await load();
    if (!state.todos.length && !state.days.length && state.errors.length) {
      const content = $('#page-today .app-content');
      if (content) {
        const notice = document.createElement('div');
        notice.className = 'dialog-notice';
        notice.style.marginBottom = '12px';
        notice.textContent = `没有读到本地任务与手账数据。${state.errors[0]}`;
        content.prepend(notice);
      }
      renderTodayTodos();
      return;
    }
    renderAll();
    document.documentElement.dataset.liveTasks = state.errors.length ? 'partial' : 'ready';
  }

  // 插件启停会改变后端提供的能力（例如成长领域推断），宿主刷新后需要重拉数据。
  window.workbenchLiveTodos = {
    selected: () => ({ date: state.selectedDate, month: state.month }),
    restore: ({ date, month }) => { state.selectedDate = date; state.month = month; renderJournal(); },
    reload,
    searchRecords: () => (state.days || []).flatMap((day) => (day.entries || []).map((entry) => ({
      type: '手账', title: entry.content, meta: day.date, page: 'daily',
      live: { kind: 'entry', id: String(entry.id), date: day.date }
    }))),
    openEntry: (date, entryId) => requestJournalFocus(date, entryId)
  };

  void start();
})();


