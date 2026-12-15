import { h, button, input, select, field, pageHeader, empty, dialogForm, guarded, localDateTime, pageSlice, pageControls } from '../../shared/ui.js';

const categories = [['', '全部'], ['first', '首次经历'], ['cumulative', '积累'], ['focus', '重点提升'], ['turning', '重新开始'], ['personal', '个人时刻']];
export function mount(root, context) {
  const { data, uiState, run } = context;
  const act = (fn) => guarded(context, fn);
  if (context.pageId === 'growth-settings') {
    root.append(pageHeader('成长档案 / 设置', '成长记录的设置', '根据已确认的重点事项、学习和日程，记录成长时刻。'));
    const adjust = () => dialogForm({ title: '成长设置',
      content: h('div', { className: 'form-stack' },
        field('自动记录成长', select('enabled', String(data.settings.enabled), [['true', '开启'], ['false', '暂停（保留历史）']])),
        h('p', { className: 'muted tiny' }, '暂停时仍可在各插件继续操作。重新开启会依据已有记录补算成长时刻，并保留已经达成的成就。'),
        field('重新开始的间隔天数', input('gapDays', data.settings.gapDays, { type: 'number', min: 5, max: 30, required: true })),
        h('p', { className: 'muted tiny' }, '可设 5–30 天，默认为 7 天。例如周一 10 点完成学习，到下周一 10 点才开始下一项活动，就达到了默认间隔。')),
      onSave: (values) => run('growth.settings', { enabled: values.enabled === 'true', gapDays: Number(values.gapDays) }),
    });
    const recalculate = act(async () => {
      await run('growth.reconcile', {}, (_, current) => {
        if (current) uiState.calculationNote = '已根据当前记录重算进度，已达成成就和当时的来源仍可查看。';
      });
    });
    root.append(h('section', { className: 'settings-card' }, h('h2', {}, '自动记录成长'),
      h('p', {}, `自动记录${data.settings.enabled ? '已开启' : '已暂停'} · 重新开始间隔 ${data.settings.gapDays} 天`),
      h('p', { className: 'muted tiny' }, '调整规则后会更新当前进度。重算使用现有资料和事项历史，不推送历史成就提醒。'),
      h('div', { className: 'toolbar-actions' }, button('调整成长规则', adjust), button('静默重算进度', recalculate)),
      h('p', { role: 'status', className: 'muted tiny' }, uiState.calculationNote)));
    return () => {};
  }
  const moment = () => dialogForm({ title: '留下一个个人时刻', initialFocus: 'empty', content: h('div', { className: 'form-stack' }, field('标题', input('title', '', { required: true, maxlength: 120 })), field('实际时间', input('occurred_at', localDateTime(), { type: 'datetime-local', required: true, max: localDateTime() })), field('体会', h('textarea', { name: 'note', rows: 4, maxlength: 2000 }))), onSave: (values) => run('growth.moment', { ...values, occurred_at: new Date(values.occurred_at).toISOString(), request_id: crypto.randomUUID() }), submitLabel: '记录时刻' });
  root.append(pageHeader('成长档案', '成长档案', '保留曾经的里程碑，也看看此刻正在积累什么。', h('div', { className: 'app-actions' },
    button('成长设置', () => context.navigate({ pluginId: 'growth-archive', pageId: 'growth-settings' }, { remember: true })),
    button('记录个人时刻', moment, { className: 'primary' }))));
  if (!data.settings.enabled) root.append(h('p', { className: 'warning-banner', role: 'status' }, '自动记录已暂停。新活动和个人时刻会保存，重新开启后会显示在足迹中。'));
  root.append(h('div', { className: 'growth-stats' }, ...[['todos', '重点事项'], ['studied', '学过资料'], ['reviews', '复盘'], ['sessions', '学习']].map(([key, label]) =>
    h('div', { className: 'growth-stat' }, h('strong', {}, data.stats[key]), h('span', {}, label)))));
  uiState.view ||= 'history';
  const target = context.locate ? context.recordId : undefined;
  if (target) Object.assign(uiState, { view: 'history', category: '', from: '', through: '' });
  root.append(h('div', { className: 'tabs', role: 'tablist', 'aria-label': '成长档案视图' },
    ...[['history', '我的足迹'], ['catalog', '成就一览']].map(([key, label]) => button(label, () => {
      uiState.view = key;
      context.refresh();
    }, { role: 'tab', 'aria-selected': uiState.view === key, className: `tab ${uiState.view === key ? 'active' : ''}` }))));
  root.append(select('category', uiState.category || '', categories, { 'aria-label': '成长分类', onChange: (event) => {
    Object.assign(uiState, { category: event.target.value, historyPage: 0, catalogPage: 0 });
    context.refresh();
  } }));
  const bySource = new Map(data.sources.map((source) => [`${source.kind}:${source.id}`, source]));
  async function showPage(stateKey, page) {
    uiState[stateKey] = page;
    await context.refresh();
    if (context.isCurrent()) document.querySelector('#growth-results')?.focus();
  }
  const sources = (references = [], beforeOpen) => h('div', { className: 'form-stack' }, ...references.map((ref) => {
    const key = `${ref.kind}:${ref.id}`;
    const source = bySource.get(key);
    if (!source || source.missing) return h('p', { className: 'muted tiny' }, `${ref.title} · 来源已删除、缺失或插件已停用`);
    return button(`${ref.title} →`, () => { beforeOpen?.(); return context.navigate({ pluginId: source.pluginId, pageId: source.pageId, recordId: String(source.id) }, { remember: true }); },
      { className: 'text-link', 'data-focus-key': key });
  }));
  if (uiState.view === 'history') {
    const rangeError = h('p', { className: 'form-error', role: 'alert' });
    const from = input('from', uiState.from, { type: 'date', 'data-draft': true });
    const through = input('through', uiState.through, { type: 'date', 'data-draft': true });
    root.append(h('form', { className: 'toolbar-actions', onSubmit: (event) => {
      event.preventDefault();
      if (from.value && through.value && from.value > through.value) {
        rangeError.textContent = '起始日期应早于或等于截止日期。';
        through.focus();
        return;
      }
      Object.assign(uiState, { from: from.value, through: through.value, historyPage: 0 });
      rangeError.textContent = '';
      context.refresh();
    } }, field('起始日期', from), field('截止日期', through), h('button', { type: 'submit' }, '应用日期范围'),
    button('清除日期范围', () => {
      from.value = ''; through.value = '';
      Object.assign(uiState, { from: '', through: '', historyPage: 0 });
      context.refresh();
    }, { disabled: !uiState.from && !uiState.through })), rangeError, h('h2', { id: 'growth-results', tabindex: '-1' }, '我的足迹'));
    const history = data.history.flatMap((record) => {
      if (uiState.category && record.category !== uiState.category) return [];
      const day = localDateTime(record.occurred_at).slice(0, 10);
      if (uiState.from && day < uiState.from || uiState.through && day > uiState.through) return [];
      return [{ ...record, id: record.key, day }];
    });
    const result = pageSlice(history, uiState.historyPage, 15, target ?? context.returnRecordId);
    uiState.historyPage = result.page;
    if (target && !history.some((row) => row.id === target)) root.append(h('p', { className: 'warning-banner', role: 'status' }, '这条成长记录已不可用，仍可查看其他足迹。'));
    if (!result.total) root.append(data.history.length
      ? empty('没有符合条件的足迹', '可调整成长分类或日期范围。')
      : empty('这里会留下你的成长', '推进重点事项、学习资料，或记录对你有意义的时刻。'));
    let lastDate;
    for (const row of result.rows) {
      if (row.day !== lastDate) { root.append(h('h3', {}, row.day)); lastDate = row.day; }
      root.append(h('article', { className: 'settings-card', 'data-record-id': row.key }, h('h2', {}, row.title), h('p', { className: 'tiny muted' }, new Date(row.occurred_at).toLocaleString('zh-CN')), h('p', {}, row.reason), row.note && h('p', { className: 'pre-wrap' }, row.note),
        button('写下体会', () => dialogForm({ title: row.title, content: field('体会', h('textarea', { name: 'note', rows: 5, maxlength: 2000 }, row.note)), onSave: (values) => run('growth.note', { key: row.key, note: values.note }) })), sources(row.data.sources)));
    }
    const controls = pageControls(result, (page) => showPage('historyPage', page), '成长足迹分页');
    if (controls) root.append(controls);
  } else {
    root.append(h('h2', { id: 'growth-results', tabindex: '-1' }, '成就一览'));
    const catalog = data.catalog.filter((rule) => !uiState.category || rule.category === uiState.category);
    const returnRule = context.returnRecordId?.startsWith('rule:') ? context.returnRecordId.slice(5) : undefined;
    const result = pageSlice(catalog, uiState.catalogPage, 20, returnRule);
    uiState.catalogPage = result.page;
    if (!result.total) root.append(empty('此分类暂无成就规则', '可以切换分类，或在我的足迹查看已记录的时刻。'));
    const rules = result.rows.map((rule) => h('article', { className: 'card card-pad', 'data-record-id': `rule:${rule.id}` },
      h('h3', {}, rule.title), h('p', { className: 'tiny muted' }, rule.description),
      h('p', {}, `${rule.progress} / ${rule.target}${rule.unlocked ? ' · 曾经达成' : ''}`), h('progress', { value: rule.progress, max: rule.target, 'aria-label': rule.title }),
      button('查看规则与进度', () => {
        const content = h('div', { className: 'form-stack' }, h('p', {}, `${rule.progress} / ${rule.target}`));
        const close = dialogForm({ title: rule.title, description: rule.description, content });
        content.append(sources(rule.sources, close));
      })));
    root.append(h('div', { className: 'growth-catalog-live' }, rules));
    const controls = pageControls(result, (page) => showPage('catalogPage', page), '成就一览分页');
    if (controls) root.append(controls);
  }
  if (target) queueMicrotask(() => [...root.querySelectorAll('[data-record-id]')].find((node) => node.dataset.recordId === target)?.scrollIntoView({ block: 'center' }));
  return () => {};
}

