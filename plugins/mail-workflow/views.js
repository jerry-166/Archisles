import { button, dateLabel, dialogForm, empty, field, h, input, localDate, localDateTime, pageControls, pageSlice, searchForm, select } from '../../shared/ui.js';
import { allMail, formatTime, readHistory } from './settings-ui.js';
import { dateInRange, dateRangeControl, protoButton } from '../../renderer/v030/shell-parts.js';

function nextPage(context, state, key, label) {
  return (page) => {
    state[key] = page;
    return Promise.resolve(context.refresh()).then(() => {
      const nav = [...document.querySelectorAll('main [role="navigation"]')].find((node) => node.getAttribute('aria-label') === label);
      nav?.querySelector('[data-focus-key="page-result"]')?.focus({ preventScroll: true });
    });
  };
}

export function inboxView(context, { source, candidateDetails }) {
  const { data, uiState, refresh } = context;
  const targetId = context.locate ? context.recordId : undefined;
  const pendingTarget = data.pending.find((row) => row.id === targetId);
  if (targetId) {
    uiState.mailInboxTab = pendingTarget ? 'pending' : 'history';
    queueMicrotask(() => {
      if (context.isCurrent()) {
        if (pendingTarget) candidateDetails(pendingTarget);
        else source(targetId);
      }
    });
  }
  const current = uiState.mailInboxTab || (data.pending.length ? 'pending' : 'history');
  const tabs = h('div', { className: 'tabs', role: 'group', 'aria-label': '邮件视图' },
    [['pending', `待确认（${data.pending.length}）`], ['history', '全部邮件'], ['jobs', '读取记录']].map(([key, label]) => button(label,
      () => { uiState.mailInboxTab = key; refresh(); }, { 'aria-pressed': key === current, className: `tab ${key === current ? 'active' : ''}` })));
  if (current === 'history') return [tabs, allMail(context, source)];
  if (current === 'jobs') return [tabs, readHistory(context)];
  const page = pageSlice(data.pending, uiState.pendingMailPage, 20, targetId || context.returnRecordId);
  uiState.pendingMailPage = page.page;
  const articles = page.rows.map((row) => h('article', { className: 'list-row', 'data-record-id': row.id },
    h('div', { className: 'row-main' }, h('h2', { className: 'row-title' }, row.subject || '无主题'),
    h('p', { className: 'tiny muted' }, `待确认 · ${row.pending_candidates.length} 项 · ${formatTime(row.received_at)}`),
    row.reason && h('p', { className: 'tiny muted' }, row.reason)),
    h('div', { className: 'toolbar-actions' }, button('查看待核对项', () => candidateDetails(row)),
      button('查看原文', () => source(row.id)))));
  return [tabs, articles.length ? h('div', { className: 'list-card' }, articles) : empty('当前没有待确认邮件', '读取后，需人工核对的安排会显示在这里。'),
    pageControls(page, nextPage(context, uiState, 'pendingMailPage', '待确认分页'), '待确认分页')];
}

