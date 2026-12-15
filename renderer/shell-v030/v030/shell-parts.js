import { button, dialogForm, empty, field, h, input, localDate, localDateTime } from '../../shared/ui.js';
import { icon } from './icons.js';

export const workbenchRoutes = [
  ['工作台', [['today', 'home', '今日'], ['todos', 'todo', 'Top Todo', 'action-workbench'], ['daily', 'book', '每日手账', 'action-workbench']]],
  ['求职', [['opportunities', 'briefcase', '招聘机会', 'recruitment'], ['timeline', 'clock', '求职日程', 'mail-workflow'], ['companies', 'building', '公司档案', 'mail-workflow']]],
  ['邮件', [['inbox', 'mail', '收件箱', 'mail-workflow'], ['reminders', 'bell', '提醒与投递', 'mail-workflow']]],
  ['沉淀', [['materials', 'folder', '学习资料', 'learning-materials'], ['growth', 'growth', '成长档案', 'growth-archive']]],
  ['个性化', [['effects', 'sparkle', '庆祝效果', 'celebration']]],
];

export const routeTitle = (route) => ({ calendar: '求职日历', 'mail-settings': '邮箱读取', 'growth-settings': '成长设置', settings: '设置', plugins: '插件管理' })[route.pageId || route.system]
  ?? workbenchRoutes.flatMap(([, pages]) => pages).find(([key]) => key === (route.pageId || route.system))?.[2] ?? '工作台';

export function protoButton(label, click, className = '', attributes = {}) {
  return button(label, click, { className: `btn ${className}`, ...attributes });
}

export function showPopover(anchor, content, className = '') {
  const element = h('div', { className: `action-menu ${className}`, popover: 'auto' }, content);
  document.body.append(element);
  element.addEventListener('toggle', ({ newState }) => { if (newState === 'closed') element.remove(); });
  element.showPopover({ source: anchor });
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.right - element.offsetWidth, innerWidth - element.offsetWidth - 8));
  const top = rect.bottom + element.offsetHeight < innerHeight - 8 ? rect.bottom + 5 : Math.max(8, rect.top - element.offsetHeight - 5);
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;
  return () => { if (element.matches(':popover-open')) element.hidePopover(); element.remove(); };
}