export function mountBackground(context) {
  const pending = [], seen = new Set();
  let cursor = context.events.at(-1)?.sequence || 0, node, timer, deadline, remaining, paused = false;
  function dismiss() { clearTimeout(timer); node?.remove(); node = null; paused = false; showNext(); }
  function resume() {
    if (!node || node.matches(':hover') || node.contains(document.activeElement)) return;
    paused = false; deadline = Date.now() + remaining; timer = setTimeout(dismiss, remaining);
  }
  function pause() { if (paused) return; paused = true; remaining = Math.max(1, deadline - Date.now()); clearTimeout(timer); }
  function showNext() {
    if (node || !pending.length) return;
    const achievement = pending.shift();
    node = h('aside', { className: 'growth-notice', role: 'status', 'aria-live': 'polite' }, h('strong', {}, achievement.title), h('p', {}, achievement.reason),
      h('div', { className: 'toolbar-actions' }, button('查看成长记录', () => { context.navigate({ pluginId: 'growth-archive', pageId: 'growth', recordId: achievement.key }); dismiss(); }), button('关闭提醒', dismiss)));
    node.addEventListener('mouseenter', pause); node.addEventListener('mouseleave', resume);
    node.addEventListener('focusin', pause); node.addEventListener('focusout', () => queueMicrotask(resume));
    document.body.append(node); remaining = 8000; deadline = Date.now() + remaining; timer = setTimeout(dismiss, remaining);
  }
  return {
    update({ events }) {
      for (const event of events.filter((event) => event.sequence > cursor)) {
        cursor = event.sequence;
        if (event.type === 'growth.unlocked' && !seen.has(event.payload.key)) { seen.add(event.payload.key); pending.push(event.payload); }
      }
      showNext();
    },
    dispose() { clearTimeout(timer); pending.length = 0; node?.remove(); node = null; },
  };
}