const companyStatuses = [['applying', '应聘中'], ['interviewing', '面试中'], ['offered', '收到录用'], ['rejected', '未通过'], ['closed', '已结束']];
export function companyView(context, { source, manageCompany, manageAlias, candidateDetails, eventCard }) {
  const { data, uiState, refresh, recordId, navigate } = context;
  const company = recordId?.startsWith('company:') && data.companies.find((item) => `company:${item.id}` === recordId);
  const term = (uiState.companyQuery || '').toLocaleLowerCase();
  const rows = data.companies.filter((item) => item.name.toLocaleLowerCase().includes(term));
  const page = pageSlice(rows, uiState.companyPage, 20, Number((context.returnRecordId || recordId || '').split(':')[1]) || undefined);
  uiState.companyPage = page.page;
  function browser() {
    return h('aside', { className: 'company-browser card card-pad' },
      searchForm('搜索公司', uiState.companyQuery || '', '公司名称', (value) => { uiState.companyQuery = value; uiState.companyPage = 0; refresh(); }),
      page.rows.map((item) => h('div', { 'data-record-id': `company:${item.id}` },
        button([h('strong', {}, item.name), h('span', { className: 'tiny muted' }, `${companyStatuses.find(([key]) => key === item.status)?.[1] || '应聘中'} · ${data.applications.filter((row) => row.company_id === item.id).length} 个流程`)],
          () => {
            uiState.companyApplication = '';
            return navigate({ pluginId: 'mail-workflow', pageId: 'companies', recordId: `company:${item.id}` }, { remember: true });
          },
          { className: `company-item ${item === company ? 'active' : ''}`, 'aria-label': `查看${item.name}公司档案` }))),
      !page.total && h('p', { className: 'tiny muted' }, term ? '没有匹配的公司' : '还没有公司档案'),
      pageControls(page, nextPage(context, uiState, 'companyPage', '公司分页'), '公司分页'));
  }
  if (!company) return h('div', { className: 'company-layout-live' }, browser(),
    empty(recordId ? '公司档案已不可用' : '选择一家公司', '按岗位查看流程安排、邮件和备注。'));
  const applications = data.applications.filter((row) => row.company_id === company.id);
  const notices = data.company_inbox.filter((row) => row.company_id === company.id || row.company === company.name);
  const activeId = String(uiState.companyApplication || '');
  const active = applications.find((application) => String(application.id) === activeId);
  const companyNoticePage = pageSlice(notices, uiState.companyNoticesPage, 10);
  uiState.companyNoticesPage = companyNoticePage.page;
  const linkedInterviews = new Map(data.interviews.map((interview) => [interview.event_id, interview]));
  const events = data.events.filter((event) =>
    event.company_id === company.id && (!active || linkedInterviews.get(event.id)?.application_id === active.id));
  const flowsPage = pageSlice(active ? [active] : applications, uiState.companyFlowsPage, 12);
  uiState.companyFlowsPage = flowsPage.page;
  const eventPage = pageSlice(events, uiState.companyEventsPage, 12);
  uiState.companyEventsPage = eventPage.page;
  const library = context.pluginData?.('learning-materials');
  const materials = library?.materials.filter((row) => row.company?.id === String(company.id)) || [];
  const attachMaterial = () => {
    const choices = library.materials.filter((row) => !row.missing && !row.company);
    dialogForm({ title: '关联学习资料', description: '选择一篇尚未关联公司的本地资料。',
      content: choices.length ? field('学习资料', select('materialId', '', [['', '请选择'], ...choices.map((row) => [row.id, `${row.title} · ${row.rel_path}`])], { required: true }))
        : h('p', { className: 'muted' }, '没有可关联的资料，可先在学习资料中添加本地目录。'),
      onSave: choices.length ? ({ materialId }) => context.runPlugin('learning-materials', 'material.company', { id: materialId, companyId: String(company.id) }) : undefined,
    });
  };
  return h('div', { className: 'company-layout-live' }, browser(), h('section', { className: 'form-stack', 'data-record-id': recordId },
    h('div', { className: 'settings-card' },
      h('h2', {}, company.name), h('p', { className: 'tiny muted' }, companyStatuses.find(([key]) => key === company.status)?.[1] || '应聘中'),
      company.notes && h('p', { className: 'pre-wrap' }, company.notes),
      h('div', { className: 'toolbar-actions' }, button('公司备注与状态', () => manageCompany(company, companyStatuses)),
        button('确认公司 / 岗位别名', () => manageAlias(company)), library && button('关联资料', attachMaterial))),
    materials.length > 0 && h('details', { className: 'settings-card' }, h('summary', {}, `关联资料 · ${materials.length}`),
      h('div', { className: 'mail-contained toolbar-actions' }, materials.slice(0, 50).map((row) => button(row.title,
        () => navigate({ pluginId: 'learning-materials', pageId: 'materials', recordId: row.id }, { remember: true }), { className: 'text-link' })),
      materials.length > 50 && button('查看学习资料', () => navigate({ pluginId: 'learning-materials', pageId: 'materials' }, { remember: true })))),
    notices.length > 0 && h('section', { className: 'settings-card' },
      h('h3', {}, `待补充通知 · ${notices.length}`),
      companyNoticePage.rows.map((row) => h('article', { className: 'settings-card', 'data-view-key': `notice:${row.id}:${row.candidate?.record_key || ''}` },
        h('p', {}, row.subject || '待补充岗位或安排'), h('div', { className: 'toolbar-actions' },
          button('查看原文', () => source(row.id)), button('核对此项安排', () => candidateDetails(row))))),
      pageControls(companyNoticePage, nextPage(context, uiState, 'companyNoticesPage', '公司通知分页'), '公司通知分页')),
    applications.length > 0 && h('section', { className: 'settings-card' }, h('h3', {}, `应聘流程 · ${applications.length}`),
      field('按岗位及批次查看', select('flow', active ? String(active.id) : '', [['', '全部岗位及批次'], ...applications.map((row) => [String(row.id), `${row.position || '岗位待确认'}${row.batch ? ` · ${row.batch}` : ''} · #${row.id}`])], {
        onChange: (event) => { uiState.companyApplication = event.target.value; uiState.companyEventsPage = 0; uiState.companyFlowsPage = 0; refresh(); },
      })),
      flowsPage.rows.map((row) => h('article', { className: 'settings-card', 'data-view-key': `application:${row.id}` },
        h('h3', {}, `${row.position || '岗位待确认'}${row.batch ? ` · ${row.batch}` : ''}`),
        h('p', { className: 'tiny muted' }, `${row.stage || row.status || '进行中'}${row.latest_outcome ? ` · ${row.latest_outcome}` : ''}`),
        row.sources.length > 0 && h('details', {}, h('summary', {}, `邮件来源 · ${row.sources.length}`),
          h('div', { className: 'mail-contained toolbar-actions', tabindex: '0' }, row.sources.map((message) => button(`原文：${message.subject}`, () => source(message.id), { className: 'text-link' })))))),
      pageControls(flowsPage, nextPage(context, uiState, 'companyFlowsPage', '应聘流程分页'), '应聘流程分页')),
    h('h3', {}, `求职安排 · ${events.length}`), eventPage.rows.map(eventCard),
    pageControls(eventPage, nextPage(context, uiState, 'companyEventsPage', '公司安排分页'), '公司安排分页')));
}