export function dateRangeControl(range, apply) {
  const trigger = protoButton([icon('calendar', 13), range.from || range.to ? `${range.from || '不限'} — ${range.to || '不限'}` : '全部时间', icon('down', 11)],
    () => {
      const from = input('from', range.from || '', { type: 'date', className: 'control' });
      const to = input('to', range.to || '', { type: 'date', className: 'control' });
      const status = h('p', { className: 'form-error', role: 'alert' });
      const calendars = h('div', { className: 'dual-cal' });
      const month = new Date(`${(range.to || localDate()).slice(0, 7)}-01T12:00`);
      const isoDay = (date) => localDateTime(date.toISOString()).slice(0, 10);
      const set = (first, last) => { from.value = first; to.value = last; status.textContent = ''; paint(); };
      const offset = (days) => {
        const date = new Date(`${localDate()}T12:00`);
        date.setDate(date.getDate() - days);
        return localDateTime(date.toISOString()).slice(0, 10);
      };
      function paint() {
        calendars.replaceChildren(...[-1, 0].map((offset) => {
          const first = new Date(month);
          first.setMonth(first.getMonth() + offset);
          const cells = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
          return h('div', { className: 'cal-month' }, h('h4', {}, first.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long' })),
            h('div', { className: 'cal-days' }, ['一', '二', '三', '四', '五', '六', '日'].map((day) => h('span', {}, day)),
              Array.from({ length: (first.getDay() + 6) % 7 }, () => h('span')),
              Array.from({ length: cells }, (_, index) => {
                const date = new Date(first); date.setDate(index + 1);
                const key = isoDay(date);
                const edge = key === from.value || key === to.value;
                const inside = from.value && to.value && key > from.value && key < to.value;
                return button(index + 1, () => {
                  if (!from.value || to.value) set(key, '');
                  else set(key < from.value ? key : from.value, key < from.value ? from.value : key);
                }, { className: edge ? 'edge' : inside ? 'range' : '', 'aria-label': key, 'aria-pressed': edge });
              })));
        }));
      }
      for (const control of [from, to]) control.addEventListener('change', paint);
      paint();
      const close = showPopover(trigger, h('div', { className: 'date-picker-body' },
        h('div', { className: 'chips' }, protoButton('近 7 天', () => set(offset(6), localDate()), 'small'),
          protoButton('近 30 天', () => set(offset(29), localDate()), 'small'), protoButton('本月', () => set(localDate().slice(0, 7) + '-01', localDate()), 'small'),
          protoButton('全部时间', () => set('', ''), 'small')),
        h('div', { className: 'app-actions' },
          protoButton('‹', () => { month.setMonth(month.getMonth() - 1); paint(); }, 'small ghost', { 'aria-label': '日期上个月' }),
          protoButton('›', () => { month.setMonth(month.getMonth() + 1); paint(); }, 'small ghost', { 'aria-label': '日期下个月' })),
        calendars, h('div', { className: 'split-equal' }, field('起始日期', from), field('截止日期', to)), status,
        h('div', { className: 'app-actions' }, protoButton('取消', () => close(), 'small'),
          protoButton('应用', () => {
            if (from.value && to.value && from.value > to.value) { status.textContent = '起始日期应早于或等于截止日期。'; return; }
            close();
            return apply({ from: from.value, to: to.value });
          }, 'small primary'))), 'date-popover');
    }, 'date-trigger', { 'aria-label': '筛选日期范围' });
  return trigger;
}

export function dateInRange(date, range) {
  if (!range.from && !range.to) return true;
  return !!date && (!range.from || date >= range.from) && (!range.to || date <= range.to);
}

export const displayProfile = (preferences) => preferences.profile ?? { nickname: '我', avatarText: '我', avatarImage: '' };
export const avatarContent = (profile) => profile.avatarImage
  ? h('img', { src: profile.avatarImage, className: 'avatar-img', alt: '' })
  : h('span', {}, profile.avatarText);

async function prepareAvatar(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 ** 2) throw new Error('请选用 8 MB 以内的 PNG、JPG 或 WebP 图片');
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 112;
  try {
    const side = Math.min(image.width, image.height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, 112, 112);
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 112, 112);
    return canvas.toDataURL('image/jpeg', 0.85);
  } finally { image.close(); }
}

export function editProfile(profile, save) {
  const draft = { ...profile };
  const preview = h('span', { className: 'avatar avatar-preview' }, avatarContent(draft));
  const error = h('p', { className: 'form-error', role: 'alert' });
  let request = 0;
  const file = input('avatarFile', '', { type: 'file', accept: 'image/png,image/jpeg,image/webp', async onChange() {
    const selected = file.files[0], token = ++request;
    if (!selected) return;
    error.textContent = '';
    try {
      const url = await prepareAvatar(selected);
      if (token !== request) return;
      draft.avatarImage = url;
      preview.replaceChildren(avatarContent(draft));
    } catch (failure) { if (token === request) error.textContent = failure.message; }
  } });
  dialogForm({ title: '编辑头像与昵称',
    content: h('div', { className: 'form-stack' }, preview,
      field('昵称', input('nickname', draft.nickname, { required: true, maxlength: 16 })),
      h('div', { className: 'chips', 'aria-label': '字符头像' }, ['我', '刘', '杰', '江', '舟', '🎯'].map((text) =>
        protoButton(text, () => { request++; draft.avatarText = text; draft.avatarImage = ''; preview.replaceChildren(avatarContent(draft)); }, 'small'))),
      field('上传图片', file), error),
    onSave: ({ nickname }) => save({ ...draft, nickname: nickname.trim() }),
  });
}

