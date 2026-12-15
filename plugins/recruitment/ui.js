import {
  h, button, field, input, select, pageHeader, dialogForm, empty, guarded, pathField, searchForm, pageSlice, pageControls,
} from '../../shared/ui.js';
import { dateInRange, dateRangeControl, protoButton } from '../../renderer/v030/shell-parts.js';

const statuses = [['pending', '待处理'], ['interested', '感兴趣'], ['applied', '已投递'], ['ignored', '已忽略']];
const degrees = [['unlimited', '不限学历'], ['associate', '专科'], ['bachelor', '本科'], ['master', '硕士'], ['phd', '博士']];
const sources = [['wechat', '招聘机会'], ['sma', '校招库']];
const filters = [['kept', '保留'], ['filtered_degree', '学历过滤'], ['filtered_major', '专业过滤'], ['image_only', '图片海报'], ['not_recruitment', '非招聘']];
const jobs = { running: '同步中', unchanged: '已是最新', completed: '同步完成', cancelled: '已取消', failed: '同步失败', interrupted: '上次同步中断' };
const PAGE_LIMIT = 50;

const sortedOptions = (rows, key) => [...new Set(rows.map((row) => row[key]).filter(Boolean))]
  .sort((left, right) => left.localeCompare(right, 'zh-CN')).map((value) => [value, value]);

function eligible(row, view) {
  const query = (view.q || '').toLowerCase();
  const text = [row.company, row.position, row.location, row.raw_snippet].join(' ').toLowerCase();
  return text.includes(query)
    && (!view.location || row.location?.toLowerCase().includes(view.location.toLowerCase()))
    && dateInRange(/^\d{4}-\d{2}-\d{2}/.exec(row.full_date || '')?.[0] || row.first_seen_at?.slice(0, 10), view)
    && ['status', 'degree_min', 'batch', 'industry', 'filter_status'].every((key) => !view[key] || row[key] === view[key]);
}