const dayKey = (event) => event.action_at ? localDateTime(event.action_at).slice(0, 10) : '';
const eventCompare = (a, b) => (Date.parse(a.action_at) || Infinity) - (Date.parse(b.action_at) || Infinity) || a.id - b.id;
function scheduleGroups(rows, eventCard) {
  const groups = new Map();
  for (const event of rows) {
    const date = dayKey(event);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(event);
  }
  return [...groups].map(([date, events]) => h('section', { className: 'form-stack' },
    h('h2', {}, date || '时间待定'), events.map(eventCard)));
}
const scheduleMatches = (filters, event) => (!filters.type || event.event_type === filters.type)
  && (!filters.status || event.status === filters.status)
  && (!filters.query || `${event.company} ${event.position || ''}`.toLocaleLowerCase().includes(filters.query.toLocaleLowerCase()))
  && dateInRange(dayKey(event), filters);
function scheduleTools(context, typeLabels, statusLabels) {
  const state = context.uiState, filters = state.timelineFilters ||= {};
  const update = (patch) => { Object.assign(filters, patch); state.timelinePage = state.mailCalendarPage = 0; return context.refresh(); };
  const search = searchForm('搜索求职日程', filters.query || '', '公司或岗位', (value) => update({ query: value }));
  return h('div', { className: 'filter-card' }, h('div', { className: 'filter-row' }, search,
    select('type', filters.type || '', [['', '全部类型'], ...typeLabels], { 'aria-label': '日程类型', onChange: (event) => update({ type: event.target.value }) }),
    select('status', filters.status || '', [['', '全部状态'], ...statusLabels], { 'aria-label': '日程状态', onChange: (event) => update({ status: event.target.value }) }),
    dateRangeControl(filters, update),
    protoButton('清空筛选', () => { search.querySelector('input').value = ''; return update({ type: '', status: '', query: '', from: '', to: '' }); }, 'small ghost')));
}