const enabledData = (state, id) => state.plugins.find((plugin) => plugin.id === id && plugin.status === 'enabled')?.data;
const dayOf = (value) => value && Number.isFinite(Date.parse(value)) ? localDateTime(value).slice(0, 10) : '';
const itemRoute = (pluginId, pageId, id) => ({ pluginId, pageId, recordId: String(id) });

// 招聘记录里的 company 经常把“2027 届校园招聘正式启动”一起塞进来；
// 搜索里单独作为公司结果展示时，去掉批次与动作词，保留可辨认的主体。
const companyTitle = (value) => String(value || '')
  .replace(/[\s（(]*(?:20\d{2}|2[6-9]届)[^）)]*(?:校园招聘|秋招|春招|补招|招聘|正式启动|启动)[^）)]*$/i, '')
  .replace(/\s*(?:校园招聘|秋招|春招|补招|正式启动|启动).*$/i, '')
  .trim() || String(value || '');

const SEARCH_KIND_WEIGHT = { 公司: 70, 'Top Todo': 60, 招聘: 50, 日程: 40, 资料: 30, 手账: 20 };

function searchScore(row, query) {
  const title = String(row[1] || '').toLowerCase();
  const detail = String(row[2] || '').toLowerCase();
  let score = SEARCH_KIND_WEIGHT[row[0]] || 0;
  for (const word of query) {
    if (title === word) score += 120;
    else if (title.startsWith(word)) score += 70;
    else if (title.includes(word)) score += 35;
    else if (detail.includes(word)) score += 10;
  }
  return score;
}