export function mount(root, context) {
  const { data, uiState, run, locate, recordId } = context;
  const act = (fn) => guarded(context, fn);
  const target = locate && recordId && data.postings.find((row) => row.id === recordId);
  const incomingSearch = String(context.search || '').trim();
  if (target) uiState.source = target.source;
  // 全局搜索按公司跳转时还没有公司档案可打开：直接带关键词进入校招库，
  // 让同名批次（例如三星的几条校招）一起出现，而不是落到空的公司页。
  else if (incomingSearch) uiState.source = 'sma';
  const source = uiState.source || 'wechat';
  const campus = source === 'sma';
  uiState.views ||= {};
  const view = uiState.views[source] ||= { filter_status: 'kept' };
  if (target && !eligible(target, view)) Object.assign(view, {
    q: '', location: '', status: '', degree_min: '', batch: '', industry: '', from: '', to: '', filter_status: target.filter_status,
  });
  if (!target && incomingSearch) Object.assign(view, {
    q: incomingSearch, location: '', status: '', degree_min: '', batch: '', industry: '', from: '', to: '', filter_status: '', page: 0,
  });
  const change = (values) => {
    Object.assign(view, values, { page: 0 });
    return context.refresh();
  };
  const sourceRows = data.postings.filter((row) => row.source === source);
  const rows = sourceRows.filter((row) => eligible(row, view)).sort((left, right) => (
    (right.full_date || right.first_seen_at).localeCompare(left.full_date || left.first_seen_at)
    || left.company.localeCompare(right.company, 'zh-CN') || left.id.localeCompare(right.id)
  ));
  const result = pageSlice(rows, view.page, PAGE_LIMIT, target?.id);
  view.page = result.page;

  function bringResultsIntoView() {
    if (!context.isCurrent()) return;
    const results = document.querySelector('#posting-results');
    results?.focus({ preventScroll: true });
    results?.scrollIntoView({ block: 'start' });
  }
  const flip = async (index) => {
    view.page = index;
    await context.refresh();
    bringResultsIntoView();
  };
  const importRows = () => dialogForm({
    title: '导入招聘 JSON',
    description: '选择文件中的招聘记录来源。投递状态会在重新导入时保留。',
    content: h('div', { className: 'form-stack' },
      field('来源', select('source', source, [['wechat', '微信群招聘'], ['sma', '校招库']])),
      pathField(context, '文件完整路径', 'recruitment')),
    onSave: async (values) => {
      const imported = await run('postings.import', values);
      if (!imported.cancelled) context.toast(`新增 ${imported.imported} 条，更新 ${imported.updated} 条`);
    },
    submitLabel: '导入',
  });
  const settings = () => {
    const keepDegrees = h('fieldset', { className: 'recruitment-degree-settings' }, h('legend', {}, '保留的学历档位'),
      ...degrees.map(([key, name]) => h('label', { className: 'setting-toggle' },
        h('input', { type: 'checkbox', value: key, checked: data.settings.keepDegrees.includes(key) }), name)));
    return dialogForm({
      title: '招聘过滤设置',
      content: h('div', { className: 'form-stack' }, keepDegrees,
        field('专业白名单', input('majors', data.settings.majorWhitelist.join('，'))),
        h('p', { className: 'muted tiny' }, '专业可用逗号分隔。没有专业限制的机会会保留，手动捞回的记录也会保留。')),
      onSave: (values) => run('postings.settings', {
        keepDegrees: [...keepDegrees.querySelectorAll('input:checked')].map((option) => option.value),
        majorWhitelist: values.majors.split(/[,，]/).map((value) => value.trim()).filter(Boolean),
      }),
    });
  };
  const showPosting = (row) => dialogForm({
    title: row.company || '招聘详情',
    description: [row.position, row.location, row.full_date].filter(Boolean).join(' · '),
    variant: 'reading',
    content: h('div', { className: 'form-stack recruitment-detail' },
      row.major_requirement && h('p', {}, `专业要求：${row.major_requirement}`),
      row.evaluation && h('p', {}, row.evaluation),
      h('pre', { className: 'pre-wrap' }, row.raw_snippet || '这条记录没有可展示的招聘原文。'),
      row.image_url && h('p', { className: 'path-text' }, `原图片地址：${row.image_url}`)),
  });
  const statusButtons = h('div', { className: 'toolbar-actions recruitment-scope', role: 'group', 'aria-label': '投递状态筛选' },
    ...[['', '全部状态'], ...statuses].map(([value, label]) => button(label, () => change({ status: value }), {
      className: (view.status || '') === value ? 'selected-chip' : '',
      'aria-pressed': (view.status || '') === value,
    })));
  const filtersForSource = [
    ['batch', '招聘批次', sortedOptions(sourceRows, 'batch')], ['industry', '行业筛选', sortedOptions(sourceRows, 'industry')],
  ].filter(([, , options]) => options.length);
  const filterToolbar = h('div', { className: 'toolbar-actions recruitment-filters' },
    ...filtersForSource.map(([key, label, options]) => field(label, select(key, view[key] || '',
      [['', '全部'], ...options], { onChange: (event) => change({ [key]: event.target.value }) }))),
    campus && field('过滤结果', select('filter_status', view.filter_status,
      [['', '全部'], ...filters], { onChange: (event) => change({ filter_status: event.target.value }) })));
  const area = input('location', view.location || '', {
    type: 'search', placeholder: '搜索地区', 'data-draft': true,
  });
  const search = searchForm(campus ? '搜索校招库' : '搜索招聘机会', view.q || '', '搜索公司、岗位、地区或原文',
    (value) => change({ q: value, location: area ? area.value.trim() : '' }));
  if (area) search.insertBefore(field('地区筛选', area), search.lastElementChild);
  const filterTabs = !campus && h('div', {
    className: 'toolbar-actions recruitment-scope', role: 'group', 'aria-label': '过滤结果',
  }, ...[...filters, ['', '全部结果']].map(([value, label]) => button(label, () => change({ filter_status: value }), {
    className: view.filter_status === value ? 'selected-chip' : '', 'aria-pressed': view.filter_status === value,
  })));
  const card = (row) => {
    const chips = [row.location, row.batch, row.industry, row.nature, degrees.find(([key]) => key === row.degree_min)?.[1]].filter(Boolean);
    return h('article', { className: 'list-row recruitment-live-row', 'data-record-id': row.id, tabindex: '-1' },
      h('div', { className: 'row-main' }, h('div', { className: 'recruitment-card-heading' },
        h('div', {}, h('h2', {}, row.company || '未提取公司'), row.position && h('p', { className: 'recruitment-position' }, row.position)),
        row.full_date && h('span', { className: 'muted tiny' }, row.full_date)),
      h('div', { className: 'recruitment-labels' }, ...chips.map((label) => h('span', { className: 'status-tag' }, label))),
      row.major_requirement && h('p', { className: 'muted tiny recruitment-excerpt' }, `专业：${row.major_requirement}`),
      row.filter_reason && h('p', { className: 'muted tiny' }, row.filter_reason)),
      h('div', { className: 'toolbar-actions recruitment-card-actions' },
        select('status', row.status, statuses, {
          'aria-label': `${row.company}投递状态`,
          onChange: act(async (event) => {
            const node = event.target;
            try { await run('postings.status', { id: row.id, status: node.value }); }
            catch (error) { node.value = row.status; throw error; }
          }),
        }),
        row.filter_status !== 'kept' && button('手动捞回', act(() => run('postings.recover', { id: row.id }))),
        row.apply_url && button('打开申请链接', act(() => run('postings.open', { id: row.id }))),
        row.source_url && button('查看来源', act(() => run('postings.open', { id: row.id, source: true }))),
        button('查看原文与详情', () => showPosting(row))));
  };
  const sync = data.job?.status === 'running';
  const browse = h('div', { className: 'tabs recruitment-switch', role: 'group', 'aria-label': '招聘浏览入口' },
    ...sources.map(([id, label]) => button([label, h('span', {}, data.postings.filter((row) => row.source === id).length)], () => { uiState.source = id; return context.refresh(); },
      { className: `tab ${source === id ? 'active' : ''}`, 'aria-label': label, 'aria-pressed': source === id })));
  root.append(pageHeader('求职', campus ? '校招库' : '招聘机会',
    campus ? '按批次、行业与地区查找机会。' : '浏览收集的招聘机会，更新自己的投递状态。',
    button('导入 JSON', importRows, { className: 'primary' })), browse,
  h('div', { className: 'toolbar-actions recruitment-tools' },
    campus && button('同步校招库', act(() => run('sma.sync', {})), { disabled: sync }),
    campus && button('强制刷新校招库', act(() => run('sma.sync', { force: true })), { disabled: sync }),
    sync && button('取消同步', act(() => run('sma.cancel', {}))),
    button('过滤设置', settings)));
  if (data.job && (campus || sync)) root.append(h('p', {
    className: 'muted tiny', role: 'status',
  }, `最近同步：${jobs[data.job.status] || data.job.status} · ${data.job.rows || 0} 条${data.job.error ? ` · ${data.job.error}` : ''}`));
  const clear = () => {
    search.querySelector('[name="search"]').value = '';
    area.value = '';
    return change({ q: '', location: '', status: '', degree_min: '', batch: '', industry: '', filter_status: '', from: '', to: '' });
  };
  const advanced = h('details', { className: 'recruitment-advanced', 'data-view-key': 'recruitment-advanced' }, h('summary', {}, '更多筛选'),
    field('学历筛选', select('degree_min', view.degree_min || '', [['', '全部'], ...degrees], { onChange: (event) => change({ degree_min: event.target.value }) })), filterTabs);
  root.append(h('section', { className: 'filter-card recruitment-filter-card', 'aria-label': '筛选招聘' },
    h('div', { className: 'filter-row' }, search, filterToolbar, dateRangeControl(view, change), advanced, protoButton('清空筛选', clear, 'small ghost')),
    statusButtons));
  if (context.locate && context.recordId && !target) {
    root.append(h('p', { className: 'warning-banner', role: 'status' }, '这条招聘机会已删除或暂时无法定位。'));
  }
  if (!rows.length) root.append(sourceRows.length
    ? empty('没有匹配的机会', '可以清空筛选并重新查找。')
    : empty(campus ? '还没有校招库记录' : '还没有招聘机会', campus ? '可以主动同步校招库，或导入招聘 JSON。' : '导入招聘 JSON 后即可浏览。'));
  const cards = h('div', { className: 'list-card recruitment-live-results' }, ...result.rows.map(card));
  root.append(h('p', { className: 'muted tiny', id: 'posting-results', tabindex: '-1' },
    `共 ${result.total} 条${result.total ? ` · 第 ${result.page + 1} 页` : ''}`), cards);
  const paging = pageControls(result, flip, '招聘结果分页');
  if (paging) root.append(paging);
  if (target) requestAnimationFrame(() => {
    if (!context.isCurrent()) return;
    const anchor = [...cards.children].find((node) => node.dataset.recordId === target.id);
    anchor?.focus({ preventScroll: true });
    anchor?.scrollIntoView({ block: 'nearest' });
  });
  return () => {};
}