export function timelineView(context, { typeLabels, statusLabels, eventCard }) {
  const { data, uiState, recordId, locate } = context;
  const filters = uiState.timelineFilters ||= {};
  const target = locate && data.events.find((event) => String(event.id) === recordId);
  if (target && !scheduleMatches(filters, target)) Object.assign(filters, { type: '', status: '', query: '', from: '', to: '' });
  const rows = data.events.filter((event) => scheduleMatches(filters, event)).sort(eventCompare);
  const page = pageSlice(rows, uiState.timelinePage, 20, target?.id);
  uiState.timelinePage = page.page;
  return [
    scheduleTools(context, typeLabels, statusLabels),
    recordId && !data.events.some((event) => String(event.id) === recordId) && h('p', { className: 'warning-banner' }, '来源日程已删除或无法定位。'),
    page.total ? scheduleGroups(page.rows, eventCard) : empty(filters.query || filters.type || filters.status ? '没有匹配的求职安排' : '还没有求职安排', '可在邮件中读取或确认安排。'),
    pageControls(page, nextPage(context, uiState, 'timelinePage', '时间线分页'), '时间线分页'),
  ];
}

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function calendarView(context, { eventCard, typeLabels, statusLabels }) {
  const { data, uiState, recordId, locate, refresh } = context;
  const today = localDate();
  const target = locate && data.events.find((event) => String(event.id) === recordId);
  const filters = uiState.timelineFilters ||= {};
  uiState.mailMonth ||= today.slice(0, 7);
  uiState.mailDay ??= today;
  if (target) {
    if (!scheduleMatches(filters, target)) Object.assign(filters, { type: '', status: '', query: '', from: '', to: '' });
    uiState.mailDay = dayKey(target) || 'undated';
    if (uiState.mailDay !== 'undated') uiState.mailMonth = uiState.mailDay.slice(0, 7);
  }
  const month = uiState.mailMonth;
  const rank = (event) => String(event.id) === recordId ? -1 : event.status === 'completed' ? 0 : ['pending', 'processed'].includes(event.status) ? 1 : 2;
  const canonical = new Map();
  for (const event of data.events.filter((row) => scheduleMatches(filters, row))) {
    const key = event.shared_session_id || `event:${event.id}`;
    if (!canonical.has(key) || rank(event) < rank(canonical.get(key))) canonical.set(key, event);
  }
  const byDay = new Map();
  for (const event of [...canonical.values()].sort(eventCompare)) {
    const key = dayKey(event) || 'undated';
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(event);
  }
  const showMonth = (value) => {
    if (!value) return;
    uiState.mailMonth = value;
    uiState.mailDay = value === today.slice(0, 7) ? today : '';
    uiState.mailCalendarPage = 0;
    refresh();
  };
  const monthStart = new Date(`${month}-01T12:00:00`);
  const shiftMonth = (offset) => {
    const date = new Date(monthStart);
    date.setMonth(date.getMonth() + offset);
    showMonth(dateKey(date).slice(0, 7));
  };
  const showDay = (value) => {
    uiState.mailDay = value;
    uiState.mailCalendarPage = 0;
    refresh();
  };
  const startOffset = (monthStart.getDay() + 6) % 7;
  const monthLength = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate();
  const days = Array.from({ length: monthLength }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, '0')}`;
    const events = byDay.get(date) || [];
    return button(h('span', {}, h('strong', {}, index + 1),
      events.slice(0, 2).map((event) => h('span', { className: `day-event tag ${event.event_type === 'written_test' ? 'red' : event.event_type === 'assessment' ? 'amber' : 'blue'}` },
        `${localDateTime(event.action_at).slice(11)} ${event.company}`)),
      events.length > 2 && h('span', { className: 'mail-calendar-count' }, `＋${events.length - 2}`)),
      () => showDay(date), { className: 'mail-calendar-day', 'aria-label': `${date}${events.length ? ` · ${events.length} 项安排` : ''}`,
        'aria-current': date === today ? 'date' : undefined, 'aria-pressed': date === uiState.mailDay });
  });
  const page = pageSlice(byDay.get(uiState.mailDay) || [], uiState.mailCalendarPage, 15, target?.id);
  uiState.mailCalendarPage = page.page;
  return [scheduleTools(context, typeLabels, statusLabels), h('div', { className: 'calendar-layout-live' }, h('section', { className: 'settings-card form-stack' },
    h('div', { className: 'toolbar-actions mail-calendar-toolbar' }, button('上个月', () => shiftMonth(-1)),
      input('month', month, { type: 'month', 'aria-label': '求职日历月份', onChange: (event) => showMonth(event.target.value) }),
      button('下个月', () => shiftMonth(1)), button('回到今天', () => showMonth(today.slice(0, 7))),
      button(`时间待定（${byDay.get('undated')?.length || 0}）`, () => showDay('undated'), { 'aria-pressed': uiState.mailDay === 'undated' })),
    h('div', { className: 'mail-calendar-grid', role: 'group', 'aria-label': '月历' },
      ['一', '二', '三', '四', '五', '六', '日'].map((name) => h('span', { className: 'mail-calendar-weekday', 'aria-hidden': 'true' }, name)),
      Array.from({ length: startOffset }, () => h('span', { 'aria-hidden': 'true' })), days)),
  h('aside', { className: 'settings-card form-stack schedule-month-details' },
  recordId && !data.events.some((event) => String(event.id) === recordId) && h('p', { className: 'warning-banner' }, '来源日程已删除或无法定位。'),
  uiState.mailDay ? [
    h('h2', {}, uiState.mailDay === 'undated' ? '时间待定' : dateLabel(uiState.mailDay)),
    page.total ? page.rows.map(eventCard) : h('p', { className: 'muted' }, '这一天没有求职安排。'),
    pageControls(page, nextPage(context, uiState, 'mailCalendarPage', '当日安排分页'), '当日安排分页'),
  ] : h('p', { className: 'muted' }, '选择日期查看当天的求职安排。')))];
}