export function workbenchSearch(state, value) {
  const action = enabledData(state, 'action-workbench'), mail = enabledData(state, 'mail-workflow');
  const materials = enabledData(state, 'learning-materials'), recruiting = enabledData(state, 'recruitment');
  const query = value.toLowerCase().trim().split(/\s+/);
  const indexed = [
    ...((action?.todos || []).map((row) => ['Top Todo', row.name, row.priority, itemRoute('action-workbench', 'todos', row.id), row.items.map((item) => item.content).join(' ')])),
    ...((action?.entries || []).map((row) => ['手账', row.content, row.date, itemRoute('action-workbench', 'daily', row.id)])),
    ...((mail?.companies || []).map((row) => ['公司', row.name, row.status, itemRoute('mail-workflow', 'companies', `company:${row.id}`), row.name])),
    ...((mail?.events || []).map((row) => ['日程', row.company, [row.position, dayOf(row.action_at)].filter(Boolean).join(' · '), itemRoute('mail-workflow', 'timeline', row.id)])),
    ...((materials?.materials || []).map((row) => ['资料', row.title, row.rel_path, itemRoute('learning-materials', 'materials', row.id)])),
    ...((recruiting?.postings || []).map((row) => ['招聘', row.company || row.position, [row.position, row.location].filter(Boolean).join(' · '), itemRoute('recruitment', 'opportunities', row.id), [row.company, row.position, row.location, row.raw_snippet].filter(Boolean).join(' ')])),
  ];
  const matches = indexed.filter(([kind, title, detail, , keywords]) => {
    const index = `${kind} ${title} ${detail || ''} ${keywords || ''}`.toLowerCase();
    return query.every((word) => index.includes(word));
  });

  // 招聘机会里的公司名也要能作为「公司」被搜到；三星这类只在招聘库里出现的公司，
  // 不能因为还没有公司档案就搜不到。点击后带关键词进入招聘机会，而不是落到空公司页。
  const companies = new Map();
  for (const row of matches) {
    if (row[0] !== '招聘') continue;
    const name = companyTitle(row[1]);
    if (!name) continue;
    const key = name.toLowerCase();
    const current = companies.get(key);
    if (current) current.count += 1;
    else companies.set(key, { name, count: 1, route: { pluginId: 'recruitment', pageId: 'opportunities', search: name } });
  }
  const companyRows = [...companies.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((item) => ['公司', item.name, `招聘机会 · ${item.count} 条`, item.route, item.name]);

  const seen = new Set();
  return [...companyRows, ...matches]
    .filter((row) => {
      const key = `${row[0]}|${row[1]}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((row) => ({ row, score: searchScore(row, query) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 18)
    .map((item) => item.row);
}

export function openSearch({ getSnapshot, open, searchMail }) {
  const search = input('q', '', { type: 'search', className: 'control', 'aria-label': '搜索记录', placeholder: '搜索公司、事项、手账、资料…', role: 'combobox', 'aria-controls': 'search-results', 'aria-expanded': 'false' });
  const results = h('div', { id: 'search-results', className: 'search-results', role: 'listbox', 'aria-label': '搜索结果' });
  const status = h('p', { role: 'status', className: 'filter-count' }, '输入关键词开始搜索。');
  let rows = [], selected = 0, request = 0, timer;
  const activate = (row) => { if (row) { clearTimeout(timer); request++; close(); open(row[3]); } };
  const highlight = () => {
    [...results.children].forEach((node, index) => node.setAttribute('aria-selected', String(index === selected)));
    if (rows.length) search.setAttribute('aria-activedescendant', `search-result-${selected}`);
    else search.removeAttribute('aria-activedescendant');
  };
  const paint = (next, noResults = '没有匹配的记录。') => {
    rows = next;
    selected = 0;
    results.replaceChildren(...rows.map((row, index) => protoButton([h('span', { className: 'tag' }, row[0]),
      h('span', { className: 'search-result-main' }, h('strong', {}, row[1]), h('small', {}, row[2]))],
    () => activate(row), 'ghost search-result', { id: `search-result-${index}`, role: 'option', tabindex: '-1' })));
    search.setAttribute('aria-expanded', String(!!rows.length));
    status.textContent = rows.length ? `${rows.length} 项结果` : noResults;
    highlight();
  };
  function updateSearch() {
    if (!search.isConnected) return;
    clearTimeout(timer);
    const token = ++request, query = search.value.trim();
    if (!query) return paint([], '输入关键词开始搜索。');
    const local = workbenchSearch(getSnapshot(), query);
    paint(local);
    if (!enabledData(getSnapshot(), 'mail-workflow')) return;
    timer = setTimeout(async () => {
      try {
        const result = await searchMail(query);
        if (token !== request || !results.isConnected) return;
        paint([...local, ...result.rows.map((row) => ['邮件', row.subject || '无主题', row.sender, itemRoute('mail-workflow', 'inbox', row.id)])]);
      } catch {
        if (token === request && results.isConnected) status.textContent = '邮件暂时无法搜索，可继续查看其他结果。';
      }
    }, 140);
  }
  search.addEventListener('input', updateSearch);
  search.addEventListener('keydown', (event) => {
    if (event.isComposing || !rows.length) return;
    if (event.key === 'Enter') { event.preventDefault(); activate(rows[selected]); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      highlight();
      results.children[selected]?.scrollIntoView({ block: 'nearest' });
    }
  });
  const close = dialogForm({ title: '全局搜索', content: h('div', { className: 'form-stack' }, search, status, results) });
  search.focus();
  return updateSearch;
}

export function renderToday(root, state, { navigate, run }) {
  const action = enabledData(state, 'action-workbench'), mail = enabledData(state, 'mail-workflow');
  const today = localDate();
  const events = (mail?.events || []).filter((row) => dayOf(row.action_at) === today)
    .sort((left, right) => left.action_at.localeCompare(right.action_at));
  const agenda = [...new Map(events.map((row) => [row.shared_session_id || row.id, row])).values()];
  const todos = (action?.todos || []).filter((row) => row.status === 'active');
  const pending = mail?.pending || [];
  const dates = new Set((action?.entries || []).map((row) => row.date));
  const day = new Date(`${today}T12:00`);
  if (!dates.has(today)) day.setDate(day.getDate() - 1);
  let streak = 0;
  while (dates.has(localDateTime(day.toISOString()).slice(0, 10))) { streak++; day.setDate(day.getDate() - 1); }
  const stat = (label, value, note) => h('section', { className: 'stat' }, h('div', { className: 'stat-label' }, label), h('div', { className: 'stat-value' }, value), h('div', { className: 'stat-note' }, note));
  const link = (label, target, extra) => protoButton(label, () => navigate(target, { remember: !!target.recordId }), extra || 'small ghost');
  const entry = (title, meta, action) => h('div', { className: 'list-row' }, h('div', { className: 'row-main' }, h('div', { className: 'row-title' }, title), h('div', { className: 'row-meta' }, meta)), action);
  const panel = (title, sub, action, rows, noData) => h('section', { className: 'card' },
    h('header', { className: 'card-head' }, h('div', {}, h('h3', {}, title), sub && h('p', {}, sub)), action),
    rows.length ? rows : h('p', { className: 'card-pad muted tiny' }, noData));
  const draft = h('textarea', { className: 'control today-journal-input', maxlength: 2000, required: true, 'data-draft': true, 'aria-label': '快速记手账', placeholder: '今天最值得留下的一件事…' });
  const form = h('form', { className: 'card card-pad today-journal', async onSubmit(event) {
    event.preventDefault();
    if (form.dataset.saving || !draft.value.trim()) return;
    form.dataset.saving = 'true';
    const value = draft.value;
    await run('action-workbench', 'daily.create', { date: today, content: value }, () => {
      if (draft.value === value) draft.value = '';
    });
    delete form.dataset.saving;
  } }, h('h3', {}, '快速记手账'), h('p', { className: 'muted tiny' }, '保存到「每日手账」的今天。'), draft,
  h('div', { className: 'app-actions' }, h('button', { type: 'submit', className: 'btn small' }, '保存到每日手账')));
  root.append(h('header', { className: 'app-page-head' }, h('div', {}, h('h1', { className: 'app-page-title', tabindex: '-1' }, '今日'),
    h('p', { className: 'app-page-sub' }, '今天要做什么，有什么要核对'))),
  h('div', { className: 'stats' },
    stat('今日安排', agenda.length, `${agenda.filter((event) => event.event_type === 'interview').length} 场面试`),
    stat('进行中重点', todos.length, `P0 还有 ${todos.filter((todo) => todo.priority === 'P0').length} 项`),
    stat('待确认邮件', pending.length, `共 ${pending.reduce((sum, row) => sum + (row.pending_candidates?.length || 0), 0)} 项安排`),
    stat('连续记录', `${streak} 天`, dates.has(today) ? '今天已记录' : '今天还未写手账')),
  h('div', { className: 'split' }, h('div', { className: 'stack' },
    panel('今天的节奏', new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }),
      mail && link('查看日程', { pluginId: 'mail-workflow', pageId: 'timeline' }),
      agenda.slice(0, 3).map((row) => h('div', { className: 'agenda-item' }, h('span', { className: 'agenda-time' }, localDateTime(row.action_at).slice(11)),
        h('span', { className: 'agenda-line' }), h('div', { className: 'agenda-body' }, h('h4', {}, row.company), h('p', {}, row.position)),
        link('查看', itemRoute('mail-workflow', 'timeline', row.id)))), '今天没有求职日程。'),
    panel('接下来推进', '只显示最重要的 3 项', action && link('全部 Top Todo', { pluginId: 'action-workbench', pageId: 'todos' }),
      todos.slice(0, 3).map((row) => entry(row.name, `${row.priority} · ${row.items.filter((item) => item.done).length} / ${row.items.length} 个小行动`,
        protoButton(icon('check', 13), () => run('action-workbench', 'todo.update', { id: row.id, status: 'done' }), 'small ghost', { 'aria-label': `完成${row.name}` }))), '没有进行中的重点事项。')),
  h('aside', { className: 'stack' },
    panel('需要你核对', null, mail && link('进入收件箱', { pluginId: 'mail-workflow', pageId: 'inbox' }),
      pending.slice(0, 3).map((row) => entry(row.subject, `${row.pending_candidates?.length || 1} 项 · ${row.reason || ''}`,
        link('核对', itemRoute('mail-workflow', 'inbox', row.id), 'small'))), '没有待确认的邮件。'),
    action && form)));
}
