/**
 * v0.3.2 客户端真实数据层。
 *
 * 原型页面里的示例数据是内联在模板字符串里的；本文件在页面注入之后，
 * 用主进程只读层（shared/dashboard-read.js）的真实数据重绘「数据页」，样式与行结构
 * 完全沿用原型已有的 class，不新增视觉元素。
 *
 * 约定：
 * - 读：日程 / 招聘 / 公司 / 手账读客户端库（`client/data/workbench.db`）；
 *   邮件、学习资料、成长档案、庆祝效果优先读插件快照（插件才是真正在写业务数据的那一层），
 *   快照为空时回退到本地库，保证从 Web 端导入的旧数据仍然可见。
 * - 写：日程 / 招聘 / 手账经 `workbench.write` 落到客户端库；邮件核对、邮箱读取、提醒规则、
 *   目录扫描、学习记录、成就设置、庆祝效果都经 `workbench.run` 调对应插件命令，避免两套业务逻辑。
 * - 读不到本地求职数据库时保留原型示例数据，并在「今日」页顶部说明原因，不静默显示假数据。
 * - 行内按钮用 data-live-* 属性，由本文件自己处理，不触发原型的示例弹窗。
 */
(() => {
  'use strict';

  const bridge = window.workbench;
  if (!bridge || typeof bridge.api !== 'function') return;

  const api = bridge.api;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
  const pad = (value) => String(value).padStart(2, '0');
  const parse = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const clock = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const monthDay = (date) => `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  // 通知只需要相对日期：今天/昨天给出具体时刻，更早的给月-日，避免一屏都是完整时间戳。
  const shortWhen = (date) => {
    if (!date) return '';
    const now = new Date();
    const start = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
    const days = Math.round((start(now) - start(date)) / 86400000);
    if (days === 0) return `今天 ${clock(date)}`;
    if (days === 1) return `昨天 ${clock(date)}`;
    return `${monthDay(date)} ${clock(date)}`;
  };
  const fullDay = (date) => `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  const dayKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const ICONS = {
    interview: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/>',
    written_test: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 12h6M9 16h6"/>',
    assessment: '<path d="M9 3h6v3H9z"/><path d="M6 5h3v3H6zM15 5h3v3h-3z"/><path d="M6 8v13h12V8"/>',
    offer: '<path d="M12 2l3 6 6 .9-4.4 4.3 1 6.3L12 16.6 6.4 19.5l1-6.3L3 8.9 9 8z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    building: '<path d="M4 21V4h11v17M15 9h5v12M8 8h3M8 12h3M8 16h3M2 21h20"/>',
    file: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    mail: '<path d="M3 6h18v12H3z"/><path d="M3 7l9 6 9-6"/>',
    merge: '<circle cx="9" cy="12" r="5.5"/><circle cx="15" cy="12" r="5.5"/>',
    undo: '<path d="M4 9h11a5 5 0 010 10H8"/><path d="M8 5L4 9l4 4"/>',
    back: '<path d="M19 12H5"/><path d="M11 18l-6-6 6-6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>'
  };
  const icon = (name, size = 14) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.clock}</svg>`;

  const tag = (text, tone = '') => `<span class="tag ${tone}">${esc(text)}</span>`;
  const btn = (label, variant, attrs = '') => `<button class="btn ${variant}" ${attrs}>${label}</button>`;
  const emptyState = (text) => `<div class="state-demo" style="border:0"><div><p>${esc(text)}</p></div></div>`;

  const TYPES = {
    interview: { label: '面试', tone: 'blue', soft: 'var(--accent-soft)', ink: 'var(--accent)', icon: 'interview' },
    written_test: { label: '笔试', tone: 'red', soft: 'var(--red-soft)', ink: 'var(--red)', icon: 'written_test' },
    assessment: { label: '测评', tone: 'amber', soft: 'var(--amber-soft)', ink: 'var(--amber)', icon: 'assessment' },
    offer: { label: 'Offer', tone: 'green', soft: 'var(--green-soft)', ink: 'var(--green)', icon: 'offer' }
  };
  const typeOf = (value) => TYPES[value] || { label: value || '安排', tone: '', soft: 'var(--hover)', ink: 'var(--muted)', icon: 'clock' };
  const STATUS = {
    pending: ['待处理', 'amber'],
    scheduled: ['待处理', 'amber'],
    completed: ['已完成', 'green'],
    declined: ['已婉拒', ''],
    expired: ['已过期', ''],
    cancelled: ['已取消', ''],
    missed: ['已错过', 'red'],
    accepted: ['已接受', 'green'],
    skipped: ['已跳过', ''],
    failed: ['失败', 'red'],
    unknown: ['待核对', 'amber']
  };
  const statusOf = (value) => STATUS[value] || [value || '未标注', ''];
  const STAGES = { interview: '面试中', written_test: '笔试中', assessment: '测评中', offer: '已拿 Offer', offered: '已拿 Offer', rejected: '已结束' };
  const POSTING_STATUS = {
    pending: ['待处理', 'amber'],
    interested: ['感兴趣', 'blue'],
    applied: ['已投递', 'green'],
    ignored: ['已忽略', '']
  };
  const DEGREE = { unlimited: '不限学历', associate: '大专及以上', bachelor: '本科及以上', master: '硕士及以上', phd: '博士', doctor: '博士' };
  // 与 server/routes.js 的写入白名单一致：状态只认这几项，其余值一律拒绝。
  const EVENT_STATUS_CHOICES = ['pending', 'processed', 'completed', 'declined', 'expired'];
  const POSTING_STATUS_CHOICES = ['pending', 'interested', 'applied', 'ignored'];
  const optionsOf = (values, current, labelOf) => values
    .map((value) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(labelOf(value))}</option>`).join('');
  /** 给 datetime-local 用的本地时间字符串；无效或空返回空串，表示「时间待定」。 */
  const localInput = (value) => {
    const date = parse(value);
    return date ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${clock(date)}` : '';
  };
  const offsetLabel = (minutes) => {
    if (minutes % 1440 === 0) return `提前 ${minutes / 1440} 天`;
    if (minutes % 60 === 0) return `提前 ${minutes / 60} 小时`;
    return `提前 ${minutes} 分钟`;
  };
  const RULE_CHANNEL_LABEL = { both: '桌面 + 邮件', browser: '仅桌面', email: '仅邮件' };
  const ruleChannelLabel = (value) => RULE_CHANNEL_LABEL[value] || RULE_CHANNEL_LABEL.both;
  const ruleChannelOptions = (current) => optionsOf(['both', 'browser', 'email'], current || 'both', ruleChannelLabel);
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

  /** 插件快照：插件没启用或宿主没返回时返回 null。 */
  const plugin = (id) => (state.plugins && state.plugins[id] && state.plugins[id].status === 'enabled' ? state.plugins[id].data : null);
  const pluginEnabled = (id) => !!(state.plugins && state.plugins[id] && state.plugins[id].status === 'enabled');
  /** 调插件命令；失败时抛出带插件错误文本的异常，调用方统一 toast。 */
  async function run(pluginId, command, payload = {}) {
    try { return await bridge.run(pluginId, command, payload); }
    catch (error) { throw new Error(String(error && error.message ? error.message : error).replace(/^Error invoking remote method '[^']+':\s*/, '')); }
  }

  /** 邮件：插件快照有数据就用插件的，否则回退到只读库。 */
  function mailData() {
    const data = plugin('mail-workflow');
    // 只要插件启用就以插件快照为准：设置、SMTP 与服务状态在还没有邮件时也必须可见，
    // 不能因为 pending / messages 为空就退回旧库、把已配置的邮箱显示成未配置。
    if (data) {
      // 全新配置或刚导入客户端库时，插件自己的邮件库可能还是空的；
      // 这时先用客户端库里的邮件列表顶上，插件设置和 SMTP 状态仍取插件快照。
      const pluginEmpty = !Number(data.messageCount || 0) && !(data.pending || []).length;
      const canFallback = pluginEmpty && ((state.mail && state.mail.pending || []).length || (state.messages || []).length);
      if (canFallback) {
        return {
          source: 'db', pending: (state.mail && state.mail.pending) || [],
          messages: state.messages || [],
          jobs: (state.mail && state.mail.jobs) || [],
          rules: state.rules || [], audit: state.audit || null,
          settings: data.settings || {}, smtp: data.smtp || {},
          emailTest: data.emailTest, reminderCheck: data.reminderCheck, companies: data.companies || []
        };
      }
      const byId = new Map((state.messages || []).map((row) => [String(row.id), row]));
      const messages = (state.pluginMessages.length ? state.pluginMessages : (state.messages || []))
        .map((row) => ({ ...(byId.get(String(row.id)) || {}), ...row }));
      return {
        source: 'plugin', pending: data.pending || [],
        messages,
        jobs: data.jobs || [],
        rules: data.rules || [], audit: data.audit || null, settings: data.settings || {}, smtp: data.smtp || {},
        emailTest: data.emailTest, reminderCheck: data.reminderCheck, companies: data.companies || []
      };
    }
    return {
      source: 'db', pending: (state.mail && state.mail.pending) || [], messages: state.messages,
      jobs: (state.mail && state.mail.jobs) || [], rules: state.rules || [], audit: state.audit || null,
      settings: {}, smtp: {}, companies: state.companies || []
    };
  }

  /** 学习资料：插件快照完整（含目录、公司建议、规则），空则回退到库里的旧索引。 */
  function materialsData() {
    const data = plugin('learning-materials');
    if (data && Array.isArray(data.materials)) {
      return { source: 'plugin', ...data, materials: data.materials };
    }
    return {
      source: 'db', materials: state.materials || [], roots: [], companies: state.companies || [],
      companyRules: [], config: {}
    };
  }

  /** 成长：插件 snapshot 直接带 catalog / stats / settings，库只作为旧数据回退。 */
  function growthData() {
    const data = plugin('growth-archive');
    const dbFacts = state.growthFacts || [];
    if (data && Array.isArray(data.history) && (data.history.length || data.recycle?.length || (data.facts || []).length || !dbFacts.length && !state.growthUnlocks?.length)) {
      const facts = new Map(dbFacts.map(fact => [String(fact.id), fact]));
      for (const fact of data.facts || []) facts.set(String(fact.id), fact);
      return { source: 'plugin', facts: [...facts.values()], history: data.history || [], catalog: data.catalog || [], stats: data.stats || {}, settings: data.settings || { enabled: true, gapDays: 7 }, fault: data.fault || null, sources: data.sources || [] };
    }
    return { source: 'db', facts: dbFacts, history: state.growthUnlocks || [], catalog: [], stats: {}, settings: { enabled: true, gapDays: 7 }, fault: null, sources: [] };
  }

  /** 庆祝：插件 snapshot 带模板与素材 base64；库里的旧记录只用于兜底展示。 */
  function celebrationData() {
    const data = plugin('celebration');
    if (data && Array.isArray(data.effects) && data.effects.length) {
      return { source: 'plugin', installed: data.installed !== false, allowCode: !!data.allow_code_plugins, selected: data.selected || {}, effects: data.effects, assets: data.assets || [], templates: data.templates || [] };
    }
    return { source: 'db', installed: true, allowCode: false, selected: {}, effects: [], assets: [], templates: [] };
  }

  const state = {
    mail: null,
    messages: [],
    pluginMessages: [],
    /** 插件快照：id → 该插件的 rendererSnapshot。邮件/沉淀/个性化以它为准。 */
    plugins: null,
    /** 插件商店：按需从 GitHub 索引拉取，不在启动时联网。 */
    pluginStore: { status: 'idle', data: null, error: '' },
    /** 宿主偏好与运行记录：设置页直接读写，不再显示原型里的示例值。 */
    preferences: null,
    notifications: [],
    logs: [],
    dataDir: '',
    events: [],
    companies: [],
    postings: [],
    // 招聘页：来源列表来自 /recruitment/sources（校招库 + 每个微信群），
    // 列表按当前来源走 /recruitment/postings 在 SQL 里筛选分页，渲染进程只拿一页 + facets。
    // state.postings 只存「当前页」的行，供行内详情、日期锚点与搜索索引使用，不再全量加载。
    recruit: {
      sources: [],
      sourceId: '',
      data: null,
      page: 1,
      token: 0,
      views: {},
      adding: null,
      chat: null
    },
    todos: [],
    materials: [],
    growthFacts: [],
    growthUnlocks: [],
    rules: [],
    audit: null,
    errors: [],
    calendarByDay: new Map(),
    // 长列表边界：分页与筛选状态放在这里，翻页只重绘列表，不动页面滚动位置
    companyKeyword: '',
    // 卡片视图自己的筛选，和左侧列表的关键字互不影响
    companyCardKeyword: '',
    companyPage: 1,
    // 原型里的筛选控件原本是摆设，这里接上真实数据：先筛再分页
    eventKeyword: '',
    eventType: '',
    eventStatus: '',
    eventDateFrom: '',
    eventDateTo: '',
    // 邮件 / 资料 / 成长 / 庆祝各自保留一套轻量筛选状态；只影响当前页，不写库
    mailKeyword: '',
    mailScope: 'all',
    mailStatus: '',
    mailDateFrom: '',
    mailDateTo: '',
    mailPendingKeyword: '',
    mailPendingDateFrom: '',
    mailPendingDateTo: '',
    reminderKeyword: '',
    reminderStatus: '',
    reminderChannel: '',
    reminderDateFrom: '',
    reminderDateTo: '',
    reminderTaskKeyword: '',
    reminderTaskStatus: '',
    reminderTaskChannel: '',
    reminderTaskDateFrom: '',
    reminderTaskDateTo: '',
    reminderAttemptKeyword: '',
    reminderAttemptStatus: '',
    reminderAttemptChannel: '',
    reminderAttemptDateFrom: '',
    reminderAttemptDateTo: '',
    materialKeyword: '',
    materialKind: '',
    materialLearned: '',
    materialCompany: '',
    materialDateFrom: '',
    materialDateTo: '',
    growthCategory: '',
    growthTab: 'history',
    growthFrom: '',
    growthTo: '',
    growthAchievement: '',
    effectsTab: 'library',
    effectPreview: null,
    effectEditingId: null,
    seenUnlocks: null,
    // 月历当前显示的月份（YYYY-MM）与选中日期（YYYY-MM-DD）
    calMonth: '',
    calSelected: ''
  };

  const FILTER_STATUS = {
    kept: '保留',
    image_only: '仅图片',
    not_recruitment: '非招聘',
    filtered_degree: '学历不符',
    filtered_major: '专业不符'
  };
  const filterStatusLabel = (value) => FILTER_STATUS[value] || (value ? value : '未分类');

  /** 按真实数据重写下拉框选项；value 为空表示「全部」。 */
  function fillSelect(select, options, current) {
    if (!select) return;
    select.innerHTML = options.map(([value, label]) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`).join('');
    select.value = current || options[0][0];
  }

  /** 日期区间筛选；两端都可空。值是本地日期（YYYY-MM-DD），按整天包含。 */
  function inRange(value, from, to) {
    if (!from && !to) return true;
    const date = parse(value);
    if (!date) return false;
    if (from && date < new Date(`${from}T00:00:00`)) return false;
    if (to && date > new Date(`${to}T23:59:59.999`)) return false;
    return true;
  }

  /** 页内标题：与「公司档案」等页面保持一致，重写内容时补回名称与一句简述。 */
  const pageHead = (title, sub) => `<header class="app-page-head"><div><h2 class="app-page-title">${esc(title)}</h2><p class="app-page-sub">${esc(sub)}</p></div></header>`;

  /** 日期按钮上的文字：没选就是「全部时间」，选了显示区间。 */
  function dateLabel(from, to) {
    if (!from && !to) return '全部时间';
    const show = (value) => { const date = parse(`${value}T00:00:00`); return date ? monthDay(date) : value };
    return `${from ? show(from) : '最早'} — ${to ? show(to) : '最新'}`;
  }

  /** 预设区间：返回 [from, to]；all 返回空区间。 */
  function presetRange(preset) {
    const now = new Date();
    const iso = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    if (preset === '7d' || preset === '30d') {
      const from = new Date(now);
      from.setDate(from.getDate() - (preset === '7d' ? 6 : 29));
      return [iso(from), iso(now)];
    }
    if (preset === 'month') return [iso(new Date(now.getFullYear(), now.getMonth(), 1)), iso(new Date(now.getFullYear(), now.getMonth() + 1, 0))];
    if (preset === 'year') return [iso(new Date(now.getFullYear(), 0, 1)), iso(now)];
    return ['', ''];
  }

  function matchesEvent(event) {
    if (state.eventType && event.event_type !== state.eventType) return false;
    if (state.eventStatus && event.status !== state.eventStatus) return false;
    const keyword = state.eventKeyword.trim().toLowerCase();
    if (keyword && ![event.company, event.position, event.location].some((value) => String(value || '').toLowerCase().includes(keyword))) return false;
    return true;
  }

  /* ------------------------------ 招聘来源（多来源 + SQL 分页） ------------------------------ */

  const RECRUIT_PAGE_SIZE = 30;
  const RECRUIT_STATUS_ORDER = [null, 'pending', 'interested', 'applied', 'ignored'];
  const recruitSource = () => (state.recruit.sources || []).find((item) => item.id === state.recruit.sourceId) || null;
  const recruitIsSma = (source = recruitSource()) => !!source && (source.adapter === 'sma' || source.kind === 'site');
  const recruitIsGroup = (source = recruitSource()) => !!source && source.adapter === 'wechat-group';
  const newRecruitView = () => ({ status: '', filter: 'kept', degree: '', link: '', keyword: '', from: '', to: '', batch: '', industry: '', location: '' });
  function recruitView(sourceId = state.recruit.sourceId) {
    if (!state.recruit.views[sourceId]) state.recruit.views[sourceId] = newRecruitView();
    return state.recruit.views[sourceId];
  }
  function resetRecruitView(sourceId = state.recruit.sourceId) {
    state.recruit.views[sourceId] = newRecruitView();
    state.recruit.page = 1;
  }
  function pickRecruitSource(list) {
    if (!Array.isArray(list) || !list.length) return '';
    const preferred = list.find((item) => item.adapter === 'wechat-group' && item.enabled)
      || list.find((item) => item.id === 'wechat:legacy')
      || list.find((item) => item.id === 'sma') || list[0];
    return preferred.id;
  }
  /** 把当前来源的筛选串成 /recruitment/postings 的查询参数：筛选与分页都交给 SQL。 */
  function recruitQuery(sourceId, view) {
    const source = (state.recruit.sources || []).find((item) => item.id === sourceId);
    const params = new URLSearchParams({ source: sourceId, page: String(state.recruit.page), size: String(RECRUIT_PAGE_SIZE) });
    if (view.status) params.set('status', view.status);
    if (view.keyword.trim()) params.set('keyword', view.keyword.trim());
    if (view.from) params.set('from', view.from);
    if (view.to) params.set('to', view.to);
    if (recruitIsSma(source)) {
      if (view.batch) params.set('batch', view.batch);
      if (view.industry) params.set('industry', view.industry);
      if (view.location) params.set('location', view.location);
    } else {
      if (view.filter) params.set('filter', view.filter);
      if (view.degree) params.set('degree', view.degree);
      if (view.link) params.set('link', view.link);
    }
    return params;
  }

  const POSTING_PAGE_SIZE = 30;
  const COMPANY_PAGE_SIZE = 12;

  /** 取一页数据；页码越界时夹到最后一页。 */
  function paginate(list, page, size) {
    const total = list.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const current = Math.min(Math.max(1, Number(page) || 1), pages);
    const from = (current - 1) * size;
    return { rows: list.slice(from, from + size), page: current, pages, total, from: total ? from + 1 : 0, to: Math.min(from + size, total) };
  }

  /** 分页器：超过一页才显示；按钮用 data-live-page 交给本文件处理。sticky 时吸在内容区底部。 */
  function pagerHtml(key, info, unit = '条', sticky = false) {
    const info_text = info.total ? `第 ${info.from}–${info.to} ${unit} / 共 ${info.total} ${unit}` : `共 0 ${unit}`;
    const cls = sticky ? 'live-pager sticky' : 'live-pager';
    if (info.pages <= 1) return `<div class="${cls}"><span class="live-pager-info">${info_text}</span></div>`;
    return `<div class="${cls}" data-live-pager="${key}"><span class="live-pager-info">${info_text} · 第 ${info.page} / ${info.pages} 页</span><span class="spacer"></span>`
      + btn('上一页', 'small ghost', `data-live-page="${key}" data-live-step="-1"${info.page <= 1 ? ' disabled' : ''}`)
      + btn('下一页', 'small ghost', `data-live-page="${key}" data-live-step="1"${info.page >= info.pages ? ' disabled' : ''}`)
      + '</div>';
  }

  /** 分页器宿主：原型那条静态翻页行是内联 flex，复用它会把翻页条压成内容宽、
      按钮贴在计数后面；这里删掉它，统一在列表下面挂一个满宽的宿主。 */
  function ensurePagerHost(page, key) {
    let host = page.querySelector(`[data-live-pager-host="${key}"]`);
    if (host) return host;
    const legacy = $$('.app-content > div:not(.tabs)', page).find((node) => node.querySelector('.filter-count') && node.querySelector('.app-actions'));
    if (legacy) legacy.remove();
    host = document.createElement('div');
    host.dataset.livePagerHost = key;
    const list = $('.app-content > .list-card', page);
    if (list) list.insertAdjacentElement('afterend', host);
    else $('.app-content', page).append(host);
    return host;
  }

  /* ------------------------------ 数据加载 ------------------------------ */

  async function load(options = {}) {
    // 每次重拉都从零统计，避免写入后刷新把上一次的读取失败重复累加
    state.errors = [];
    // 插件快照与只读库并行取：插件失败不影响求职数据，只让对应页回退到旧库。
    const snapshotPromise = (typeof bridge.snapshot === 'function'
      ? bridge.snapshot('shell').then(async (snapshot) => {
        state.plugins = Object.fromEntries((snapshot.plugins || []).map((item) => [item.id, item]));
        state.preferences = snapshot.preferences || null;
        document.documentElement.dataset.reducedMotion = String(!!state.preferences?.reducedMotion);
        window.workbenchCompletionToasts = state.preferences?.completionToasts !== false;
        state.notifications = snapshot.notifications || [];
        state.logs = snapshot.logs || [];
        state.ledgerError = snapshot.ledgerError || '';
        state.dataDir = snapshot.dataDir || '';
        state.pluginMessages = [];
        if (pluginEnabled('mail-workflow')) {
          // 分页取回轻量索引，原文仍按需读取。
          try {
            const page = await run('mail-workflow', 'mail.history', { kind: 'messages', limit: 100, page: 0 });
            state.pluginMessages = page.rows || [];
            state.pluginTotal = page.total;
          } catch { state.pluginMessages = []; }
        }
        return true;
      }).catch((error) => { state.plugins = null; state.pluginMessages = []; state.errors.push(`插件快照：${error.message || error}`); return false; })
      : Promise.resolve(false));
    const requests = [
      ['mail', '/mail'],
      ['messages', '/mail/messages?limit=200'],
      ['events', '/events'],
      ['companies', '/companies'],
      ['recruitSources', '/recruitment/sources'],
      ['todos', '/top-todos'],
      ['materials', '/materials'],
      ['growthFacts', '/growth/facts?limit=500'],
      ['growthUnlocks', '/growth/unlocks'],
      ['rules', '/reminder-rules'],
      ['audit', '/reminder-audit']
    ];
    const results = await Promise.all(requests.map(async ([key, path]) => [key, await api(path), path]));
    await snapshotPromise;
    for (const [key, result, path] of results) {
      if (!result.ok) { state.errors.push(`${path}：${result.error}`); continue; }
      const data = result.data;
      if (key === 'messages') state.inboxRevision = (state.inboxRevision || 0) + 1;
      if (key === 'mail') state.mail = data;
      else if (key === 'audit') state.audit = data;
      else if (key === 'recruitSources') {
        state.recruit.sources = Array.isArray(data) ? data : [];
        if (!state.recruit.sources.some((item) => item.id === state.recruit.sourceId)) state.recruit.sourceId = pickRecruitSource(state.recruit.sources);
      } else state[key] = Array.isArray(data) ? data : (data && data.rows) || [];
    }
  }

  /* ------------------------------ 弹窗复用 ------------------------------ */

  function openDialog({ title, desc, body, hideFooter = false }) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    $('#dialog-title').textContent = title;
    $('#dialog-description').textContent = desc;
    $('#dialog-body').innerHTML = body;
    $('#dialog-confirm').textContent = '关闭';
    // 表单类弹窗把主要操作放在正文里，底部不再重复一个更显眼的「关闭」
    $('#dialog-confirm').hidden = hideFooter;
    const closeButton = $('#prototype-dialog .dialog-footer [data-close]');
    if (closeButton) closeButton.hidden = true;
    const companyInput = dialog.querySelector('[data-apply-company], [data-mail-field="company"], [data-create="company"], [data-single-company]');
    if (companyInput && pluginEnabled('mail-workflow')) {
      const options = document.createElement('datalist');
      options.id = 'known-companies';
      for (const company of state.companies || []) {
        const option = document.createElement('option');
        option.value = company.name;
        option.label = (company.aliases || []).join(' · ');
        options.append(option);
      }
      companyInput.setAttribute('list', options.id);
      $('#dialog-body').append(options);
    }
    if (!dialog.open) dialog.showModal();
  }

  const field = (label, value, full = false) => `<label class="form-field${full ? ' full' : ''}"><span>${esc(label)}</span><input value="${esc(value ?? '')}" disabled></label>`;
  const timeField = (label, key, value) => `<label class="form-field"><span>${esc(label)}</span><input type="datetime-local" data-time-key="${key}" value="${esc(value)}"></label>`;

  /* ------------------------------ 写入 ------------------------------ */

  let toastTimer = null;
  function toast(message, error = false) {
    const node = document.getElementById('global-toast');
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
    node.classList.toggle('error', !!error);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, 2400);
  }

  const closeDialog = () => { const dialog = $('#prototype-dialog'); if (dialog && dialog.open) dialog.close(); };

  /** 确认弹窗：返回 Promise<boolean>，避免把删除/合并直接做成一次点击。 */
  function confirmDialog(message, confirmLabel = '确认') {
    return new Promise((resolve) => {
      openDialog({
        title: '请确认', desc: '', hideFooter: true,
        body: `<div class="dialog-notice">${esc(message)}</div><div class="app-actions" style="margin-top:12px"><span class="spacer"></span><button class="btn small ghost" data-live-confirm-no>取消</button><button class="btn small primary" data-live-confirm-yes>${esc(confirmLabel)}</button></div>`
      });
      const dialog = $('#prototype-dialog');
      const finish = (value) => { dialog.removeEventListener('click', onClick, true); resolve(value); if (value) closeDialog(); };
      const onClick = (event) => {
        if (event.target.closest('[data-live-confirm-yes]')) { event.preventDefault(); finish(true); }
        else if (event.target.closest('[data-live-confirm-no]')) { event.preventDefault(); finish(false); closeDialog(); }
      };
      dialog.addEventListener('click', onClick, true);
    });
  }

  /** 重拉数据并重绘所有数据页；插件写入后也走这一条，保证快照与只读库同步。 */
  /** 页面由哪个插件提供：停用插件后导航与页面一起隐藏，而不是留着空壳。 */
  const PAGE_PLUGIN = {
    today: 'action-workbench', todos: 'action-workbench', daily: 'action-workbench',
    timeline: 'mail-workflow', calendar: 'mail-workflow', companies: 'mail-workflow', inbox: 'mail-workflow', reminders: 'mail-workflow',
    recruitment: 'recruitment', materials: 'learning-materials', growth: 'growth-archive', effects: 'celebration'
  };

  function pluginDisabled(id) {
    return !!(state.plugins && state.plugins[id] && state.plugins[id].status === 'disabled');
  }

  function applyPluginVisibility() {
    if (!state.plugins) return;
    for (const button of $$('[data-goto]')) {
      const plugin = PAGE_PLUGIN[button.dataset.goto];
      if (plugin) button.hidden = pluginDisabled(plugin);
    }
    for (const group of $$('.app-nav-group')) {
      if (group.hasAttribute('data-community-group')) continue;
      let node = group.nextElementSibling, visible = false;
      while (node && !node.classList.contains('app-nav-group')) {
        if (node.matches('[data-goto]') && !node.hidden) visible = true;
        node = node.nextElementSibling;
      }
      group.hidden = !visible;
    }
    const noWorkbench = pluginDisabled('action-workbench');
    window.communityShell?.startPage(noWorkbench, liveNotificationItems());
    const active = document.querySelector('.doc-page.active');
    const id = active?.id.replace(/^page-/, '');
    if (id && PAGE_PLUGIN[id] && pluginDisabled(PAGE_PLUGIN[id])) {
      if (noWorkbench) { if (document.getElementById('page-start')) go('start'); return; }
      const fallback = $$('[data-goto]').find((button) => !button.hidden && button.dataset.goto !== id);
      fallback?.click();
      toast('该页面的插件已停用，已切到仍启用的页面', true);
    }
  }

  function syncNotificationDot() {
    const unread = liveNotificationItems().filter((row) => !row.read).length;
    $$('[data-notification-dot]').forEach((dot) => { dot.style.display = unread ? '' : 'none'; });
    $$('[data-dialog="notifications"].top-icon').forEach((bell) => bell.setAttribute('aria-label', `通知中心，${unread} 条未读`));
    syncPrototypeNotifications();
    syncTopTasks();
  }

  /* ------------------------- 真数据顶栏：任务与通知 ------------------------- */

  const TASK_RUNNING = new Set(['queued', 'running', 'cancelling']);
  const TASK_LABEL = { queued: '排队中', running: '进行中', cancelling: '取消中', completed: '已完成', cancelled: '已取消', partial: '部分完成', failed: '失败', interrupted: '已中断', unchanged: '已是最新' };
  // 邮箱任务用 state，校招库任务用 status；统一后再判断运行态，避免其中一种永远不显示。
  const taskState = (job) => String(job?.state || job?.status || '');

  function mailPluginData() {
    const plugin = state.plugins?.['mail-workflow'];
    return plugin && plugin.status === 'enabled' ? plugin.data || null : null;
  }

  function liveTaskEntries() {
    const entries = window.communityShell?.jobs() || [];
    // 邮件任务的真实来源是插件快照里的 mail_sync_jobs。dashboard 只读镜像不跑邮件同步，
    // 那边的 jobs 恒为空；过去只看 state.mail.jobs，才会出现“读了邮箱但后台任务里没有”。
    const pluginJobs = mailPluginData()?.jobs;
    const jobs = !pluginEnabled('mail-workflow') ? [] : Array.isArray(pluginJobs) && pluginJobs.length ? pluginJobs : (state.mail?.jobs || []);
    for (const job of jobs) {
      entries.push({ id: job.id, pluginId: 'mail-workflow', kind: 'mail', label: '邮箱读取', job, at: job.started_at || job.created_at || job.finished_at });
    }
    if (pluginEnabled('recruitment')) for (const source of state.recruit.sources) {
      const sync = source.last_job;
      if (sync && recruitIsGroup(source)) entries.push({ id: source.id, pluginId: 'recruitment', kind: 'group', label: source.name + ' · 群同步', job: sync, at: sync.finished_at || source.last_sync_at });
    }
    const check = pluginEnabled('mail-workflow') && mailPluginData()?.reminderCheck;
    if (check?.state) entries.push({ id:'reminder', pluginId:'mail-workflow', kind:'reminder', label:'提醒检查', job:check, at:check.finished_at });
    const job = pluginEnabled('recruitment') && state.plugins?.recruitment?.data?.job;
    if (job) entries.push({ id: job.id, pluginId: 'recruitment', kind: 'sma', label: '校招库同步', job, at: job.started_at || job.created_at || job.finished_at });
    return entries.sort((left, right) => {
      const leftRunning = TASK_RUNNING.has(taskState(left.job)) ? 1 : 0;
      const rightRunning = TASK_RUNNING.has(taskState(right.job)) ? 1 : 0;
      return rightRunning - leftRunning || String(right.at || '').localeCompare(String(left.at || ''));
    });
  }

  function syncTopTasks() {
    const running = liveTaskEntries().filter((task) => TASK_RUNNING.has(taskState(task.job))).length;
    $$('[data-task-running-dot]').forEach((dot) => { dot.hidden = running === 0; });
    $$('[data-task-panel]').forEach((button) => button.setAttribute('aria-label', running ? `后台任务，${running} 项正在运行` : '后台任务，无运行中任务'));
    // 面板已经打开时跟着任务进度刷新，不必关掉再点一次。
    const openPanel = $('[data-live-task-panel]');
    if (openPanel) openPanel.outerHTML = taskPanelMarkup();
  }

  function mailTaskTotal(job) {
    try {
      const options = typeof job.options === 'string' ? JSON.parse(job.options) : job.options;
      return Number(options?.count) || 0;
    } catch { return 0; }
  }

  function taskProgress(task) {
    const { job } = task;
    if (task.kind === 'community') return job.progress;
    if (task.kind !== 'mail') return 0;
    const total = mailTaskTotal(job);
    if (!total) return 0;
    return Math.max(3, Math.min(97, Math.round(((job.scanned || 0) / total) * 100)));
  }

  function taskEntryMarkup(task) {
    const { job } = task;
    const status = taskState(job);
    const canCancel = !['group','reminder'].includes(task.kind) && TASK_RUNNING.has(status) && (task.kind !== 'community' || job.cancelCommand);
    const pct = taskProgress(task);
    const detail = task.kind === 'group' ? `接收 ${job.pulled || 0} 条 · 待确认 ${job.queued || 0} 条` :
      task.kind === 'reminder' ? '查看任务及实际投递结果' : task.kind === 'community' ? job.detail : task.kind === 'mail'
      ? `已读取 ${job.scanned ?? 0} 封${mailTaskTotal(job) ? ` / ${mailTaskTotal(job)}` : ''} · 待确认 ${job.pending ?? 0}${job.errors ? ` · ${job.errors} 个错误` : ''}`
      : `已同步 ${job.files_done ?? 0} 个文件 · ${(job.rows ?? 0).toLocaleString('en-US')} 条${job.errors ? ` · ${job.errors} 个错误` : ''}`;
    return `<section class="task-entry" data-live-task-entry="${esc(task.id)}">
      <h4><span>${esc(task.label)} · ${esc(TASK_LABEL[status] || status || '未知')}</span></h4>
      <p role="status">${esc(detail)}</p>
      ${pct ? `<div class="progress"><i style="width:${pct}%;background:var(--accent)"></i></div>` : ''}
      ${job.error ? `<p class="form-error">${esc(job.error)}</p>` : ''}
      <div class="task-foot"><span>${canCancel ? '切页不影响进度' : ''}</span>
        ${canCancel
          ? `<button class="btn small ghost" data-live-task-cancel="${esc(task.pluginId)}" data-live-task-id="${esc(task.id)}"${status === 'cancelling' ? ' disabled' : ''}>取消任务</button>`
          : `<button class="btn small ghost" data-entry-kind="${esc(task.kind)}" data-entry-id="${esc(task.id)}" data-live-task-open="${task.kind === 'community' ? 'community' : task.kind === 'mail' ? 'inbox' : 'recruitment'}" data-plugin-id="${esc(task.pluginId)}">前往查看</button>`}
      </div>
    </section>`;
  }

  function taskPanelMarkup() {
    const tasks = liveTaskEntries();
    const running = tasks.filter((task) => TASK_RUNNING.has(taskState(task.job)));
    const finished = tasks.filter((task) => !TASK_RUNNING.has(taskState(task.job)));
    const mail = mailPluginData();
    const autoRead = mail?.autoRead;
    const sma = state.plugins?.recruitment?.data || {};
    const counts = sma.counts;
    const nextAt = autoRead?.next_at ? parse(autoRead.next_at) : null;
    const autoText = !autoRead ? '未配置邮箱'
      : autoRead.enabled ? `每 ${autoRead.minutes} 分钟${nextAt ? ` · 下次 ${clock(nextAt)}` : ''}` : '已关闭';
    const smaJob = sma.job;
    const smaAt = smaJob ? parse(smaJob.finished_at || smaJob.started_at) : null;
    const smaText = smaJob?.status === 'failed'
      ? '同步失败 · ' + (smaJob.error === 'column index out of range' ? '旧版写入失败，请重新同步校招库' : '请在校招库重试并查看运行记录')
      : smaJob
      ? `${TASK_LABEL[taskState(smaJob)] || '已同步'}${smaAt ? ` · ${monthDay(smaAt)} ${clock(smaAt)}` : ''}${smaJob.rows ? ` · ${Number(smaJob.rows).toLocaleString('en-US')} 条` : ''}`
      : '尚未同步';
    const wechatText = counts && counts.wechat ? `已收录 ${counts.wechat} 条` : '未接入';
    const sources = [
      pluginEnabled('mail-workflow') && ['邮件自动读取', autoText],
      pluginEnabled('recruitment') && ['校招库 · 岗位汇总', smaText],
      pluginEnabled('recruitment') && ['微信群招聘', wechatText],
    ].filter(Boolean);
    const plan = sources.length ? '<p class="task-section-label">定时与来源</p><div class="task-plan">' +
      sources.map(([label, value]) => `<div class="task-plan-row"><span>${label}</span><strong>${esc(value)}</strong></div>`).join('') + '</div>' : '';
    const recent = finished.filter((task) => task.kind !== 'sma')
      .filter((task, index, list) => task.kind === 'community' || list.findIndex((row) => `${taskState(row.job)}:${row.job.scanned}:${row.job.pending}` === `${taskState(task.job)}:${task.job.scanned}:${task.job.pending}`) === index)
      .slice(0, Math.max(0, 4 - running.length)).map(taskEntryMarkup).join('');
    return `<div data-live-task-panel>
      <div class="task-panel-head"><strong>后台任务</strong><span>${running.length ? `${running.length} 项运行中 · 可继续浏览` : '当前没有运行中的任务'}</span></div>
      <div class="task-panel-body">
        ${running.length ? `<p class="task-section-label">正在运行</p>${running.slice(0, 4).map(taskEntryMarkup).join('')}` : ''}
        ${tasks.length > 4 ? '<button class="btn small" data-all-tasks>全部任务</button>' : ''}
        ${plan}
        ${recent ? `<p class="task-section-label">最近完成</p>${recent}` : ''}
      </div>
    </div>`;
  }

  async function cancelLiveTask(pluginId, id) {
    try {
      if (window.communityShell?.find(pluginId)) {
        await window.communityShell.request({ type: 'cancel', pluginId, id });
        return;
      }
      await bridge.run(pluginId, pluginId === 'mail-workflow' ? 'mail.cancel' : 'sma.cancel', { id });
      toast('已请求取消任务');
      await window.workbenchLiveData.refresh();
    } catch (error) { toast(error.message || String(error), true); }
  }

  /* ------------------------------ 通知中心 ------------------------------ */

  function notificationPage(item) {
    const page = item.target?.pageId;
    const plugin = window.communityShell?.find(item.pluginId);
    if (plugin) return plugin.pages.some((p) => p.id === page) ? 'community' : null;
    const alias = { opportunities: 'recruitment', calendar: 'timeline', 'mail-settings': 'settings', 'growth-settings': 'settings' };
    const mapped = alias[page] || page;
    const owner = page === 'mail-settings' ? 'mail-workflow' : page === 'growth-settings' ? 'growth-archive' : PAGE_PLUGIN[mapped];
    return owner && owner === item.pluginId ? mapped : null;
  }

  function notificationLive(item) {
    const page = notificationPage(item);
    const id = item.target?.recordId || '';
    if (page === 'community') return { kind: 'community', pluginId: item.pluginId, target: item.target };
    if (!page) return { kind: 'unavailable' };
    if (page === 'growth') return { kind: 'growth', id };
    if (page === 'todos') return { kind: 'todo', id };
    if (page === 'timeline') {
      const key = plugin('mail-workflow')?.events?.find(row => String(row.id) === String(id))?.message_id;
      const match = key && state.events.find(row => row.message_id === key);
      return match ? { kind:'event', id:String(match.id) } : { kind:'unavailable' };
    }
    if (page === 'materials') return { kind: 'material', id };
    if (page === 'recruitment') return { kind: 'posting', id };
    return { kind: 'mail', id };
  }

  function liveNotificationItems() {
    const groups = new Map();
    for (const item of [...(state.notifications || []), ...(window.communityShell?.notifications() || [])].sort((a, b) => (parse(b.at) || 0) - (parse(a.at) || 0))) {
      const page = notificationPage(item);
      const id = item.target?.recordId || '';
      // 同一事项的多次“完成”合并成一条，点开仍到最新来源；成长成就每条 recordId 不同，不会被吞掉。
      const key = id ? `${item.pluginId || ''}|${page}|${id}` : String(item.id);
      const at = parse(item.at);
      const kind = item.sourceName || (item.pluginId === 'growth-archive' ? '成长' : item.pluginId === 'action-workbench' ? '任务' : item.pluginId === 'mail-workflow' ? '邮件' : '插件');
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, {
          id: String(item.id), title: item.title || '通知', kind, body: item.body || '',
          meta: `${kind} · ${item.body || ''}`, baseMeta: `${kind} · ${item.body || ''}`,
          when: shortWhen(at), at: item.at || '',
          read: !!item.read, page, pluginId: item.pluginId, live: notificationLive(item), count: 1
        });
      } else {
        existing.count += 1;
        existing.read = existing.read && !!item.read;
        existing.meta = `${existing.baseMeta} · 共 ${existing.count} 次`;
        existing.when = shortWhen(at) || existing.when;
      }
    }
    return [...groups.values()].slice(0, 80);
  }

  function syncPrototypeNotifications() {
    const items = liveNotificationItems();
    // 任务进度、邮件写入也会触发整页刷新；通知内容没变时不要反复重建弹窗 DOM。
    const signature = items.map((item) => `${item.id}:${item.read ? 1 : 0}:${item.title}:${item.meta}`).join('|');
    if (signature === notificationSignature) return;
    notificationSignature = signature;
    if (typeof window.workbenchPrototype?.setNotifications === 'function') window.workbenchPrototype.setNotifications(items);
  }

  async function setLiveNotificationRead(id, read = true) {
    // 标记已读是本地即时操作：先压住这次写入引发的整页重载，避免“点一下等两秒”。
    notificationWriteAt = Date.now();
    try {
      if (window.communityShell?.notifications().some((n) => n.id === id)) return window.communityShell.markRead(id);
      await bridge.markRead(id, read);
      const item = (state.notifications || []).find((row) => String(row.id) === String(id));
      if (item) item.read = read;
      syncNotificationDot();
    } catch (error) { toast(error.message || String(error), true); }
  }

  async function markAllNotificationsRead() {
    notificationWriteAt = Date.now();
    try {
      await window.communityShell?.markRead();
      await bridge.markRead(undefined, true);
      for (const item of state.notifications || []) item.read = true;
      syncNotificationDot();
      toast('全部通知已标为已读 · 历史仍保留');
    } catch (error) { toast(error.message || String(error), true); }
  }

  /* ------------------------------ 全局搜索 ------------------------------ */

  let notificationSignature = null;
  // 自己发起的通知写入会广播 client:changed；这段时间内不重载整页，界面已在本地更新。
  let notificationWriteAt = 0;

  function liveCompanyTitle(value) {
    return String(value || '')
      .replace(/[\s（(]*(?:20\d{2}|2[6-9]届)[^）)]*(?:校园招聘|秋招|春招|补招|招聘|正式启动|启动)[^）)]*$/i, '')
      .replace(/\s*(?:校园招聘|秋招|春招|补招|正式启动|启动).*$/i, '')
      .trim() || String(value || '');
  }

  function liveSearchRecords() {
    const records = [];
    for (const todo of state.todos || []) {
      records.push({ type: 'Top Todo', title: todo.name, meta: `${todo.priority || ''} · ${(todo.items || []).filter((item) => item.done).length}/${(todo.items || []).length} 个小行动`, page: 'todos', live: { kind: 'todo', id: String(todo.id) } });
    }
    records.push(...(window.workbenchLiveTodos?.searchRecords?.() || []));
    for (const company of state.companies || []) {
      records.push({ type: '公司', title: company.name, meta: [company.industry, company.status].filter(Boolean).join(' · '), page: 'companies', live: { kind: 'company', id: String(company.id) } });
    }
    for (const event of state.events || []) {
      const at = parse(event.start_time);
      records.push({ type: '日程', title: `${event.company || ''} · ${event.position || typeOf(event.event_type).label}`, meta: [at ? `${monthDay(at)} ${clock(at)}` : '时间待定', event.location].filter(Boolean).join(' · '), page: 'timeline', live: { kind: 'event', id: String(event.id) } });
    }
    for (const message of state.messages || []) {
      const at = parse(message.received_at);
      records.push({ type: '邮件', title: message.subject || '（无主题）', meta: [message.sender, at ? `${monthDay(at)} ${clock(at)}` : ''].filter(Boolean).join(' · '), page: 'inbox', live: { kind: 'mail', id: String(message.id) } });
    }
    for (const material of materialsData().materials || []) {
      records.push({ type: '资料', title: material.title, meta: [material.kind === 'review' ? '复盘' : '面经与学习', material.rel_path].filter(Boolean).join(' · '), page: 'materials', live: { kind: 'material', id: String(material.id) } });
    }
    for (const rule of growthData().catalog || []) {
      records.push({ type: '成长', title: rule.title, meta: [rule.category, rule.sub].filter(Boolean).join(' · '), page: 'growth', live: { kind: 'growth', id: String(rule.id) } });
    }
    const companyIndex = new Map();
    for (const posting of state.postings || []) {
      const name = liveCompanyTitle(posting.company);
      if (!name) continue;
      const key = name.toLowerCase();
      const current = companyIndex.get(key);
      if (current) current.count += 1;
      else companyIndex.set(key, { name, count: 1 });
      records.push({ type: recruitIsSma() ? '校招库' : '招聘', title: posting.company || posting.position, meta: [posting.position, posting.location].filter(Boolean).join(' · '), page: 'recruitment', live: { kind: 'indexed', table: recruitIsSma() ? 'sma' : 'posting', id: String(posting.id), source: posting.source_id || state.recruit.sourceId } });
    }
    const knownCompanies = new Set((state.companies || []).map((company) => String(company.name || '').toLowerCase()));
    for (const group of companyIndex.values()) {
      if (knownCompanies.has(group.name.toLowerCase())) continue;
      records.push({ type: '公司', title: group.name, meta: `招聘机会 · ${group.count} 条`, page: 'recruitment', live: { kind: 'postingCompany', name: group.name, source: state.recruit.sourceId } });
    }
    // 停用/卸载的插件不应把历史页面继续暴露在搜索里；数据仍保留，重新启用后可再次搜到。
    const seen = new Set();
    return records.filter((record) => {
      const key = `${record.type}|${record.title}|${record.meta}|${record.live?.kind || ''}|${record.live?.id || record.live?.name || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      const pluginId = PAGE_PLUGIN[record.page];
      return !pluginId || !pluginDisabled(pluginId);
    });
  }

  function flashLiveNode(selector, attempts = 8) {
    $$('.jump-highlight').forEach((node) => node.classList.remove('jump-highlight'));
    const node = $(selector);
    if (node && node.offsetParent !== null) {
      node.classList.add('jump-highlight');
      node.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setTimeout(() => node.classList.remove('jump-highlight'), 2000);
      return true;
    }
    if (attempts > 0) setTimeout(() => flashLiveNode(selector, attempts - 1), 70);
    return false;
  }

  function livePage(id) {
    const button = $(`.app-nav button[data-goto="${id}"]`);
    if (button) button.click();
  }

  function openLiveSearchResult(record) {
    const live = record?.live;
    if (!live) return false;
    if (live.kind === 'community') { void window.communityShell.open(live.pluginId, live.target); return true; }
    if (live.kind === 'growth') {
      livePage('growth');
      setTimeout(() => {
        if ((growthData().catalog || []).some((rule) => String(rule.id) === String(live.id))) openGrowthRule(live.id);
        else toast('这条成就规则已不存在', true);
      }, 100);
      return true;
    }
    // 手账定位要自己处理“先切页再回到今天”的默认刷新；不能先 livePage 再补日期，
    // 否则导航刷新会把目标日期覆盖成今天。
    if (live.kind === 'entry' && window.workbenchLiveTodos?.openEntry) {
      return window.workbenchLiveTodos.openEntry(live.date, live.id);
    }
    livePage(record.page);
    setTimeout(() => {
      if (live.kind === 'todo') { flashLiveNode(`#page-todos [data-todo-id="${live.id}"]`); return; }
      if (live.kind === 'entry') {
        flashLiveNode(`#page-daily [data-entry-id="${live.id}"]`);
        return;
      }
      if (live.kind === 'company') {
        const company = (state.companies || []).find((item) => String(item.id) === String(live.id));
        state.companyKeyword = company?.name || '';
        state.companyPage = 1;
        renderCompanies();
        setTimeout(() => {
          const trigger = $(`#page-companies [data-live-company="${live.id}"]`);
          if (trigger) trigger.click();
          else flashLiveNode(`#page-companies [data-live-company="${live.id}"]`);
        }, 70);
        return;
      }
      if (live.kind === 'postingCompany') {
        if (live.source && state.recruit.sources.some((item) => item.id === live.source)) state.recruit.sourceId = live.source;
        resetRecruitView();
        recruitView().keyword = live.name;
        void renderRecruitment();
        setTimeout(() => flashLiveNode('#page-recruitment [data-live-posting-row]'), 160);
        return;
      }
      if (live.kind === 'indexed') {
        void api('/opportunity?kind=' + live.table + '&id=' + encodeURIComponent(live.id)).then(result => {
          if (!result.ok || !result.data) return toast('招聘记录已变化，请刷新',true);
          if (live.table === 'sma') openSmaDialog(live.id, result.data);
          else void openPostingDialog(live.id, result.data);
        });
        return;
      }
      if (live.kind === 'posting') {
        if (live.source && state.recruit.sources.some((item) => item.id === live.source)) state.recruit.sourceId = live.source;
        resetRecruitView();
        const posting = (state.postings || []).find((item) => String(item.id) === String(live.id));
        recruitView().keyword = posting?.company || '';
        void renderRecruitment().then(() => {
          setTimeout(() => {
            const row = $(`#page-recruitment [data-live-posting-row="${live.id}"]`);
            if (row) { row.classList.add('jump-highlight'); row.scrollIntoView({ block: 'center', behavior: 'smooth' }); setTimeout(() => row.classList.remove('jump-highlight'), 2000); }
            else void openPostingDialog(live.id);
          }, 80);
        });
        return;
      }
      if (live.kind === 'event') {
        const event = (state.events || []).find((item) => String(item.id) === String(live.id));
        const tab = $(`#page-timeline [data-view="${event?.start_time ? 'timeline' : 'undated'}"]`);
        if (tab && !tab.classList.contains('active')) tab.click();
        setTimeout(() => flashLiveNode(`#page-timeline [data-live-event="${live.id}"]`), 70);
        return;
      }
      if (live.kind === 'mail') { void openMailDialog(live.id); return; }
      if (live.kind === 'material') { void openMaterialReader(live.id); return; }
    }, 110);
    return true;
  }

  function openLiveNotification(item) {
    if (!item?.live) return;
    if (item.live.kind === 'unavailable') { toast('来源已删除或插件已停用，通知仍保留'); return; }
    const page = item.page;
    if (!page) { toast('该通知没有可用的目标页面'); return; }
    if (page !== 'community' && !pluginEnabled(item.pluginId)) { toast('插件已停用，可在插件中心中重新启用'); return; }
    if (page === 'settings') { livePage(page); return; }
    openLiveSearchResult({ page, live: item.live });
  }


  const routeFilters = {
    inbox: /^mail(Keyword|Scope|Status|Date|Pending)|^historyPage$/, timeline: /^event/, calendar: /^cal/,
    reminders: /^reminder/, materials: /^material/, companies: /^company|^archivedOnly|^selectedCompany/,
    settings: /^settingsTab$/, growth: /^growth/, effects: /^effectsTab$/
  };
  window.routeState = {
    save(id) {
      if (id === 'recruitment') {
        const { sourceId, page, views } = state.recruit;
        return structuredClone({ sourceId, page, views });
      }
      return Object.fromEntries(Object.entries(state).filter(([key,value]) => routeFilters[id]?.test(key) && ['string','boolean','number'].includes(typeof value)));
    },
    async restore(id, filters) {
      if (!filters || pluginDisabled(PAGE_PLUGIN[id])) return;
      if (id === 'recruitment') {
        if (state.recruit.sources.some(s => s.id === filters.sourceId)) Object.assign(state.recruit, structuredClone(filters));
        return renderRecruitment();
      }
      if (id === 'inbox') state.historyFilter = JSON.stringify([filters.mailKeyword?.trim().toLowerCase(), filters.mailStatus, filters.mailScope, filters.mailDateFrom, filters.mailDateTo]);
      Object.assign(state, filters);
      const render = { inbox: renderInbox, timeline: renderTimeline, calendar: renderCalendar, companies: renderCompanies,
        settings: renderSettings, growth: renderGrowth, materials: renderMaterials, reminders: renderReminders }[id];
      if (render) await render();
      if (id === 'inbox') await state.inboxReady;
    }
  };

  function renderAll() {
    renderInbox(); renderToday(); renderTimeline(); renderCalendar(); renderCompanies();
    renderRecruitment(); renderReminders(); renderMaterials(); renderGrowth();
    renderEffects();
    try { renderSettings(); } catch (error) { console.error('[settings]', error); }
    renderOfflineNotice();
    // 必须放在所有数据页重绘之后再执行：这些页面会新生成“查看全部/打开招聘”等 data-goto，
    // 若先隐藏导航再重绘，新按钮会重新出现，停用插件仍能被跳进去。
    applyPluginVisibility();
    syncNotificationDot();
  }

  async function refreshPluginViews(options = {}) {
    const before = state.seenUnlocks;
    await load(options);
    const unlocks = new Set((growthData().history || []).map((item) => item.key));
    const fresh = before ? [...unlocks].filter((key) => !before.has(key)) : [];
    state.seenUnlocks = unlocks;
    renderAll();
    if (fresh.length) {
      const effect = (celebrationData().effects || []).find((row) => row.id === (celebrationData().selected || {}).module);
      if (effect) {
        const moments = (growthData().history || []).filter(row => fresh.includes(row.key));
        const moment = moments[0];
        if (moments.length > 1) toast('新成就 · ' + moments.map(row => row.title).join('、'));
        playCelebration('module', effect, { achievement: moment?.title || moment?.name || '' });
      }
    }
  }

  window.addEventListener('workbench:celebrate', (event) => {
    const level = event.detail?.level;
    if (!['item', 'full'].includes(level)) return;
    const data = celebrationData();
    const id = (data.selected || {})[level];
    const effect = (data.effects || []).find((row) => row.id === id);
    if (effect) playCelebration(level, effect, event.detail || {});
  });

  /** 写本地库 → 重拉数据 → 重绘所有数据页；失败只提示，界面保持原样。 */
  async function commit(operation, payload, message) {
    const result = await bridge.write(operation, payload);
    if (!result.ok) { toast(result.error || '操作失败', true); return false; }
    await refreshPluginViews({ full: /^posting\./.test(operation) });
    if (message) toast(message);
    return true;
  }

  /** 取一封邮件的完整内容：插件优先（它才有 records 与最新候选），库里只做回退。 */
  async function readMailMessage(id) {
    const local = String(id).startsWith('local::');
    if (local) id = String(id).slice(7);
    if (!local && pluginEnabled('mail-workflow') && mailData().source === 'plugin') {
      try { return await run('mail-workflow', 'mail.message', { id: String(id) }); } catch { /* 回退到只读库 */ }
    }
    const result = await api(`/mail/messages/${encodeURIComponent(id)}`);
    if (!result.ok) throw new Error(result.error);
    return { ...result.data, localOnly: true };
  }

  async function resolveMessage(mail, payload) {
    if (!mail.localOnly) return run('mail-workflow', 'mail.resolve', payload);
    const result = await bridge.write('mail.local.resolve', { id: String(payload.id).replace(/^local::/, ''), patch: payload.patch, acceptMissingPosition: payload.acceptMissingPosition });
    if (!result.ok) throw new Error(result.error);
    return result.data;
  }

  async function evaluateBatch(kind, button) {
    const entries = kind === 'chat' ? state.recruit.chat?.data?.messages || [] : state.inboxResult?.rows || [];
    if (!entries.length) return toast('本页暂无可分析的文本');
    if (!confirm('对当前页 ' + entries.length + ' 条记录逐条调用本机模型？仅展示差异，不自动归档或保存原文。')) return;
    const panel = document.createElement('details');
    panel.open = true;
    panel.className = 'analysis-review';
    const summary = document.createElement('summary');
    panel.append(summary);
    const anchor = button.closest('.app-page-head') || button.closest('.app-actions,.filter-row');
    if (anchor?.nextElementSibling?.matches('.analysis-review')) anchor.nextElementSibling.remove();
    anchor?.after(panel);
    if (!panel.isConnected) button.after(panel);
    let stopped = false, ok = 0, compared = 0, missing = 0, failed = 0;
    button.textContent = '停止评估';
    button.onclick = () => { stopped = true; button.disabled = true; };
    button.dataset.running = '1';
    const started = Date.now();
    for (const [index, entry] of entries.entries()) {
      if (stopped || !panel.isConnected || !button.isConnected) break;
      summary.textContent = '正在核对 ' + (index+1) + ' / ' + entries.length;
      const line = document.createElement('div');
      try {
        const item = kind === 'mail' ? await readMailMessage(entry.id) : entry;
        const source = kind === 'mail' ? [item.subject,item.body].filter(Boolean).join('\n') : recruitChatMessageText(item);
        const result = await bridge.localExtraction(kind,source.slice(0,4000));
        const reference = kind === 'mail' ? (item.candidate?.records?.length ? item.candidate.records : [item.candidate || {}]) :
          (await api('/analysis-reference?' + new URLSearchParams({ sourceId: state.recruit.chat.sourceId, serverId: item.server_id }))).data || [];
        const fields = kind === 'mail' ? ['company','position','location'] : ['company','position','location','apply_url'];
        const norm = value => String(value || '').trim().toLowerCase();
        const differences = [];
        const remaining = [...result.items];
        for (const row of reference) {
          const match = remaining.findIndex(pred => norm(pred.company) === norm(row.company) && norm(pred.position) === norm(row.position));
          const suggestion = match >= 0 ? remaining.splice(match,1)[0] : remaining.shift();
          for (const key of fields) {
            if (!row[key]) continue;
            compared++;
            if (norm(row[key]) === norm(suggestion?.[key])) ok++;
            else differences.push(row[key] + ' → ' + (suggestion?.[key] || '未提取'));
          }
        }
        const hasRef = reference.some(row => fields.some(key => row[key]));
        if (!hasRef) missing++;
        line.textContent = (index+1) + ' · ' + (item.subject || item.title || '群消息') + ' · ' +
          (!hasRef ? '无规则对照' : differences.join('，') || '已有字段一致') + ' · 提取 ' + result.items.length + ' 项' + (remaining.length ? '，另有 ' + remaining.length + ' 项待核对' : '');
      } catch (error) {
        failed++;
        line.textContent = (index+1) + ' · ' + error.message;
        if (/未启动|模型不可用|超时/.test(error.message)) stopped = true;
      }
      panel.append(line);
    }
    summary.textContent = (stopped ? '已停止 · ' : '') + '已有字段一致 ' + ok + '/' + compared + ' · 无对照 ' + missing + ' · 失败 ' + failed + ' · ' + Math.round((Date.now()-started)/1000) + ' 秒。对照值未经人工标注';
    button.disabled = false;
    button.textContent = kind === 'mail' ? '评估邮件页' : '评估本页';
    button.onclick = null;
    delete button.dataset.running;
  }

  function attachAnalysis(host, kind, source, context) {
    if (!host || !source?.trim()) return;
    const wrapper = document.createElement('div');
    wrapper.className = 'local-analysis';
    const button = document.createElement('button');
    button.className = 'btn small ghost';
    button.textContent = kind === 'mail' ? '本地影子预测' : '本地 AI 提取';
    const output = document.createElement('div');
    output.setAttribute('role', 'status');
    wrapper.append(button, output);
    host.append(wrapper);
    button.onclick = async () => {
      button.disabled = true;
      output.textContent = '本地分析中，原有记录保持不变…';
      try {
        const result = await bridge.localExtraction(kind, source.slice(0, 4000));
        const rows = result.items.map(item => {
          const fields = [item.action, item.company, item.position, item.batch, item.location, item.time].filter(Boolean);
          return [fields.join(' · '), item.apply_url, item.evidence && '原句　' + item.evidence,
            item.rejected.length ? '已过滤无依据字段，需核对' : ''].filter(Boolean).join('\n');
        });
        output.textContent = (rows.join('\n\n') || '未识别出可靠条目，请人工核对') +
          '\n' + result.model + (result.truncated ? ' · 只分析前 3500 字' : '') + ' · 仅供对照，未写入';
        for (const item of result.items) {
          if (!item.company || (kind === 'chat' && (!item.position || item.action !== '招聘'))) continue;
          if (kind === 'mail' && (item.rejected.length || context.state !== 'pending' || context.candidate?.records?.length)) continue;
          const next = document.createElement('button');
          next.className = 'btn small';
          next.textContent = (kind === 'chat' ? '加入待确认 · ' : '带入核对表 · ') + item.company + ' ' + item.position;
          next.onclick = async () => {
            if (kind === 'mail') { await openMailReviewDialog(context.messageId, item); return; }
            next.disabled = true;
            const saved = await bridge.write('analysis.candidate', { sourceId: context.sourceId, serverId: context.server_id, fetchedAt: context.fetched_at, item });
            if (!saved.ok) { next.disabled = false; toast(saved.error,true); return; }
            next.textContent = saved.data.existing ? '已存在，未重复添加' : '已加入待确认';
            await reloadRecruitment();
          };
          output.append(document.createElement('br'), next);
        }
      } catch (error) { output.textContent = error.message; }
      finally { button.disabled = false; }
    };
  }

  async function openMailDialog(messageId) {
    let mail;
    try { mail = await readMailMessage(messageId); }
    catch (error) { openDialog({ title: '邮件原文', desc: '读取失败', body: `<div class="dialog-notice">${esc(error.message)}</div>` }); return; }
    const candidate = mail.candidate || {};
    const type = typeOf(candidate.event_type);
    const startsAt = parse(candidate.starts_at);
    const endsAt = parse(candidate.ends_at);
    const received = parse(mail.received_at);
    const identifiers = Array.isArray(candidate.identifiers) ? candidate.identifiers.filter(Boolean) : [];
    const round = candidate.round && typeof candidate.round === 'object' ? candidate.round : {};
    const records = Array.isArray(candidate.records) ? candidate.records : [];
    const pending = mail.state === 'pending';
    openDialog({
      title: '邮件原文与提取结果',
      desc: `${mail.subject || '（无主题）'} · ${received ? `${fullDay(received)} ${clock(received)}` : '时间未知'}`,
      body: `
        <div class="dialog-notice">${esc(mail.reason || (pending ? '待确认' : '已核对'))}</div>
        ${records.length > 1 ? `<div class="dialog-notice" style="margin-top:8px">这封邮件包含 ${records.length} 项安排，逐项核对后分别写入；同一封邮件的其他安排不受影响。</div>` : ''}
        <div class="form-grid">
          ${field('公司', candidate.company)}
          ${field('岗位', candidate.position)}
          ${field('安排类型', type.label)}
          ${field('动作', candidate.action)}
          ${field('开始时间', startsAt ? `${fullDay(startsAt)} ${clock(startsAt)}` : '未提取到')}
          ${field('结束时间', endsAt ? `${fullDay(endsAt)} ${clock(endsAt)}` : '未提取到')}
          ${field('发件人', mail.sender || '（未记录）')}
          ${field('轮次', round.ordinal ? `第 ${round.ordinal} 轮` : (round.kind || '未识别'))}
          ${field('标识', identifiers.join(' / ') || '无', true)}
        </div>
        <div class="reading-preview" style="padding:0;margin-top:12px">
          <h3>邮件原文</h3>
          <p style="white-space:pre-wrap">${esc(mail.body || '（本地库没有正文）')}</p>
        </div>
        ${pending ? `<div class="app-actions" style="margin-top:12px">
          <span class="filter-count">核对后可生成日程；忽略只处理这封邮件，不删除原文。</span>
          <span class="spacer"></span>
          ${btn('忽略这封', 'small ghost', `data-live-mail-ignore="${esc(messageId)}"`)}
          ${btn('核对邮件', 'small primary', `data-live-mail-review="${esc(messageId)}"`)}
          ${btn('关闭', 'small ghost', 'data-live-close')}
        </div>` : `<div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`}`
    });
    attachAnalysis($('#dialog-body .reading-preview'), 'mail', [mail.subject, mail.body].filter(Boolean).join('\n'), { ...mail, messageId });
  }

  /** 邮件核对：把候选字段变成可编辑表单；多安排邮件先选一项再核对。 */
  async function openMailReviewDialog(messageId, suggestion) {
    let mail;
    try { mail = await readMailMessage(messageId); }
    catch (error) { toast(error.message, true); return; }
    const candidate = { ...(mail.candidate || {}) };
    if (suggestion && !candidate.records?.length) {
      for (const key of ['company','position','location']) if (suggestion[key]) candidate[key] = suggestion[key];
    }
    const pending = mailData().pending?.find(row => String(row.id) === String(messageId))?.pending_candidates;
    const records = Array.isArray(candidate.records) ? (pending || candidate.records).slice() : [];
    const items = records.length ? records : [candidate];
    let index = 0;
    const render = () => {
      const item = items[index];
      const type = typeOf(item.event_type);
      openDialog({
        title: `核对邮件 · ${mail.subject || '（无主题）'}`,
        desc: records.length ? `第 ${index + 1} / ${records.length} 项安排 · 其余项处理后会继续留在待确认` : '修改提取结果后写入日程；留空表示沿用原提取值',
        hideFooter: true,
        body: `
          ${records.length > 1 ? `<div class="filter-row" style="margin-bottom:8px"><span class="filter-count">选择要核对的安排</span><select class="control" data-live-mail-record>${items.map((row, i) => `<option value="${i}"${i === index ? ' selected' : ''}>${esc(row.company || '公司待确认')} · ${esc(row.position || '岗位待确认')}</option>`).join('')}</select></div>` : ''}
          <div class="dialog-notice">${esc(item.action || candidate.action || '')}${item.ambiguous ? ' · 提取结果有歧义，请重点核对时间与岗位' : ''}</div>
          <div class="form-grid" style="margin-top:10px">
            <label class="form-field"><span>公司 *</span><input data-mail-field="company" value="${esc(item.company || '')}"></label>
            <label class="form-field"><span>岗位（未注明可留空）</span><input data-mail-field="position" value="${esc(item.position || '')}"></label>
            <label class="form-field"><span>安排类型</span><select data-mail-field="event_type">${optionsOf(['interview', 'written_test', 'assessment', 'offer'], item.event_type || 'interview', (value) => typeOf(value).label)}</select></label>
            <label class="form-field"><span>开始时间</span><input type="datetime-local" data-mail-field="starts_at" value="${esc(localInput(item.starts_at))}"></label>
            <label class="form-field"><span>结束时间</span><input type="datetime-local" data-mail-field="ends_at" value="${esc(localInput(item.ends_at))}"></label>
          </div>
          <div class="reading-preview" style="padding:0;margin-top:10px">
            <h3>原文依据</h3>
            <p style="white-space:pre-wrap">${esc(String(mail.body || '').slice(0, 1200) || '（无正文）')}</p>
          </div>
          <div class="app-actions" style="margin-top:12px">
            <span class="filter-count">确认后会按当前公司、岗位与时间生成或更新安排。</span>
            <span class="spacer"></span>
            ${btn('忽略这一项', 'small ghost', `data-live-mail-ignore-item="${index}"`)}
            ${btn('确认这一项', 'small primary', `data-live-mail-confirm-item="${index}"`)}
            ${btn('关闭', 'small ghost', 'data-live-close')}
          </div>`
      });
      const select = $('[data-live-mail-record]');
      if (select) select.addEventListener('change', () => { index = Number(select.value) || 0; render(); });
    };
    render();

    if (window.__mailReviewHandler) document.removeEventListener('click', window.__mailReviewHandler, true);
    // 弹窗内的按钮走独立监听：这些属性只在核对弹窗里出现，避免和列表上的“核对”混淆。
    const handler = async (event) => {
      const dialog = $('#prototype-dialog');
      if (!dialog || !dialog.open) return;
      if (!dialog.querySelector('[data-live-mail-ignore-item]')) return;
      const ignoreAll = event.target.closest('[data-live-mail-ignore]');
      const ignoreItem = event.target.closest('[data-live-mail-ignore-item]');
      const confirmItem = event.target.closest('[data-live-mail-confirm-item]');
      if (!ignoreAll && !ignoreItem && !confirmItem) return;
      event.preventDefault();
      event.stopPropagation();
      const item = items[index];
      const payload = { id: String(messageId), pending_only: true, patch: {} };
      if (records.length) payload.patch.record_key = item.record_key;
      if (ignoreAll || ignoreItem) {
        payload.patch.ignore = true;
        try {
          await resolveMessage(mail, payload);
          toast('已忽略，原文仍保留');
          closeDialog();
          await refreshPluginViews();
        } catch (error) { toast(error.message, true); }
        return;
      }
      for (const node of $$('[data-mail-field]', dialog)) {
        const key = node.dataset.mailField;
        const value = node.value.trim();
        if (key === 'company' && !value) { toast('公司不能为空', true); return; }
        if (key === 'starts_at' || key === 'ends_at') payload.patch[key] = value ? new Date(value).toISOString() : null;
        else if (value) payload.patch[key] = value;
      }
      if (payload.patch.starts_at && payload.patch.ends_at && Date.parse(payload.patch.ends_at) < Date.parse(payload.patch.starts_at)) { toast('结束时间不能早于开始时间', true); return; }
      try {
        payload.acceptMissingPosition = !payload.patch.position && !item.position;
        const outcome = await resolveMessage(mail, payload);
        if (outcome?.reviewState === 'pending') {
          toast(outcome.reviewReason || '仍需补充信息', true);
          return;
        }
        toast(outcome?.state === 'pending' ? '本项已核对，同封邮件仍有待处理安排' : '已核对并归档');
        closeDialog();
        await refreshPluginViews();
      } catch (error) { toast(error.message, true); }
    };
    document.addEventListener('click', handler, true);
    window.__mailReviewHandler = handler;
    // 弹窗关闭后摘掉监听，避免下一次弹窗重复触发。
    const dialog = $('#prototype-dialog');
    if (dialog) dialog.addEventListener('close', () => { document.removeEventListener('click', handler, true); if (window.__mailReviewHandler === handler) window.__mailReviewHandler = null; }, { once: true });
  }

  async function openEventDialog(eventId) {
    const event = state.events.find((item) => String(item.id) === String(eventId));
    if (!event) return;
    const type = typeOf(event.event_type);
    const startsAt = parse(event.start_time);
    const endsAt = parse(event.end_time);
    const responseDue = parse(event.response_due_at);
    const actions = Array.isArray(event.preparation_actions) ? event.preparation_actions : [];
    const source = event.message_id ? await api(`/mail/messages/${encodeURIComponent(event.message_id)}`) : { ok: false };
    const sourceBlock = source.ok
      ? `<button class="source-link" data-live-mail="${esc(event.message_id)}">查看来源邮件与提取结果 →</button>`
      : '<p style="font-size:10px;color:var(--muted)">来源邮件不在本地邮件库（历史导入的安排）。</p>';
    openDialog({
      title: `${event.company} · ${type.label}`,
      desc: `${event.position || '岗位未记录'} · ${startsAt ? `${fullDay(startsAt)} ${clock(startsAt)}` : '时间待定'}`,
      body: `
        <div class="form-grid">
          ${field('公司', event.company)}
          ${field('岗位', event.position)}
          ${field('类型', type.label)}
          ${field('状态', statusOf(event.status)[0])}
          ${field('开始时间', startsAt ? `${fullDay(startsAt)} ${clock(startsAt)}` : '待定')}
          ${field('结束时间', endsAt ? `${fullDay(endsAt)} ${clock(endsAt)}` : '未记录')}
          ${field('地点', event.location, true)}
          ${field('回复截止', responseDue ? `${fullDay(responseDue)} ${clock(responseDue)}` : '无')}
          ${field('动作类型', event.action_kind || '无')}
        </div>
        <div class="form-grid" style="margin-top:10px">
          ${event.event_type === 'interview' ? `<label class="form-field"><span>确认面试轮次</span><select data-confirm-stage="${esc(event.id)}">${optionsOf(['', 'first', 'second', 'hr'], event.confirmedStage || '', value => ({ '': '待确认', first: '一面', second: '二面', hr: 'HR 面' })[value])}</select></label>` : ''}
          <label class="form-field"><span>跟进状态</span><select data-live-event-status="${esc(event.id)}">${optionsOf(EVENT_STATUS_CHOICES, event.status, (value) => statusOf(value)[0])}</select></label>
        </div>
        <div class="app-actions" style="margin-top:10px;flex-wrap:wrap">
          ${prepareTask('添加准备事项', '准备 · ' + event.company + ' ' + (event.position || '') + ' ' + typeOf(event.event_type).label, 'event', event.id)}
           ${btn(event.time_verified ? (startsAt ? '撤销时间确认' : '移回待定列表') : startsAt ? '确认时间无误' : '暂不安排时间', 'small ghost', `data-live-event-act="verify" data-live-event-id="${esc(event.id)}"`)}
          ${btn(startsAt ? '修改时间' : '填写时间', 'small ghost', `data-live-event-act="time" data-live-event-id="${esc(event.id)}"`)}
          ${btn('删除日程', 'small ghost', `data-live-event-act="delete" data-live-event-id="${esc(event.id)}"`)}
        </div>
        ${actions.length ? `<div class="chips" style="margin-top:10px">${actions.map((item) => tag(typeof item === 'string' ? item : JSON.stringify(item), 'blue')).join('')}</div>` : ''}
        <div class="reading-preview" style="padding:0;margin-top:12px">
          <h3>原文摘要</h3>
          <p style="white-space:pre-wrap">${esc(event.raw_snippet || '（无摘要）')}</p>
          ${sourceBlock}
          ${event.source_url ? `<p style="font-size:10px"><button class="source-link" data-live-open-url="${esc(event.source_url)}">打开来源链接 →</button></p>` : ''}
        </div>`
    });
  }

  /** 核对时间：留空即「时间待定」；保存后同时置人工改与已确认，重读邮件不会覆盖。 */
  function openEventTimeDialog(event) {
    openDialog({
      title: `${event.company} · ${parse(event.start_time) ? '修改时间' : '填写时间'}`,
      desc: '填写开始时间后，安排会显示在时间线和月历。开始时间留空则收进「时间待定」下的「暂未定时」。',
      hideFooter: true,
      body: `
        <div class="form-grid">
          ${timeField('开始时间', 'start_time', localInput(event.start_time))}
          ${timeField('结束时间', 'end_time', localInput(event.end_time))}
          ${timeField('签到时间', 'check_in_at', localInput(event.check_in_at))}
          ${timeField('签到截止', 'check_in_closes_at', localInput(event.check_in_closes_at))}
        </div>
        <div class="app-actions" style="margin-top:12px">
          ${btn('取消', 'small ghost', 'data-live-close')}
          ${btn('保存时间', 'small', `data-live-event-act="time-save" data-live-event-id="${esc(event.id)}"`)}
        </div>`
    });
  }

  /** 删除前二次确认：说明原文保留、重读不会建回，避免误删。 */
  function confirmDeleteEvent(event) {
    openDialog({
      title: `删除 ${event.company} 的安排？`,
      desc: '原文与提取结果保留，这条日程不再出现在今日与求职日程。',
      body: `
        <div class="dialog-notice">删除会连带清理这条安排的提醒记录；同一封邮件里的其他安排不受影响。</div>
        <div class="app-actions" style="margin-top:12px">
          ${btn('确认删除', 'small', `data-live-event-act="delete-confirm" data-live-event-id="${esc(event.id)}"`)}
        </div>`
    });
  }

  /** 手动新建安排：写进客户端库，原文为空，重读邮件不会覆盖。 */
  function openCreateEventDialog() {
    openDialog({
      title: '添加安排',
      desc: '手动录入的安排不会被重新读取邮件覆盖；时间留空即待定。',
      hideFooter: true,
      body: `
        <div class="form-grid">
          <label class="form-field"><span>公司 *</span><input data-create="company" placeholder="例如：金蝶软件"></label>
          <label class="form-field"><span>岗位</span><input data-create="position" placeholder="例如：后端开发"></label>
          <label class="form-field"><span>类型</span><select data-create="event_type">${optionsOf(['interview', 'written_test', 'assessment', 'offer'], 'interview', (value) => typeOf(value).label)}</select></label>
          <label class="form-field"><span>地点</span><input data-create="location" placeholder="线上 / 城市"></label>
          ${timeField('开始时间', 'start_time', '')}
          ${timeField('结束时间', 'end_time', '')}
        </div>
        <div class="app-actions" style="margin-top:12px">
          ${btn('取消', 'small ghost', 'data-live-close')}
          ${btn('保存安排', 'small', 'data-live-event-act="create-save"')}
        </div>`
    });
  }

  async function openMailSettingsDialog(isRead) {
    if (isRead) { openMailReadDialog(); return; }
    const data = mailData();
    const settings = data.settings || {};
    const smtp = data.smtp || {};
    const configured = !!(settings.user && settings.host);
    openDialog({
      title: '邮箱设置',
      desc: configured ? `IMAP ${settings.user}` : '配置 IMAP 收信与 SMTP 提醒投递',
      hideFooter: true,
      body: `
        <div class="dialog-notice">${configured ? '授权码只保存在本机系统加密存储里，不会写进数据库或日志。' : '客户端还没有 IMAP 配置；填写账号与授权码后即可在收件箱读取邮件。'}</div>
        <div class="tabs" style="margin:12px 0 8px">
          <button class="tab active" data-mail-settings-tab="imap">IMAP 收信</button>
          <button class="tab" data-mail-settings-tab="smtp">SMTP 提醒</button>
        </div>
        <div data-mail-settings-panel="imap">
          <div class="form-grid">
            <label class="form-field"><span>服务器</span><input data-mail-setting="host" value="${esc(settings.host || 'imap.qq.com')}"></label>
            <label class="form-field"><span>端口</span><input type="number" min="1" max="65535" data-mail-setting="port" value="${esc(settings.port || 993)}"></label>
            <label class="form-field"><span>邮箱账号</span><input data-mail-setting="user" value="${esc(settings.user || '')}" placeholder="name@qq.com"></label>
            <label class="form-field"><span>授权码</span><input type="password" data-mail-setting="pass" placeholder="${settings.auth_set ? '已保存，留空则不修改' : 'IMAP 授权码'}"></label>
            <label class="form-field"><span>读取文件夹</span><input data-mail-setting="folder" value="${esc(settings.folder || 'INBOX')}"></label>
            <label class="form-field"><span>自动读取</span><select data-mail-setting="autoSync"><option value="true"${settings.autoSync ? ' selected' : ''}>开启</option><option value="false"${!settings.autoSync ? ' selected' : ''}>仅手动读取</option></select></label>
            <label class="form-field"><span>读取频率</span><select data-mail-setting="syncMinutes">${[5, 15, 30, 60, 120].map((minutes) => `<option value="${minutes}"${Number(settings.syncMinutes || 15) === minutes ? ' selected' : ''}>每 ${minutes} 分钟增量</option>`).join('')}</select></label>
            <label class="form-field full"><span>范围</span><span class="filter-count">IMAP 只读连接，不在服务器上标记已读、移动或删除邮件；排除自己发出的邮件${settings.excludeSelf !== false ? '已开启' : '已关闭'}。</span></label>
          </div>
          <div class="app-actions" style="margin-top:10px">
            <span class="spacer"></span>
            ${btn('保存 IMAP', 'small primary', 'data-live-mail-settings-save="imap"')}
          </div>
        </div>
        <div data-mail-settings-panel="smtp" hidden>
          <div class="dialog-notice">SMTP“已接受”只表示服务器接收请求，不等于邮件已经送达；失败或未知结果会进入提醒审计，可人工重试。</div>
          <div class="form-grid" style="margin-top:10px">
            <label class="form-field"><span>服务器</span><input data-mail-setting="smtp_host" value="${esc(smtp.host || 'smtp.qq.com')}"></label>
            <label class="form-field"><span>端口</span><input type="number" min="1" max="65535" data-mail-setting="smtp_port" value="${esc(smtp.port || 465)}"></label>
            <label class="form-field"><span>发件账号</span><input data-mail-setting="smtp_user" value="${esc(smtp.user || '')}"></label>
            <label class="form-field"><span>授权码</span><input type="password" data-mail-setting="smtp_pass" placeholder="${smtp.auth_set ? '已保存，留空则不修改' : 'SMTP 授权码'}"></label>
            <label class="form-field"><span>提醒收件人</span><input data-mail-setting="smtp_to" value="${esc(smtp.to || '')}" placeholder="可以填自己"></label>
            <label class="form-field"><span>邮件提醒</span><select data-mail-setting="smtp_enabled"><option value="true"${smtp.enabled ? ' selected' : ''}>开启</option><option value="false"${!smtp.enabled ? ' selected' : ''}>关闭（仅桌面提醒）</option></select></label>
          </div>
          <div class="app-actions" style="margin-top:10px">
            ${btn('发送测试邮件', 'small ghost', 'data-live-smtp-test')}
            <span class="filter-count" data-live-smtp-status></span>
            <span class="spacer"></span>
            ${btn('保存 SMTP', 'small primary', 'data-live-mail-settings-save="smtp"')}
          </div>
        </div>
        <div class="app-actions" style="margin-top:12px">
          <span class="spacer"></span>
          ${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`
    });
    $$('[data-mail-settings-tab]').forEach((tab) => tab.addEventListener('click', () => {
      $$('[data-mail-settings-tab]').forEach((node) => node.classList.toggle('active', node === tab));
      $$('[data-mail-settings-panel]').forEach((panel) => { panel.hidden = panel.dataset.mailSettingsPanel !== tab.dataset.mailSettingsTab; });
    }));
  }

  /** 读取邮箱：默认增量，也可选最近 50 封 / 最近 7 天；任务在插件里跑，页面轮询进度。 */
  function openMailReadDialog() {
    const settings = mailData().settings || {};
    if (!settings.user) {
      openDialog({
        title: '读取邮箱',
        desc: '还没有配置 IMAP',
        hideFooter: true,
        body: `<div class="dialog-notice">先在邮箱设置里填写 IMAP 账号与授权码，再读取邮件。</div>
          <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('去配置', 'small primary', 'data-live-mail-settings')}${btn('关闭', 'small ghost', 'data-live-close')}</div>`
      });
      return;
    }
    openDialog({
      title: '读取邮箱',
      desc: `IMAP ${settings.user} · 只读连接`,
      hideFooter: true,
      body: `
        <div class="dialog-notice">读取范围从上次成功位置继续；没有新邮件时不写运行记录。读取过程中可关闭弹窗，任务会继续，顶栏可查看或取消。</div>
        <div class="form-grid" style="margin-top:10px">
          <label class="form-field"><span>范围</span><select data-mail-read-mode>
            <option value="incremental">上次成功之后增量</option>
            <option value="recent">最近 50 封</option>
            <option value="7d">最近 7 天</option>
          </select></label>
        </div>
        <div class="app-actions" style="margin-top:12px">
          <span class="filter-count" data-live-mail-read-status>准备就绪</span>
          <span class="spacer"></span>
          ${btn('开始读取', 'small primary', 'data-live-mail-read-start')}
          ${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`
    });
  }

  /** 读取任务在插件后台跑：先每 1.5 秒刷新一次状态，结束后重绘整页。 */
  let mailPollTimer = null;
  function pollMailJob() {
    clearTimeout(mailPollTimer);
    let tries = 0;
    const tick = async () => {
      await load();
      renderInbox();
      const jobs = mailData().jobs || [];
      const running = jobs.some((job) => ['running', 'cancelling'].includes(job.state));
      tries += 1;
      if (running && tries < 80) mailPollTimer = setTimeout(tick, 1500);
      else { renderAll(); if (!running) toast('邮箱读取已结束'); }
    };
    mailPollTimer = setTimeout(tick, 1200);
  }


  async function saveMailSettings(kind) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    const values = {};
    for (const node of $$('[data-mail-setting]', dialog)) {
      const key = node.dataset.mailSetting;
      if (kind === 'imap' && key.startsWith('smtp_')) continue;
      if (kind === 'smtp' && !key.startsWith('smtp_')) continue;
      let value = node.value.trim();
      if (key === 'port' || key === 'smtp_port') value = Number(value);
      if (key === 'syncMinutes') value = Number(value);
      if (key === 'autoSync' || key === 'smtp_enabled') value = value === 'true';
      if (!value && !['pass', 'smtp_pass', 'smtp_to'].includes(key)) continue;
      if (key === 'smtp_host') values.host = value;
      else if (key === 'smtp_port') values.port = value;
      else if (key === 'smtp_user') values.user = value;
      else if (key === 'smtp_pass') values.pass = value;
      else if (key === 'smtp_to') values.to = value;
      else if (key === 'smtp_enabled') values.enabled = value;
      else if (key === 'pass' && !value) continue;
      else values[key] = value;
    }
    try {
      await run('mail-workflow', kind === 'imap' ? 'mail.settings' : 'smtp.settings', values);
      toast(kind === 'imap' ? 'IMAP 配置已保存' : 'SMTP 配置已保存');
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function openPostingDialog(postingId, source) {
    const posting = source || (state.postings || []).find((item) => String(item.id) === String(postingId));
    if (!posting) { toast('这条招聘记录不在当前页，可搜索公司名重新定位', true); return; }
    const status = POSTING_STATUS[posting.status] || [posting.status || '未标注', ''];
    const published = parse(posting.msg_time);
    const sourceUrl = posting.extras?.source_url || '';
    const confidence = Number(posting.confidence);
    const sessionAt = parse(posting.info_session_time);
    openDialog({
      title: posting.company || '（无公司）',
      desc: `${posting.position || '岗位未提取'} · ${published ? `${fullDay(published)} 发布` : '发布时间未知'}`,
      body: `
        ${roleAction(posting)}${prepareTask('准备投递', '准备投递 · ' + posting.company + ' ' + (posting.position || ''), 'posting', posting.id)}
        <div class="form-grid">
          ${field('公司', posting.company)}
          ${field('岗位', posting.position)}
          ${field('状态', status[0])}
          ${field('学历', DEGREE[posting.degree_min] || posting.degree_min || '未标注')}
          ${field('地区', posting.location)}
          ${field('专业要求', posting.major_requirement)}
          ${field('宣讲/笔试时间', sessionAt ? `${fullDay(sessionAt)} ${clock(sessionAt)}` : '')}
          ${field('筛选结果', filterStatusLabel(posting.filter_status))}
          ${field('抽取置信度', Number.isFinite(confidence) ? `${Math.round(confidence * 100)}%（${confidence >= 0.85 ? '高' : confidence >= 0.7 ? '中' : '低'}）` : '未记录')}
          ${field('来源', posting.sender, true)}
        </div>
        ${posting.filter_status && posting.filter_status !== 'kept' ? `<div class="app-actions" style="margin-top:10px">${btn('手动捞回', 'small ghost', `data-live-posting-recover="${esc(posting.id)}"`)}</div>` : ''}
        <div class="reading-preview" style="padding:0;margin-top:12px">
          <h3>原文摘要</h3>
          <p style="white-space:pre-wrap">${esc(posting.raw_snippet || '（无摘要）')}</p>
          ${posting.apply_url ? `<p style="font-size:10px"><button class="source-link" data-live-open-url="${esc(posting.apply_url)}" data-apply-kind="posting" data-apply-id="${esc(posting.id)}">打开网申链接 →</button></p>` : ''}
          ${sourceUrl && sourceUrl !== posting.apply_url ? `<p style="font-size:10px"><button class="source-link" data-live-open-url="${esc(sourceUrl)}">打开来源链接 →</button></p>` : ''}
        </div>`
    });
    bindRoleAction('posting', posting);
  }

  /* ------------------------------ 行结构 ------------------------------ */

  function mailRow(item) {
    const candidate = (item.pending_candidates && item.pending_candidates[0]) || item.candidate || {};
    const received = parse(item.received_at);
    const type = typeOf(candidate.event_type);
    const count = Array.isArray(item.pending_candidates) ? item.pending_candidates.length : 1;
    return `<div class="list-row"><span class="mail-unread"></span><div class="row-main"><div class="row-title"><span>${esc(item.subject || '（无主题）')}</span>${tag('待确认', 'red')}${count > 1 ? tag(`${count} 项`, 'amber') : ''}</div><div class="row-meta"><span>${esc(candidate.company || '公司待确认')}</span><span>${esc(candidate.position || '岗位待确认')}</span><span>${esc(type.label)}</span><span>${esc(item.reason || '')}</span></div></div><span class="date-cell">${received ? monthDay(received) : ''}</span><div class="row-actions">${btn('查看原文', 'small ghost', `data-live-mail="${esc(item.id)}"`)}${btn('核对邮件', 'small primary', `data-live-mail-review="${esc(item.id)}"`)}</div></div>`;
  }

  /** 今日页右栏很窄，用公司名当标题、岗位与类型当副标题，避免长主题折成三行。 */
  function mailRowCompact(item) {
    const candidate = item.candidate || {};
    const type = typeOf(candidate.event_type);
    return `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(candidate.company || item.subject || '（无主题）')}</span></div><div class="row-meta"><span>${esc(candidate.position || '岗位待确认')} · ${esc(type.label)}</span></div></div>${btn('查看原文', 'small', `data-live-mail="${esc(item.id)}"`)}</div>`;
  }

  function messageRow(row) {
    const candidate = row.candidate || {};
    const received = parse(row.received_at);
    const pending = row.state === 'pending';
    const ignored = ['ignored', 'self_sent_filtered'].includes(row.state);
    const label = row.state === 'resolved' ? '已归档' : row.state === 'pending' ? '待确认' : ignored ? '已忽略' : (row.state || '');
    return `<div class="list-row" data-live-message-row="${esc(row.id)}"><div class="row-main"><div class="row-title"><span>${esc(row.subject || '（无主题）')}</span>${pending ? tag('待确认', 'red') : tag(label, ignored ? '' : 'green')}</div><div class="row-meta"><span>${esc(row.company || candidate.company || '公司未归档')}</span><span>${esc(candidate.position || '')}</span><span>${esc(typeOf(candidate.event_type).label)}</span><span>${esc(candidate.action || '')}</span></div></div><span class="date-cell">${received ? `${monthDay(received)} ${clock(received)}` : ''}</span><div class="row-actions">${btn('查看原文', 'small ghost', `data-live-mail="${esc(row.id)}"`)}${pending ? btn('核对邮件', 'small primary', `data-live-mail-review="${esc(row.id)}"`) : ''}</div></div>`;
  }

  function agendaItem(event) {
    const start = parse(event.start_time);
    const type = typeOf(event.event_type);
    const status = statusOf(event.status);
    return `<div class="agenda-item" data-live-event="${esc(event.id)}" style="cursor:pointer" title="查看与修改这条安排"><span class="agenda-time">${start ? clock(start) : '待定'}</span><span class="agenda-line" style="background:${type.ink}"></span><div class="agenda-body"><h4>${esc(event.company)} · ${esc(type.label)}</h4><p>${esc(event.position || '岗位未记录')}${event.location ? ` · ${esc(event.location)}` : ''}</p></div>${tag(status[0], status[1])}</div>`;
  }

  function eventRow(event) {
    const start = parse(event.start_time);
    const type = typeOf(event.event_type);
    const status = statusOf(event.status);
    const endsAt = parse(event.end_time);
    const range = start ? (endsAt ? `${clock(start)}–${clock(endsAt)}` : clock(start)) : '时间待定';
    return `<div class="list-row"><span class="agenda-time">${start ? clock(start) : '待定'}</span><div class="type-square" style="background:${type.soft};color:${type.ink}">${icon(type.icon, 14)}</div><div class="row-main"><div class="row-title"><span>${esc(event.company)} · ${esc(event.position || type.label)}</span>${tag(type.label, type.tone)}${tag(status[0], status[1])}</div><div class="row-meta"><span>${esc(range)}</span><span>${esc(event.location || '地点未记录')}</span>${event.response_due_at ? `<span>回复截止 ${esc(monthDay(parse(event.response_due_at)))}</span>` : ''}</div></div><div class="row-actions">${btn('详情', 'small', `data-live-event="${esc(event.id)}"`)}</div></div>`;
  }

  function undatedRow(event) {
    const type = typeOf(event.event_type);
    return `<div class="list-row"><div class="type-square" style="background:${type.soft};color:${type.ink}">${icon('clock', 14)}</div><div class="row-main"><div class="row-title"><span>${esc(event.company)} · ${esc(event.position || type.label)}</span>${event.time_verified ? tag('暂未定时', '') : tag('时间待定', 'amber')}</div><div class="row-meta"><span>${esc(type.label)}</span><span>${esc(event.location || '地点未记录')}</span></div></div><div class="row-actions">${btn('详情', 'small ghost', `data-live-event="${esc(event.id)}"`)}</div></div>`;
  }

  function companyEvent(event) {
    const start = parse(event.start_time);
    const type = typeOf(event.event_type);
    const status = statusOf(event.status);
    return `<div class="company-event"><span class="event-time">${start ? `${pad(start.getMonth() + 1)}/${pad(start.getDate())}<br>${clock(start)}` : '待定'}</span><span class="event-node"></span><div><h4>${esc(event.position || type.label)} · ${esc(type.label)}</h4><p>${esc(event.location || '地点未记录')} · ${esc(status[0])}</p>${event.raw_snippet ? `<p style="font-size:10px;color:var(--muted);white-space:pre-wrap">${esc(String(event.raw_snippet).slice(0, 220))}</p>` : ''}<button class="source-link" data-live-event="${esc(event.id)}">查看详情与来源 →</button></div>${tag(status[0], status[1])}</div>`;
  }

  /* ------------------------------ 各页重绘 ------------------------------ */

  function renderInbox() {
    const page = $('#page-inbox');
    if (!page) return;
    const data = mailData();
    const tools = $('.app-page-head .app-actions', page);
    if (tools && !tools.querySelector('[data-import-source]')) tools.insertAdjacentHTML('afterbegin', '<button class="btn small ghost" data-batch-ai="mail">评估邮件页</button><button class="btn small" data-import-source="mail">导入邮件</button>');
    const pending = data.pending || [];
    const messages = data.messages || [];
    const jobs = data.jobs || [];
    const pendingBadge = $('[data-view-group="inbox"][data-view="pending"] .tag', page);
    if (pendingBadge) pendingBadge.textContent = String(pending.length);
    const navBadges = $$('.app-nav button[data-goto="inbox"] .nav-badge');
    navBadges.forEach((node) => { node.textContent = String(pending.length); });

    const sync = $('.tabs .filter-count', page);
    if (sync) {
      const latest = jobs[0];
      sync.textContent = data.source === 'plugin'
        ? (latest ? `自动读取${data.settings.autoSync ? '已开启' : '未开启'} · 最近 ${monthDay(parse(latest.finished_at || latest.started_at) || new Date())} ${latest.state === 'completed' ? '成功' : latest.state}` : `插件邮件 ${data.messageCount || state.pluginTotal || messages.length} 封 · 暂无读取任务`)
        : `本地邮件库 · 未接入插件，读取记录不可用`;
    }

    // 待确认：只展示需要处理的信息；筛选只作用于本列表，不影响全部邮件。
    const pendingPanel = $('[data-view-panel="pending"]', page);
    if (pendingPanel) {
      const keyword = state.mailPendingKeyword.trim().toLowerCase();
      const rows = pending.filter((item) => {
        const candidate = (item.pending_candidates && item.pending_candidates[0]) || item.candidate || {};
        return (!keyword || [item.subject, item.sender, candidate.company, candidate.position].some((value) => String(value || '').toLowerCase().includes(keyword)))
          && inRange(item.received_at, state.mailPendingDateFrom, state.mailPendingDateTo);
      });
      pendingPanel.innerHTML = `
        <div class="filter-card"><div class="filter-row">
          <div class="search-wrap">${icon('mail', 13)}<input class="control search-control" data-live-mail-pending-keyword value="${esc(state.mailPendingKeyword)}" placeholder="主题 / 发件人 / 公司 / 岗位"></div>
          ${btn(dateLabel(state.mailPendingDateFrom, state.mailPendingDateTo), 'small ghost', 'data-live-mail-date="pending"')}
          <span class="spacer"></span>${btn('清空筛选', 'small ghost', 'data-live-mail-clear="pending"')}
        </div></div>
        <div class="section-title"><p>按接收时间倒序 · ${rows.length ? `${rows.length} 封需要处理` : '没有待处理邮件'}</p></div>
        <div class="list-card">${rows.length ? rows.map(mailRow).join('') : emptyState(pending.length ? '这个筛选下没有待确认邮件' : '没有需要确认的邮件')}</div>`;
    }

    // 全部邮件：关键词、招聘相关性与状态、接收时间；列表内部滚动。
    const allPanel = $('[data-view-panel="all"]', page);
    if (allPanel) {
      const keyword = state.mailKeyword.trim().toLowerCase();
      const filterKey = JSON.stringify([keyword, state.mailStatus, state.mailScope, state.mailDateFrom, state.mailDateTo]);
      if (state.historyFilter !== filterKey) { state.historyFilter = filterKey; state.historyPage = 0; }
      const request = new URLSearchParams({ q: keyword, status: state.mailStatus, scope: state.mailScope,
        page: state.historyPage || 0, plugin: pluginEnabled('mail-workflow') ? 1 : 0 });
      if (state.mailDateFrom) request.set('from', new Date(state.mailDateFrom + 'T00:00:00').toISOString());
      if (state.mailDateTo) {
        const end = new Date(state.mailDateTo + 'T00:00:00');
        end.setDate(end.getDate() + 1);
        request.set('to', end.toISOString());
      }
      const key = state.inboxRevision + ':' + request;
      if (state.inboxRequest !== key) {
        state.inboxRequest = key;
        state.inboxReady = api('/inbox-index?' + request).then(response => {
          if (state.inboxRequest !== key) return;
          if (!response.ok) { state.inboxRequest = null; toast(response.error, true); return; }
          state.inboxResult = response.data;
          if (!keyword && !state.mailStatus && state.mailScope === 'all' && !state.mailDateFrom && !state.mailDateTo) state.inboxTotal = response.data.total;
          state.historyPage = response.data.current;
          const focus = document.activeElement;
          const editing = focus?.matches('[data-live-mail-keyword]');
          const caret = focus?.selectionStart;
          renderInbox();
          if (editing) {
            const input = $('[data-live-mail-keyword]', page);
            input.focus({ preventScroll: true });
            input.setSelectionRange(caret, caret);
          }
        });
      }
      const { rows, total, current } = state.inboxResult || { rows: [], total: 0, current: 0 };
      const count = Math.max(1, Math.ceil(total / 50));
      allPanel.innerHTML = `
        <div class="filter-card"><div class="filter-row">
          <div class="search-wrap">${icon('mail', 13)}<input class="control search-control" data-live-mail-keyword value="${esc(state.mailKeyword)}" placeholder="主题 / 发件人 / 公司 / 岗位"></div>
          <select class="control" data-live-mail-scope>
            <option value="all"${state.mailScope === 'all' ? ' selected' : ''}>全部邮件</option>
            <option value="relevant"${state.mailScope === 'relevant' ? ' selected' : ''}>仅招聘相关</option>
            <option value="noise"${state.mailScope === 'noise' ? ' selected' : ''}>非招聘邮件</option>
          </select>
          <select class="control" data-live-mail-status>
            <option value=""${!state.mailStatus ? ' selected' : ''}>全部状态</option>
            <option value="pending"${state.mailStatus === 'pending' ? ' selected' : ''}>待确认</option>
            <option value="resolved"${state.mailStatus === 'resolved' ? ' selected' : ''}>已归档</option>
            <option value="ignored"${state.mailStatus === 'ignored' ? ' selected' : ''}>已忽略</option>
          </select>
          ${btn(dateLabel(state.mailDateFrom, state.mailDateTo), 'small ghost', 'data-live-mail-date')}
          <span class="spacer"></span>${btn('清空筛选', 'small ghost', 'data-live-mail-clear="all"')}
        </div></div>
        <div class="section-title"><p>共 ${total} 封${state.mailScope === 'relevant' ? ' · 只显示招聘相关' : state.mailScope === 'noise' ? ' · 只显示被过滤的邮件' : ''} · 按接收时间倒序</p>${count > 1 ? `<div class="app-actions"><button class="btn small" data-history-step="-1" ${current ? "" : "disabled"}>上一页</button>${current + 1} / ${count}<button class="btn small" data-history-step="1" ${current + 1 < count ? "" : "disabled"}>下一页</button></div>` : ""}</div>
        <div class="list-card live-scroll">${rows.length ? rows.map(messageRow).join('') : emptyState(messages.length ? '这个条件下没有邮件' : '本地邮件库是空的')}</div>`;
    }

    // 读取记录：任务状态、扫描量、相关/待确认/错误与范围，可查看详情或取消。
    const historyPanel = $('[data-view-panel="history"]', page);
    if (historyPanel) {
      historyPanel.innerHTML = `
        <div class="section-title"><p>每次读取的范围、结果与错误都保留，可据此核对增量边界。</p></div>
        <div class="list-card live-scroll">${jobs.length ? jobs.map((job) => {
          const at = parse(job.finished_at || job.started_at);
          const stateLabel = job.state === 'completed' ? '成功' : job.state === 'running' ? '读取中' : job.state === 'cancelling' ? '正在取消' : job.state === 'interrupted' ? '已中断' : job.state === 'failed' ? '失败' : (job.state || '');
          const detail = job.state === 'completed'
            ? `扫描 ${job.scanned || 0} 封 · 相关 ${job.relevant || 0} 封 · 待确认 ${job.pending || 0} 封 · 重复 ${job.duplicates || 0} 封${job.errors ? ` · ${job.errors} 个错误` : ' · 无错误'}`
            : (job.error || `范围 ${job.mode === 'incremental' ? '上次成功之后增量' : (job.options || '')}`);
          return `<div class="list-row"><span class="agenda-time">${at ? `${monthDay(at)} ${clock(at)}` : ''}</span><div class="row-main"><div class="row-title"><span>${esc(stateLabel)}</span>${job.errors ? tag(`${job.errors} 个错误`, 'red') : ''}</div><div class="row-meta"><span>${esc(detail)}</span></div></div><div class="row-actions">${['running', 'cancelling'].includes(job.state) ? btn('取消', 'small ghost', `data-live-mail-cancel="${esc(job.id)}"`) : ''}${btn('详情', 'small ghost', `data-live-mail-job="${esc(job.id)}"`)}</div></div>`;
        }).join('') : emptyState(data.source === 'plugin' ? '还没有读取记录：在右上角「读取邮箱」开始一次增量读取。' : '还没有读取记录：当前显示的是历史导入邮件。')}</div>`;
    }
  }

  function renderToday() {
    const page = $('#page-today');
    if (!page) return;
    const now = new Date();
    const mailOn = !pluginDisabled('mail-workflow');
    const today = !mailOn ? [] : state.events
      .filter((event) => { const start = parse(event.start_time); return start && dayKey(start) === dayKey(now); })
      .sort((a, b) => parse(a.start_time) - parse(b.start_time));
    const pending = mailOn ? (mailData().pending || []) : [];

    // 今天为空时不能只留一张空白卡：给出最近的一项和去日程页的入口。
    const dated = (mailOn ? state.events : []).filter((event) => parse(event.start_time)).sort((a, b) => parse(a.start_time) - parse(b.start_time));
    const upcoming = dated.find((event) => parse(event.start_time) >= now);
    const lastPast = [...dated].reverse().find((event) => parse(event.start_time) < now);
    const nearest = upcoming || lastPast;
    const nearestLine = !mailOn
      ? '邮件插件已停用，日程与待核对邮件已从今日隐藏'
      : nearest
      ? `${upcoming ? '接下来' : '最近一项'}：${monthDay(parse(nearest.start_time))} ${clock(parse(nearest.start_time))} ${nearest.company} · ${typeOf(nearest.event_type).label}${upcoming ? '' : '（已过去）'}`
      : '本地库里还没有带时间的安排';

    const sub = $('.app-page-sub', page);
    if (sub) sub.textContent = sub.textContent.replace(/^\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/, `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日`);

    const stats = $$('.stat', page);
    if (stats[0]) {
      const interviews = today.filter((event) => event.event_type === 'interview').length;
      const others = today.length - interviews;
      $('.stat-value', stats[0]).textContent = String(today.length);
      $('.stat-note', stats[0]).textContent = today.length ? `${interviews} 场面试 · ${others} 项其他安排` : nearestLine;
    }
    if (stats[2]) {
      $('.stat-value', stats[2]).textContent = String(mailOn ? pending.length : 0);
      $('.stat-note', stats[2]).textContent = mailOn ? `本地邮件 ${state.messages.length} 封 · ${pending.length} 封待确认` : '邮件插件已停用';
    }

    // 左列第一张卡是「今天的节奏」；右列第一张卡才是「需要你核对」。
    // 中间那张是本机的 Top Todo 摘要，不能用后端数据覆盖。
    const rhythm = $('.split > .stack > section.card', page);
    if (rhythm) {
      rhythm.hidden = !mailOn;
      const subtitle = $('.card-head p', rhythm);
      if (subtitle) subtitle.textContent = `${fullDay(now)} · ${WEEKDAYS[now.getDay()]}`;
      // 只保留卡片头：之前重绘会不断追加空态，刷新几次就叠出好几行「今天没有安排」
      [...rhythm.children].filter((node) => !node.classList.contains('card-head')).forEach((node) => node.remove());
      if (mailOn) rhythm.insertAdjacentHTML('beforeend', today.length
        ? today.map(agendaItem).join('')
        : `<div class="state-demo" style="border:0"><div><p>今天还有空白，留着也很好。</p><p style="font-size:10px;color:var(--muted);margin-top:4px">${esc(nearestLine)}</p>`
          + `<p style="font-size:10px;color:var(--muted);margin-top:2px">另有 ${state.events.filter((event) => !parse(event.start_time) && !event.time_verified).length} 项时间待定</p>`
          + `${btn('查看全部安排', 'small ghost', 'data-goto="timeline"')}</div></div>`);
    }
    // 左列第二张卡「接下来推进」原本是原型写死的示例（整理项目表达 / 准备星河科技二面），
    // 一直没人替换，所以页面上永远挂着别的公司的假任务。这里按真实 Top Todo 重画前三项。
    const nextUp = $$('.split > .stack > section.card', page)[1];
    if (nextUp) {
      [...nextUp.children].filter((node) => !node.classList.contains('card-head')).forEach((node) => node.remove());
      const order = { P0: 0, P1: 1, P2: 2 };
      const tone = { P0: 'red', P1: 'amber', P2: 'blue' };
      const active = (state.todos || [])
        .filter((todo) => todo.status !== 'done')
        .sort((a, b) => (order[a.priority] ?? 3) - (order[b.priority] ?? 3) || (a.sort_order || 0) - (b.sort_order || 0))
        .slice(0, 3);
      const rows = active.map((todo) => {
        const items = todo.items || [];
        const done = items.filter((item) => item.done).length;
        const meta = items.length
          ? [`${done} / ${items.length} 个小行动`, done === items.length ? '已全部完成' : '待推进']
          : ['还没有小行动', '待拆解'];
        const percent = items.length ? Math.round((done / items.length) * 100) : 0;
        return `<div class="list-row"><span class="tag ${tone[todo.priority] || 'blue'}">${esc(todo.priority || 'P2')}</span>`
          + `<div class="row-main"><div class="row-title"><span>${esc(todo.name || '（未命名事项）')}</span></div>`
          + `<div class="row-meta">${meta.map((text) => `<span>${esc(text)}</span>`).join('')}</div></div>`
          + (items.length ? `<span class="progress"><i style="width:${percent}%"></i></span>` : '')
          + `${btn('查看', 'small ghost', 'data-goto="todos"')}</div>`;
      }).join('');
      const head = $('.card-head', nextUp);
      const body = rows || $('#today-todo-empty').innerHTML;
      if (head) head.insertAdjacentHTML('afterend', body);
      else nextUp.insertAdjacentHTML('beforeend', body);
    }
    const review = $('.split > aside.stack > section.card', page);
    if (review) {
      review.hidden = !mailOn;
      [...review.children].filter((node) => !node.classList.contains('card-head')).forEach((node) => node.remove());
      if (mailOn) {
        const countTag = $('.card-head .tag', review);
        if (countTag) countTag.textContent = `${pending.length} 封`;
        const head = $('.card-head', review);
        const rows = pending.length ? pending.map(mailRowCompact).join('') : emptyState('没有需要核对的邮件');
        // 待确认邮件可能几十封，卡片自己滚动，今日页保持一屏
        if (head) head.insertAdjacentHTML('afterend', `<div class="today-review-scroll">${rows}</div>`);
        else review.insertAdjacentHTML('beforeend', `<div class="today-review-scroll">${rows}</div>`);
      }
    }
    // 「快速记手账」原本挂的是原型里的 data-toast，点了只弹一句提示，什么都没落库。
    // 这里改成真写 daily_entries：内容和「每日手账」页里的便签是同一张表。
    const quickJournal = $$('.split > aside.stack > section.card', page).find((node) => /快速记手账/.test(node.textContent));
    if (quickJournal) {
      const save = $('button', quickJournal);
      if (save) { save.removeAttribute('data-toast'); save.dataset.liveJournalSave = '1'; }
      const input = $('textarea', quickJournal);
      if (input) input.dataset.liveJournalInput = '1';
    }
  }

  function renderTimeline() {
    const page = $('#page-timeline');
    if (!page) return;
    const now = new Date();
    // 筛选控件按真实数据重写：类型与状态都带条数
    const typeCounts = new Map();
    const statusCounts = new Map();
    for (const event of state.events) {
      typeCounts.set(event.event_type, (typeCounts.get(event.event_type) || 0) + 1);
      statusCounts.set(event.status, (statusCounts.get(event.status) || 0) + 1);
    }
    const selects = $$('.filter-card select', page);
    fillSelect(selects[0], [['all', `全部类型 ${state.events.length}`], ...[...typeCounts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => [value, `${typeOf(value).label} ${count}`])], state.eventType || 'all');
    fillSelect(selects[1], [['all', `全部状态 ${state.events.length}`], ...[...statusCounts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => [value, `${statusOf(value)[0]} ${count}`])], state.eventStatus || 'all');

    const visible = state.events.filter(matchesEvent);
    // 日期区间、类型、状态只筛有时间的安排；「时间待定」是独立页签，不继承另一页签的条件
    const dated = visible.filter((event) => parse(event.start_time) && inRange(event.start_time, state.eventDateFrom, state.eventDateTo));
    const undated = state.events.filter((event) => !parse(event.start_time) && !event.time_verified);
    const upcoming = dated.filter((event) => parse(event.start_time) >= now).sort((a, b) => parse(a.start_time) - parse(b.start_time));
    const past = dated.filter((event) => parse(event.start_time) < now).sort((a, b) => parse(b.start_time) - parse(a.start_time));
    const filtered = visible.length !== state.events.length || !!(state.eventDateFrom || state.eventDateTo);
    const dateTrigger = $('[data-date] span', page);
    if (dateTrigger) dateTrigger.textContent = dateLabel(state.eventDateFrom, state.eventDateTo);

    const panel = $('[data-view-panel="timeline"]', page);
    if (panel) {
      $$('.group-head, .list-card, [data-live-scroll]', panel).forEach((node) => node.remove());
      const count = $('.filter-count', panel);
      if (count) count.textContent = `${dated.length} 条安排 · ${undated.length} 条时间待定${filtered ? `（已筛选，库内共 ${state.events.length} 条）` : ''}`;
      const group = (title, list, ascending) => {
        const buckets = new Map();
        for (const event of list) {
          const key = dayKey(parse(event.start_time));
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push(event);
        }
        const keys = [...buckets.keys()].sort();
        if (!ascending) keys.reverse();
        return keys.map((key) => {
          const date = parse(`${key}T00:00:00`);
          const isToday = key === dayKey(now);
          const rows = buckets.get(key).sort((a, b) => parse(a.start_time) - parse(b.start_time));
          return `<div class="group-head"><h3 style="font-size:15px">${pad(date.getDate())}</h3>${isToday ? tag('今天', 'blue') : ''}<h3>${date.getMonth() + 1} 月 · ${WEEKDAYS[date.getDay()]}</h3><span class="line"></span><span class="count">${rows.length} 项</span></div><div class="list-card">${rows.map(eventRow).join('')}</div>`;
        }).join('');
      };
      const html = [
        upcoming.length ? `<div class="group-head"><h3>接下来</h3><span class="line"></span><span class="count">${upcoming.length} 项</span></div>${group('接下来', upcoming, true)}` : '',
        past.length ? `<div class="group-head"><h3>已过去</h3><span class="line"></span><span class="count">${past.length} 项</span></div>${group('已过去', past, false)}` : '',
        dated.length ? '' : emptyState('还没有任何安排')
      ].join('');
      // 两百多条安排按日分组后非常长：整段放进内部滚动容器，日期分组头吸顶
      panel.insertAdjacentHTML('beforeend', `<div class="live-scroll" data-live-scroll="timeline">${html}</div>`);
    }

    const checked = state.events.filter(event => !parse(event.start_time) && event.time_verified);
    const undatedPanel = $('[data-view-panel="undated"]', page);
    if (undatedPanel) {
      const notice = $('.dialog-notice', undatedPanel);
      if (notice) notice.textContent = '这里仅显示没有开始时间的安排。填好时间后，请到时间线或月历查看。选择「暂不安排时间」后可在下方找回。';
      const card = $('.list-card', undatedPanel);
      if (card) {
        card.classList.add('live-scroll');
        card.innerHTML = (undated.length ? undated.map(undatedRow).join('') : emptyState('没有需要填写时间的安排'))
          + (checked.length ? `<details class="checked-events"><summary>暂未定时（${checked.length}）</summary>${checked.map(undatedRow).join('')}</details>` : '');
      }
    }
    const undatedTab = $('[data-view-group="schedule"][data-view="undated"] span', page);
    if (undatedTab) undatedTab.textContent = String(undated.length);
  }

  const CAL_TONES = { interview: 'blue', written_test: 'red', assessment: 'amber', offer: 'green' };

  function renderCalendar() {
    const page = $('#page-calendar');
    if (!page) return;
    const now = new Date();
    if (!state.calMonth) state.calMonth = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
    const [year, month] = state.calMonth.split('-').map(Number);
    const byDay = new Map();
    for (const event of state.events) {
      const start = parse(event.start_time);
      if (!start) continue;
      const key = dayKey(start);
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(event);
    }
    state.calendarByDay = byDay;
    const today = dayKey(now);

    // 和 web 端月历一样：七列网格，星期天打头，格内直接排「公司」色块
    const offset = new Date(year, month - 1, 1).getDay();
    const daysInMonth = new Date(year, month, 0).getDate();
    const prevDays = new Date(year, month - 1, 0).getDate();
    const cells = [];
    for (let i = offset - 1; i >= 0; i -= 1) cells.push({ num: prevDays - i, other: true });
    for (let day = 1; day <= daysInMonth; day += 1) cells.push({ num: day, other: false, key: `${year}-${pad(month)}-${pad(day)}` });
    let tail = 1;
    while (cells.length % 7) cells.push({ num: tail++, other: true });

    const grid = $('[data-cal-grid]', page);
    if (grid) {
      grid.innerHTML = cells.map((cell) => {
        if (cell.other) return `<div class="cal-cell other"><span class="cal-num">${cell.num}</span></div>`;
        const list = (byDay.get(cell.key) || []).slice().sort((a, b) => parse(a.start_time) - parse(b.start_time));
        const shown = list.slice(0, 3);
        const chips = shown.map((event) => {
          const tone = CAL_TONES[event.event_type] || 'blue';
          const label = typeOf(event.event_type).label;
          const time = clock(parse(event.start_time));
          const title = `${time} · ${event.company || '未命名'} · ${label}`;
          return `<span class="cal-chip ${tone} event-pill" title="${esc(title)}">${esc(event.company || '未命名')}</span>`;
        }).join('');
        const more = list.length - shown.length;
        const cls = ['cal-cell', cell.key === today ? 'today' : '', cell.key === state.calSelected ? 'selected' : ''].filter(Boolean).join(' ');
        return `<div class="${cls} day-cell" data-cal-day="${cell.key}"><span class="cal-num">${cell.num}</span>${list.length ? `<small class="day-total">${list.length} 项</small>` : ''}<div class="cal-chips">${chips}${more > 0 ? `<span class="cal-more">+${more} 更多</span>` : ''}</div></div>`;
      }).join('');
    }

    const monthCount = [...byDay.entries()].filter(([key]) => key.startsWith(`${year}-${pad(month)}`)).reduce((sum, [, list]) => sum + list.length, 0);
    const todayCount = (byDay.get(today) || []).length;
    const title = $('[data-cal-title]', page);
    if (title) title.textContent = `${year} 年 ${month} 月`;
    const summary = $('[data-cal-summary]', page);
    if (summary) summary.textContent = `本月 ${monthCount} 项安排`;
    const foot = $('[data-cal-foot]', page);
    if (foot) foot.textContent = `今天 ${todayCount} 项 · 本月 ${monthCount} 项`;

    const undated = state.events.filter((event) => !parse(event.start_time) && !event.time_verified).length;
    const undatedTab = $('[data-schedule-undated] span', page);
    if (undatedTab) undatedTab.textContent = String(undated);
  }

  /** 点日期：高亮并把当天安排开在弹层里（和 web 端的天面板一致）。 */
  function renderCalendarDay(key) {
    const page = $('#page-calendar');
    if (!page) return;
    state.calSelected = key;
    $$('.cal-cell[data-cal-day]', page).forEach((cell) => cell.classList.toggle('selected', cell.dataset.calDay === key));
    const list = (state.calendarByDay.get(key) || []).slice().sort((a, b) => parse(a.start_time) - parse(b.start_time));
    const title = $('#agenda-title', page);
    if (title) {
      const date = parse(`${key}T00:00:00`);
      title.textContent = `${fullDay(date)} · ${WEEKDAYS[date.getDay()]}${key === dayKey(new Date()) ? ' · 今天' : ''}`;
    }
    const count = $('#agenda-count', page);
    if (count) count.textContent = list.length ? `${list.length} 项安排` : '这一天没有安排';
    const body = $('#agenda-body', page);
    if (body) body.innerHTML = list.length ? list.map(agendaItem).join('') : emptyState('这一天还没有安排');
    const dialog = $('#cal-day-dialog', page);
    if (dialog && !dialog.open) dialog.showModal();
  }

  /** 只重取公司列表：加/删别名后不必把整页数据搬一遍。 */
  async function refreshCompanyList() {
    const result = await api('/companies');
    if (result.ok && Array.isArray(result.data)) state.companies = result.data;
    return result.ok;
  }

  function renderCompanies() {
    const page = $('#page-companies');
    if (!page) return;
    // 页头两个真入口：手动补档案，以及读取层算出来的疑似重复组（原型那个按钮只是演示 toast）
    const headActions = $('.app-page-head .app-actions', page);
    if (headActions && headActions.dataset.liveCompanyActions !== '1') {
      headActions.dataset.liveCompanyActions = '1';
      headActions.innerHTML = `${btn(icon('merge', 13) + '<span>融合重复公司</span>', 'small ghost', 'data-live-company-merge-pick')}${btn(icon('plus', 13) + '<span>添加公司</span>', 'small primary', 'data-live-company-add')}`;
    }
    const counterBar = $('.tabs', page);
    let archiveButton = $('[data-archive-tab]', page);
    if (counterBar && !archiveButton) {
      archiveButton = document.createElement('button');
      archiveButton.className = 'btn small ghost';
      archiveButton.dataset.archiveTab = '1';
      archiveButton.onclick = () => { state.archivedOnly = !state.archivedOnly; state.companyPage = 0; renderCompanies(); };
      counterBar.append(archiveButton);
    }
    if (archiveButton) archiveButton.textContent = state.archivedOnly ? '返回跟进中' : '已归档 ' + state.companies.filter(c => c.archived).length;
    const companies = state.companies.filter(c => !!c.archived === !!state.archivedOnly);
    const byCompany = new Map();
    for (const event of state.events) {
      if (!event.company_id) continue;
      if (!byCompany.has(event.company_id)) byCompany.set(event.company_id, []);
      byCompany.get(event.company_id).push(event);
    }
    const stageLabel = STAGES;
    // 列表与卡片各自记关键字：左边搜什么不影响卡片视图，反之亦然
    const listKeyword = state.companyKeyword.trim().toLowerCase();
    const visible = listKeyword ? companies.filter((company) => (company.name || '').toLowerCase().includes(listKeyword)) : companies;
    const cardKeyword = state.companyCardKeyword.trim().toLowerCase();
    const cardVisible = cardKeyword ? companies.filter((company) => (company.name || '').toLowerCase().includes(cardKeyword)) : companies;

    const list = $('.company-list', page);
    if (list) {
      $$('.company-item, .archive-group, [data-live-scroll]', list).forEach((node) => node.remove());
      let scroller = list.querySelector('[data-live-scroll="companies"]');
      if (!scroller) {
        scroller = document.createElement('div');
        scroller.className = 'live-scroll side';
        scroller.dataset.liveScroll = 'companies';
        list.append(scroller);
      }
      scroller.innerHTML = visible.length ? visible.map((company) => {
        const count = (byCompany.get(company.id) || []).length;
        const stage = stageLabel[company.latest_stage] || company.latest_stage || '跟进中';
        return `<button class="company-item" draggable="true" data-live-company="${esc(company.id)}" data-live-company-drag="${esc(company.id)}" data-live-company-drop="${esc(company.id)}" title="拖到另一家公司上可以融合"><span class="company-logo">${esc([...(company.name || '?')][0])}</span><span><h4>${esc(company.name)}</h4><p>${esc(stage)} · ${count} 条日程</p></span><span class="merge-label">松手并入</span></button>`;
      }).join('') : emptyState('没有匹配的公司');
    }

    const grid = $('.company-grid', page);
    if (grid) {
      const info = paginate(cardVisible, state.companyPage, COMPANY_PAGE_SIZE);
      state.companyPage = info.page;
      grid.innerHTML = info.rows.map((company) => {
        const events = (byCompany.get(company.id) || []).slice().sort((a, b) => (parse(b.start_time) || 0) - (parse(a.start_time) || 0));
        const latest = events[0];
        const stage = stageLabel[company.latest_stage] || company.latest_stage || '跟进中';
        const next = latest && parse(latest.start_time) ? `${monthDay(parse(latest.start_time))} ${clock(parse(latest.start_time))} · ${typeOf(latest.event_type).label}` : '暂无日程';
        return `<article class="card company-card" draggable="true" data-live-company-drag="${esc(company.id)}" data-live-company-drop="${esc(company.id)}"><span class="merge-label">松手并入这家</span><div class="company-card-head"><span class="company-logo">${esc([...(company.name || '?')][0])}</span><div class="row-main"><h3>${esc(company.name)}</h3><p>${events.length} 条日程</p></div>${tag(stage, 'blue')}</div><div class="company-card-meta"><span>最近一步 <strong>${esc(next)}</strong></span></div><div class="company-card-foot">${btn('查看流程', 'small', `data-live-company="${esc(company.id)}"`)}</div></article>`;
      }).join('') || emptyState('没有匹配的公司');
      let tip = page.querySelector('[data-live-merge-tip]');
      if (!tip) {
        tip = document.createElement('p');
        tip.className = 'merge-tip';
        tip.dataset.liveMergeTip = '1';
        grid.insertAdjacentElement('beforebegin', tip);
      }
      tip.innerHTML = `${icon('merge', 12)}<span>把一张公司卡片拖到另一张上就能融合；按名称挑一组重复公司，用页头的「融合重复公司」。</span>`;
      let pager = page.querySelector('[data-live-pager-host="companies"]');
      if (!pager) {
        pager = document.createElement('div');
        pager.dataset.livePagerHost = 'companies';
        grid.insertAdjacentElement('afterend', pager);
      }
      pager.innerHTML = pagerHtml('companies', info, '家');
    }

    const counter = $('.tabs .filter-count', page);
    if (counter) counter.textContent = `${state.companies.length} 家公司 · ${state.events.length} 条日程`;
    const first = visible.find((company) => (byCompany.get(company.id) || []).length) || visible[0];
    if (first) renderCompanyDetail(first.id);
    else {
      const detail = $('.company-layout > section.card', page);
      if (detail) detail.innerHTML = emptyState('当前没有公司');
    }
  }

  function companyRoles(company) {
    const groups = new Map();
    function group(position, batch) {
      const role = String(position || '').trim();
      const period = String(batch || '').trim();
      const key = JSON.stringify([role, period]);
      if (!groups.has(key)) groups.set(key, { role, period, marks: [], mail: false });
      return groups.get(key);
    }
    for (const mark of company.marks || []) group(mark.role, mark.batch).marks.push(mark);
    for (const item of company.positions || []) group(item.position, item.batch).mail = true;
    return [...groups.values()];
  }

  function roleSources(role) {
    const rows = role.marks.map(mark => {
      const source = mark.source === 'sma' ? '校招库' : mark.source === 'wechat:legacy' ? 'WorkBuddy'
        : state.recruit.sources.find(s => s.id === mark.source)?.name || '微信群';
      return `<div><span>本人投递 · ${esc(mark.marked_at.slice(0,10))} · ${esc(source)} · ${esc(mark.title)}</span>
        <button class="link-button" data-company-unlink="${mark.id}" data-owner="${mark.company_id}">解除关联</button></div>`;
    });
    if (role.mail) rows.push('<div>来源 · 收件箱邮件</div>');
    return rows.join('');
  }

  async function renderCompanyDetail(companyId) {
    const page = $('#page-companies');
    const detail = page && $('.company-layout > section.card', page);
    if (!detail) return;
    const token = state.companyDetailToken = (state.companyDetailToken || 0) + 1;
    const result = await api(`/companies/${encodeURIComponent(companyId)}`);
    if (!result.ok || token !== state.companyDetailToken) return;
    const company = result.data;
    const events = (company.events || []).slice().sort((a, b) => (parse(b.start_time) || 0) - (parse(a.start_time) || 0));
    const stageLabel = STAGES;
    const stage = stageLabel[company.latest_stage] || company.latest_stage || '跟进中';
    $$('.company-item', page).forEach((node) => node.classList.toggle('active', String(node.dataset.liveCompany) === String(companyId)));
    // 学习资料是另一个插件：有就显示条数并可跳过去筛选，没有就完全不出现，不反向依赖它。
    const materialCount = (materialsData().materials || []).filter((item) => String(item.company?.id) === String(company.id)).length;
    // 别名是公司档案自己的事实（邮件抽取也用），在这里看和加；学习资料只是共用这一份。
    const aliases = Array.isArray(company.aliases) ? company.aliases : [];
    const keyOf = (value) => String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
    const aliasText = aliases.length
      ? aliases.map((alias) => `<span class="company-alias">${esc(alias)}${keyOf(alias) === keyOf(company.name) ? '' : `<button type="button" class="link-button" title="删除别名" data-live-company-alias-chip-del="${esc(alias)}" data-live-company-alias-of="${esc(company.id)}">×</button>`}</span>`).join('')
      : '还没有别名，邮件里出现的其它写法会自动登记到这里';
    // 事件区吃满详情卡剩下的高度，和左栏公司列表等高；原文再长也不横着撑破
    const roles = companyRoles(company);
    const labels = roles.map(({ role, period, marks, mail }, index) => {
      const source = marks.length ? (mail ? '投递及邮件' : '本人投递') : '邮件';
      return `<button type="button" class="company-role" data-role-index="${index}" aria-pressed="false">
        ${esc(role || '岗位待补')}${period ? ' · ' + esc(period) : ''}<small>${source}</small></button>`;
    }).join('');
    detail.dataset.liveCompanyDrop = String(company.id);
    detail.innerHTML = `
      <header class="company-detail-head"><div class="company-identity"><div class="company-name-row"><h2>${esc(company.name)}</h2></div><p>${events.length} 条日程 · 最近阶段 ${esc(stage)}${materialCount ? ` · 资料 ${materialCount} 篇` : ''}</p></div><div class="app-actions">${materialCount ? btn(`相关资料 ${materialCount}`, 'small ghost', `data-live-company-materials="${esc(company.id)}"`) : ''}${btn(icon('merge', 13) + '<span>融合</span>', 'small ghost', `data-live-company-merge="${esc(company.id)}" title="把名称重复的公司融合进这家"`)}${tag(stage, 'blue')}</div></header>
      <div class="company-role-bar">
        <div class="company-roles" role="group" aria-label="选择岗位查看来源">${labels}</div>
        ${btn(state.archivedOnly ? '恢复跟进' : '归档公司', 'small ghost', `data-company-archive="${company.id}"`)}
      </div>
      <div class="company-role-sources" hidden></div>
      <div class="company-note"><b>备注</b><span class="company-note-text${company.notes ? '' : ' empty'}">${esc(company.notes || '还没有备注，点右侧「编辑」补一条')}</span><button class="link-button" data-live-company-note-edit="${esc(company.id)}">编辑</button></div>
      <div class="company-note"><b>别名</b><span class="company-note-text${aliases.length ? '' : ' empty'}">${aliasText}</span><button class="link-button" data-live-company-alias-chip-add="${esc(company.id)}">添加</button></div>
      <div class="company-events live-scroll">${events.length ? events.map(companyEvent).join('') : emptyState('这家公司还没有日程')}</div>`;
    const strip = $('.company-roles', detail);
    const sources = $('.company-role-sources', detail);
    strip.addEventListener('click', event => {
      const button = event.target.closest('[data-role-index]');
      if (!button) return;
      const select = button.getAttribute('aria-pressed') !== 'true';
      strip.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-pressed', String(select));
      sources.hidden = !select;
      sources.innerHTML = select ? roleSources(roles[button.dataset.roleIndex]) : '';
    });
  }

  /** 公司档案里加别名：写的是宿主别名表，邮件抽取和学习资料同时生效。 */
  function openCompanyAliasAdd(companyId) {
    const company = state.companies.find((row) => String(row.id) === String(companyId));
    openDialog({
      title: `给「${(company && company.name) || '这家公司'}」加别名`,
      desc: '邮件里出现的另一种写法，例如简称、英文名、全称里的括号部分；之后这类邮件和面经都能直接归到它。',
      hideFooter: true,
      body: `<label class="form-field"><span>别名</span><input data-live-company-alias-new maxlength="60" placeholder="例如：蚂蚁集团、GalaSports"></label>
        <div class="app-actions" style="margin-top:10px"><span class="spacer"></span>${btn('取消', 'small ghost', 'data-live-close')}${btn('添加', 'small primary', `data-live-company-alias-new-save="${esc(companyId)}"`)}</div>`
    });
    const dialog = $('#prototype-dialog');
    const input = $('[data-live-company-alias-new]', dialog);
    const submit = () => saveCompanyAliasHost(companyId);
    input?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      void submit();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target.closest('[data-live-company-alias-new-save]')) { event.preventDefault(); void submit(); }
    }, true);
    setTimeout(() => input?.focus(), 30);
  }

  async function saveCompanyAliasHost(companyId) {
    const alias = $('[data-live-company-alias-new]')?.value.trim();
    if (!alias) { toast('先填一个别名', true); return; }
    const written = await bridge.write('company.alias.add', { id: companyId, alias });
    if (!written.ok) { toast(written.error || '别名保存失败', true); return; }
    closeDialog();
    await refreshCompanyList().catch(() => null);
    await renderCompanyDetail(companyId);
    toast('别名已添加');
  }

  async function removeCompanyAliasHost(companyId, alias) {
    const written = await bridge.write('company.alias.remove', { id: companyId, alias });
    if (!written.ok) { toast(written.error || '别名删除失败', true); return; }
    await refreshCompanyList().catch(() => null);
    await renderCompanyDetail(companyId);
    toast('别名已删除');
  }

  /** 备注就地编辑：保存走 company.update，成功后重绘详情，不弹第二层窗口。 */
  async function editCompanyNote(companyId) {
    const page = $('#page-companies');
    const row = page && $('.company-note', page);
    if (!row) return;
    const result = await api(`/companies/${encodeURIComponent(companyId)}`);
    if (!result.ok) { toast(result.error || '读取备注失败', true); return; }
    row.classList.add('editing');
    row.innerHTML = `<b>备注</b><div class="company-note-edit"><textarea data-live-company-note-input rows="3" maxlength="500" placeholder="记下投的岗位、内推人、进度…">${esc(result.data.notes || '')}</textarea><div class="app-actions"><span class="filter-count">最多 500 字</span><span class="spacer"></span><button class="btn small ghost" data-live-company-note-cancel="${esc(companyId)}">取消</button><button class="btn small primary" data-live-company-note-save="${esc(companyId)}">保存</button></div></div>`;
    const input = $('[data-live-company-note-input]', row);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  async function saveCompanyNote(companyId) {
    const page = $('#page-companies');
    const input = page && $('[data-live-company-note-input]', page);
    const button = page && $('[data-live-company-note-save]', page);
    if (!input || !button) return;
    button.disabled = true;
    const written = await bridge.write('company.update', { id: companyId, notes: input.value });
    if (!written.ok) { button.disabled = false; toast(written.error || '备注保存失败', true); return; }
    await renderCompanyDetail(companyId);
    toast('备注已保存');
  }

  /** 手动补档案：新公司名同时登记成别名，后面邮件里出现同一个名字能直接认过来。 */
  function openCompanyCreateDialog() {
    const DEFAULT_HINT = '输入名称时就会比对公司档案和别名表；重名会拦下，名称相近会先提醒。';
    openDialog({
      title: '手动添加公司',
      desc: '给还没进过邮件的公司建一份档案：名称会同时登记成别名，之后同类邮件能归到这里。',
      hideFooter: true,
      body: `
        <label class="form-field"><span>公司名称</span><input data-live-company-new-name maxlength="60" placeholder="写营业执照或招聘公告上的全名"></label>
        <label class="form-field"><span>备注（可选）</span><textarea data-live-company-new-notes rows="3" placeholder="投的岗位、内推人、投递渠道……"></textarea></label>
        <p class="merge-summary" data-live-company-new-hint>${DEFAULT_HINT}</p>
        <div class="app-actions merge-actions"><span class="filter-count">手动添加同样参与重复检测</span><span class="spacer"></span><button class="btn small ghost" data-live-company-new-cancel>取消</button><button class="btn small primary" data-live-company-new-save>添加</button></div>`
    });
    const dialog = $('#prototype-dialog');
    const nameInput = $('[data-live-company-new-name]', dialog);
    const notesInput = $('[data-live-company-new-notes]', dialog);
    const hint = $('[data-live-company-new-hint]', dialog);
    const save = $('[data-live-company-new-save]', dialog);
    const paintHint = (message, tone = '') => {
      hint.textContent = message;
      hint.classList.toggle('warn', tone === 'warn');
      hint.classList.toggle('error', tone === 'error');
    };
    // 名称一边输一边查：已有公司名、归一化后的名字、别名表，命中就当场说清楚
    let checkTimer = null;
    let checkSeq = 0;
    let blocked = false;
    async function checkName() {
      const name = nameInput.value.trim();
      const seq = ++checkSeq;
      if (!name) { blocked = false; save.disabled = false; paintHint(DEFAULT_HINT); return; }
      const result = await api(`/companies-merge/name-check?name=${encodeURIComponent(name)}`);
      if (seq !== checkSeq) return;
      if (!result.ok) { blocked = false; save.disabled = false; paintHint(DEFAULT_HINT); return; }
      const data = result.data;
      if (data.exact) {
        blocked = true;
        paintHint(`已经有「${data.exact.name}」这家公司，直接打开它或去融合。`, 'error');
      } else if (data.alias) {
        blocked = true;
        paintHint(`「${data.name}」已登记为「${data.alias.name}」的别名，先融合这两家。`, 'error');
      } else if (data.sameKey) {
        blocked = true;
        paintHint(`已有名称基本相同的「${data.sameKey.name}」，先去融合，别建第二份档案。`, 'error');
      } else if (data.similar.length) {
        blocked = false;
        paintHint(`和已有「${data.similar.map((row) => row.name).join('」「')}」名称相近；仍要单独建的话，添加后会出现在「融合重复公司」里，可再合并。`, 'warn');
      } else {
        blocked = false;
        paintHint(DEFAULT_HINT);
      }
      save.disabled = blocked;
    }
    const onInput = () => {
      blocked = false;
      save.disabled = false;
      clearTimeout(checkTimer);
      checkTimer = setTimeout(() => { void checkName(); }, 220);
    };
    const cleanup = () => {
      clearTimeout(checkTimer);
      dialog.removeEventListener('click', onClick, true);
      nameInput.removeEventListener('keydown', onKeydown);
      nameInput.removeEventListener('input', onInput);
    };
    async function submit() {
      const name = nameInput.value.trim();
      if (!name) { paintHint('先写公司名称。', 'error'); nameInput.focus(); return; }
      if (blocked || save.disabled) return;
      save.disabled = true;
      const written = await bridge.write('company.create', { name, notes: notesInput.value.trim() });
      if (!written.ok) { save.disabled = false; paintHint(written.error || '添加失败', 'error'); return; }
      cleanup();
      closeDialog();
      await refreshPluginViews();
      // 新公司可能被列表关键字挡住；没有首次联系时间的公司排在最后，翻到最后一页再滚到它
      state.companyKeyword = '';
      state.companyCardKeyword = '';
      $$('#page-companies .company-search input').forEach((input) => { input.value = ''; });
      state.companyPage = Math.max(1, Math.ceil(state.companies.length / COMPANY_PAGE_SIZE));
      renderCompanies();
      await renderCompanyDetail(written.data.id);
      const page = $('#page-companies');
      $('.company-item.active', page)?.scrollIntoView({ block: 'nearest' });
      $(`.company-card[data-live-company-drop="${written.data.id}"]`, page)?.scrollIntoView({ block: 'nearest' });
      toast(`已添加「${written.data.name}」`);
    }
    function onKeydown(event) {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void submit();
    }
    function onClick(event) {
      if (event.target.closest('[data-live-company-new-cancel]')) { event.preventDefault(); cleanup(); closeDialog(); return; }
      if (event.target.closest('[data-live-company-new-save]')) { event.preventDefault(); void submit(); }
    }
    nameInput.addEventListener('keydown', onKeydown);
    nameInput.addEventListener('input', onInput);
    dialog.addEventListener('click', onClick, true);
    dialog.addEventListener('close', cleanup, { once: true });
    setTimeout(() => nameInput.focus(), 30);
  }

  /* ------------------------------ 公司融合 ------------------------------ */

  // 重复判定、名称相近候选都由读取层按同一套归一化算好，这里只负责展示和确认
  const companyStatsText = (stats) => `${stats.events} 条日程 · ${stats.messages} 封邮件 · ${stats.applications} 个岗位流程${stats.aliases.length ? ` · ${stats.aliases.length} 个别名` : ''}`;
  const companyEventCount = (id) => state.events.filter((event) => String(event.company_id) === String(id)).length;

  /**
   * 融合确认弹窗：传任意几家进来，读取层会把它们所在的重复组整个展开，
   * 三家里哪几家算重复可以在这里一次勾清楚，再决定保留哪一份档案。
   * back 存在时提供「返回上一页」，Esc 也走返回而不是直接关掉弹窗。
   */
  async function openCompanyMergeDialog(ids, { back = null, keep = null } = {}) {
    const list = (Array.isArray(ids) ? ids : [ids]).filter((value) => value !== null && value !== undefined && value !== '').join(',');
    if (!list) return;
    const query = `/companies-merge/group?ids=${encodeURIComponent(list)}${keep ? `&keep=${encodeURIComponent(keep)}` : ''}`;
    const result = await api(query);
    if (!result.ok) { toast(result.error || '读取公司信息失败', true); return; }
    const members = Array.isArray(result.data.members) ? result.data.members : [];
    const suggested = !!result.data.suggested;
    let keepId = String(result.data.keepId || '');
    const keepMember = () => members.find((member) => String(member.id) === keepId) || null;
    const otherName = members.find((member) => String(member.id) !== keepId)?.name || '';
    openDialog({
      title: suggested ? '这几家可能是同一家' : `把「${otherName}」并入「${keepMember() ? keepMember().name : ''}」？`,
      desc: suggested
        ? '同一个重复组一起列出来：勾上要并进来的公司，点一行右侧的「保留」决定留下哪份档案；不勾的保持独立。'
        : '日程、邮件、岗位流程都会归到保留的公司；来源名称会登记成别名，以后同类邮件自动认到这里。',
      hideFooter: true,
      body: `
        ${back ? `<button class="btn small ghost merge-back" data-live-merge-back>${icon('back', 13)}<span>返回上一页</span></button>` : ''}
        <div class="merge-members">${members.map((member) => `
          <div class="merge-member" data-live-merge-row="${esc(member.id)}">
            <input type="checkbox" data-live-merge-in="${esc(member.id)}" checked aria-label="并入融合">
            <span class="company-logo">${esc([...(member.name || '?')][0])}</span>
            <span class="merge-member-main"><strong>${esc(member.name)}</strong><small>${esc(companyStatsText(member))}</small></span>
            <label class="merge-member-keep"><input type="radio" name="merge-keep" data-live-merge-keep="${esc(member.id)}"><span>保留</span></label>
          </div>`).join('')}</div>
        <p class="merge-summary" data-live-merge-summary></p>
        <label class="form-field"><span>融合后的公司名称</span><input data-live-merge-name value=""><small>默认用保留档案的名字；改名后所有日程的显示名一起改。</small></label>
        <div class="app-actions merge-actions"><span class="filter-count">融合后可以立即撤销</span><span class="spacer"></span><button class="btn small ghost" data-live-merge-cancel>取消</button><button class="btn small primary" data-live-merge-confirm>融合</button></div>`
    });
    const dialog = $('#prototype-dialog');
    const nameInput = $('[data-live-merge-name]', dialog);
    let nameTouched = false;
    const includedIds = () => $$('[data-live-merge-in]', dialog).filter((node) => node.checked).map((node) => String(node.dataset.liveMergeIn));
    function refresh() {
      const included = includedIds();
      if (!included.includes(keepId)) keepId = included[0] || '';
      $$('[data-live-merge-row]', dialog).forEach((row) => {
        const id = String(row.dataset.liveMergeRow);
        const active = included.includes(id);
        row.classList.toggle('excluded', !active);
        row.classList.toggle('keep', id === keepId && active);
        const radio = $('[data-live-merge-keep]', row);
        if (radio) { radio.disabled = !active; radio.checked = id === keepId; }
      });
      if (!nameTouched) nameInput.value = keepMember() ? keepMember().name : '';
      const summary = $('[data-live-merge-summary]', dialog);
      if (summary) {
        summary.textContent = included.length < 2
          ? '至少勾选两家公司才能融合。'
          : `保留「${keepMember() ? keepMember().name : ''}」，另外 ${included.length - 1} 家并进来；共 ${members.filter((member) => included.includes(String(member.id))).reduce((sum, member) => sum + member.events, 0)} 条日程。`;
      }
      const confirm = $('[data-live-merge-confirm]', dialog);
      if (confirm) confirm.disabled = included.length < 2 || !keepId;
    }
    refresh();

    const onInput = () => { nameTouched = true; };
    nameInput.addEventListener('input', onInput);
    const onChange = (event) => {
      if (!event.target.closest('[data-live-merge-in],[data-live-merge-keep]')) return;
      if (event.target.closest('[data-live-merge-keep]')) keepId = String(event.target.dataset.liveMergeKeep);
      refresh();
    };
    const cleanup = () => {
      dialog.removeEventListener('click', onClick, true);
      dialog.removeEventListener('change', onChange);
      dialog.removeEventListener('cancel', onCancel);
      nameInput.removeEventListener('input', onInput);
    };
    async function onClick(event) {
      if (event.target.closest('[data-live-merge-back]')) {
        event.preventDefault();
        if (!back) return;
        cleanup();
        back();
        return;
      }
      if (event.target.closest('[data-live-merge-cancel]')) { event.preventDefault(); cleanup(); closeDialog(); return; }
      // 点行里的名称/图标也能勾选，省得非要戳那个小方块
      const row = event.target.closest('[data-live-merge-row]');
      if (row && !event.target.closest('input,label')) {
        event.preventDefault();
        const box = $('[data-live-merge-in]', row);
        if (box) { box.checked = !box.checked; refresh(); }
        return;
      }
      if (!event.target.closest('[data-live-merge-confirm]')) return;
      event.preventDefault();
      const included = includedIds();
      if (included.length < 2 || !keepId) return;
      const button = $('[data-live-merge-confirm]', dialog);
      button.disabled = true;
      const written = await bridge.write('company.merge', {
        sourceIds: included.filter((id) => id !== keepId),
        targetId: Number(keepId),
        name: nameInput.value.trim()
      });
      cleanup();
      if (!written.ok) { button.disabled = false; refresh(); toast(written.error || '融合失败', true); return; }
      closeDialog();
      await refreshPluginViews();
      openCompanyMergeResult(written.data);
    }
    // 有上一页时 Esc 退回上一页，不把整条链路关掉
    function onCancel(event) {
      if (!back) return;
      event.preventDefault();
      cleanup();
      back();
    }
    dialog.addEventListener('click', onClick, true);
    dialog.addEventListener('change', onChange);
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', cleanup, { once: true });
  }

  function openCompanyMergeResult(data) {
    openDialog({
      title: '已融合',
      desc: '',
      hideFooter: true,
      body: `<div class="dialog-notice">${esc(data.merged.join('、'))} 已并入「${esc(data.name)}」，迁移 ${data.events} 条日程、${data.messages} 封邮件。来源名称已登记为别名，以后同类邮件会自动归到这里。</div>
        <div class="app-actions merge-actions"><button class="btn small ghost" data-live-merge-undo="${esc(data.mergeId)}">${icon('undo', 13)}<span>撤销这次融合</span></button><span class="spacer"></span><button class="btn small primary" data-live-merge-done>完成</button></div>`
    });
  }

  /** 详情页「融合」：先挑一家要并进来的公司，再进确认弹窗。 */
  function openCompanyMergePicker(targetId) {
    const target = state.companies.find((company) => String(company.id) === String(targetId));
    if (!target) return;
    const others = state.companies.filter((company) => String(company.id) !== String(target.id));
    openDialog({
      title: `把哪家公司融合进「${target.name}」？`,
      desc: '选一家名称重复的公司并进来；也可以切到卡片视图，直接把那张卡拖到目标卡片上。',
      hideFooter: true,
      body: `<label class="form-field"><span>搜索公司</span><input data-live-merge-search placeholder="输入公司名筛选"></label>
        <div class="merge-pick-list" data-live-merge-list>${others.map((company) => `<button class="merge-pick" data-live-merge-pick="${esc(company.id)}"><span class="company-logo">${esc([...(company.name || '?')][0])}</span><span>${esc(company.name)}</span><span class="filter-count">${companyEventCount(company.id)} 条日程</span></button>`).join('')}</div>`
    });
    const dialog = $('#prototype-dialog');
    const search = $('[data-live-merge-search]', dialog);
    const onInput = () => {
      const keyword = search.value.trim().toLowerCase();
      $$('[data-live-merge-pick]', dialog).forEach((node) => { node.hidden = !!keyword && !node.textContent.toLowerCase().includes(keyword); });
    };
    search.addEventListener('input', onInput);
    const cleanup = () => {
      search.removeEventListener('input', onInput);
      dialog.removeEventListener('click', onClick, true);
    };
    function onClick(event) {
      const pick = event.target.closest('[data-live-merge-pick]');
      if (!pick) return;
      event.preventDefault();
      cleanup();
      void openCompanyMergeDialog([pick.dataset.liveMergePick, target.id], { back: () => openCompanyMergePicker(target.id), keep: target.id });
    }
    dialog.addEventListener('click', onClick, true);
    dialog.addEventListener('close', cleanup, { once: true });
  }

  /** 疑似重复：读取层按归一化名称自动分组，这里只负责展示；点「预览合并」进确认弹窗。 */
  async function openCompanyMergeSuggestions() {
    const result = await api('/companies-merge/duplicates');
    if (!result.ok) { toast(result.error || '读取公司档案失败', true); return; }
    const groups = Array.isArray(result.data) ? result.data : [];
    openDialog({
      title: '疑似重复的公司',
      desc: groups.length
        ? '按本地库里公司名称归一化后的包含关系自动分组，每次打开都重新算，没有写死的名单；默认以日程最多的那家作为保留方，点「预览合并」再确认。'
        : '没有发现名称互相包含的公司。也可以直接拖卡片，或用详情页的「融合」按钮手动选。',
      hideFooter: true,
      body: groups.length ? `<div class="merge-groups">${groups.slice(0, 8).map((group) => `<div class="merge-group"><div class="merge-group-head"><span class="merge-role">保留</span><strong>${esc(group.keep.name)}</strong><span class="filter-count">${group.keep.events} 条日程 · 另 ${group.others.length} 家</span>${btn('预览合并', 'small', `data-live-merge-group="${esc(group.keep.id)}"`)}</div><p class="merge-group-rest">${group.others.map((company) => esc(company.name)).join(' · ')}</p></div>`).join('')}</div>${groups.length > 8 ? '<p class="filter-count" style="margin-top:8px">只列出日程最多的 8 组，其余可以直接拖拽融合。</p>' : ''}` : ''
    });
  }

  function sourceSummaryText(source) {
    if (!source) return '';
    const bits = [`${Number(source.count || 0).toLocaleString('en-US')} 条`];
    if (recruitIsGroup(source) && Number(source.message_count) > 0) bits.push(`缓存消息 ${Number(source.message_count)} 条`);
    if (source.pending_count) bits.push(`待处理 ${source.pending_count}`);
    if (source.schedule && recruitIsGroup(source)) bits.push(`每 ${source.schedule} 自动同步`);
    const last = parse(source.last_sync_at);
    if (last) bits.push(`上次同步 ${monthDay(last)} ${clock(last)}`);
    const job = state.plugins?.recruitment?.data?.wechat?.job;
    if (job && job.status === 'running' && job.source_id === source.id) {
      bits.push(job.stage === 'fetching' ? `同步中 · 已拉取 ${job.pulled || 0} 条` : '同步中 · 抽取中');
    }
    return bits.join(' · ');
  }

  /** 页签按来源画：微信群来源在前（历史导入 → 各群），校招库固定放最后；底部操作按钮跟着当前来源类型变。 */
  function renderRecruitTabs() {
    const sources = state.recruit.sources
      .filter((item) => item.enabled || item.id === state.recruit.sourceId)
      .sort((a, b) => Number(recruitIsSma(a)) - Number(recruitIsSma(b)));
    const tabs = sources.map((item) => `<button class="tab${item.id === state.recruit.sourceId ? ' active' : ''}" data-recruit-source="${esc(item.id)}">${esc(item.id === 'wechat:legacy' ? 'WorkBuddy · 历史导入' : item.name)} <span>${Number(item.count || 0).toLocaleString('en-US')}</span></button>`).join('');
    const active = recruitSource();
    const actions = [];
    if (active?.id === 'wechat:legacy' || (recruitIsGroup(active) && sources.some(item => item.id === 'wechat:legacy'))) {
      actions.push('<button class="btn small" data-compare-source>比对提取结果</button>');
    }
    if (active && ['wechat:legacy', 'sma'].includes(active.id)) {
      actions.push(`<button class="btn small" data-import-source="${active.id}">导入 JSON</button>`);
    }
    if (recruitIsGroup(active)) {
      actions.push('<button class="btn small" data-group-settings>管理群</button>');
      actions.push(`<button class="btn small" data-live-recruit-messages="${esc(active.id)}">聊天记录</button>`);
      actions.push(`<button class="btn small" data-live-recruit-sync="${esc(active.id)}">同步此群</button>`);
    }
    if (active && active.adapter === 'sma') actions.push('<button class="btn small" data-live-recruit-sma-sync>同步校招库</button>');
    if (active && active.id !== 'sma' && Number(active.confirm_count) > 0) actions.push(`<button class="btn small" data-live-recruit-pending="${esc(active.id)}">待确认 ${Number(active.confirm_count)}</button>`);
    actions.push('<button class="btn small ghost" data-live-recruit-add>＋ 添加微信群</button>');
    return `<div class="recruit-sources">${tabs}</div><div class="recruit-tools"><span class="filter-count">${esc(sourceSummaryText(active))}</span><div class="app-actions">${actions.join('')}</div></div>`;
  }

  const opportunity = id => state.recruit.data?.rows?.find(item => String(item.id) === String(id));
  function statusPicker(kind, row) {
    const status = row.status || 'pending';
    return `<select class="opportunity-status" data-state="${esc(status)}" aria-label="${esc(row.company)}跟进状态"
      data-status-kind="${kind}" data-status-id="${esc(row.id)}" data-live-${kind}-status="${esc(row.id)}">
      ${optionsOf(POSTING_STATUS_CHOICES, status, value => POSTING_STATUS[value][0])}</select>`;
  }

  function prepareTask(label, name, kind, id) {
    return pluginEnabled('action-workbench') ? btn(label, 'small ghost', `data-origin-kind="${kind}" data-origin-id="${esc(id)}" data-prepare-task="${esc(name)}"`) : '';
  }

  function roleAction(row) {
    if (row.status !== 'applied' || !pluginEnabled('mail-workflow')) return '';
    return `<div class="app-actions" style="margin-bottom:12px">
      ${tag('已投递', 'green')}<span class="spacer"></span>
      <button class="btn small" data-fill-role>补岗位</button><button class="btn small ghost" data-undo-apply>撤销上次投递操作</button>
    </div>`;
  }

  function bindRoleAction(kind, row) {
    const button = $('#dialog-body [data-fill-role]');
    if (button) button.onclick = () => openFeedback(kind, row);
    const undo = $('#dialog-body [data-undo-apply]');
    if (undo) undo.onclick = async () => {
      if (!confirm('撤销这次状态和档案变更？本次新建且未被使用的公司会一并移除。')) return;
      undo.disabled = true;
      const result = await bridge.write('application.undo', { kind, id: row.id });
      if (!result.ok) { undo.disabled = false; toast(result.error, true); return; }
      closeDialog();
      await reloadRecruitment();
      await refreshCompanyList();
      renderCompanies();
      toast('已撤销上次投递操作');
    };
  }

  let pendingReturn = null;
  function showReturn() {
    const pending = pendingReturn;
    if (!pending || !document.hasFocus() || document.querySelector('dialog[open]')) return;
    pendingReturn = null;
    openFeedback(pending.kind, pending.row);
  }
  window.addEventListener('focus', () => setTimeout(showReturn, 150));
  document.addEventListener('close', () => setTimeout(showReturn, 150), true);

  async function saveStatus(kind, row, status, button) {
    button.disabled = true;
    try {
      const result = await bridge.write(kind === 'sma' ? 'smaPosting.status' : 'posting.status', { id: row.id, status });
      if (!result.ok) throw new Error(result.error || '状态保存失败');
      await reloadRecruitment();
      toast('已标记为「' + POSTING_STATUS[status][0] + '」');
      return true;
    } catch (error) {
      toast(error.message, true);
      return false;
    } finally { button.disabled = false; }
  }

  function openFeedback(kind, row) {
    const enabled = pluginEnabled('mail-workflow');
    const roles = String(row.positions || row.position || '').split(/[,，、；;]/).map(v => v.trim()).filter(Boolean);
    openDialog({
      title: row.status === 'applied' ? '补充投递信息' : '这次投递了吗？',
      desc: [row.company, row.batch, row.location].filter(Boolean).join('  ·  '),
      hideFooter: true,
      body: `<div class="application-feedback">
        ${enabled ? `<label class="form-field"><span>公司名称</span><input data-apply-company maxlength="60" value="${esc(row.company || '')}"></label>
          <label class="form-field"><span>实际投递岗位（选填）</span><input data-apply-role maxlength="120" list="role-options" placeholder="可直接输入多个岗位，用顿号分隔"></label>
          <datalist id="role-options">${roles.map(value => `<option value="${esc(value)}"></option>`).join('')}</datalist>
          <label><input type="checkbox" data-apply-file checked> 同时建档或使用同名档案，填写的岗位追加到备注</label>` : '公司档案已停用，仅更新机会状态。'}
        <div role="alert"></div>
        <div class="app-actions"><button class="btn ghost" data-close>暂不修改</button><button class="btn primary" data-save-apply>${row.status === 'applied' ? '保存' : '确认已投递'}</button></div>
      </div>`
    });
    const box = $('.application-feedback');
    const file = $('[data-apply-file]', box);
    if (file) file.onchange = () => {
      for (const input of $$('input:not([type=checkbox])', box)) input.disabled = !file.checked;
    };
    const save = $('[data-save-apply]', box);
    save.onclick = async () => {
      const name = $('[data-apply-company]', box)?.value.trim();
      const role = $('[data-apply-role]', box)?.value.trim();
      const archive = file?.checked;
      const report = $('[role=alert]', box);
      save.disabled = true;
      try {
        let existing;
        if (archive) {
          if (!name) throw new Error('请填公司名称，或取消同时建档');
          const check = await api('/companies-merge/name-check?name=' + encodeURIComponent(name));
          if (!check.ok) throw new Error(check.error);
          const { exact, sameKey, alias } = check.data;
          existing = exact || sameKey;
          if (alias && alias.company_id !== existing?.id) throw new Error('这是「' + alias.name + '」的别名，请核对并填写档案全称');
        }
        const status = await bridge.write('application.save', { kind, id: row.id, archive, companyId: existing?.id, name, role });
        if (!status.ok) throw new Error(status.error);
        await reloadRecruitment();
        if (archive) { await refreshCompanyList(); renderCompanies(); }
        if (box.isConnected) closeDialog();
        toast(archive ? '已投递 · 已记入' + name : '已标记为已投递');
      } catch (error) {
        report.textContent = error.message;
        if (!box.isConnected) toast(error.message, true);
      } finally { save.disabled = false; }
    };
  }

  function compareSources() {
    const groups = state.recruit.sources.filter(recruitIsGroup);
    openDialog({ title: '比对提取结果', desc: 'WorkBuddy 历史导入与客户端群提取 · 只读核对',
      body: groups.length ? `<select aria-label="选择对照群" data-compare-group>${groups.map(group =>
        `<option value="${esc(group.id)}" ${group.id === state.recruit.sourceId ? 'selected' : ''}>${esc(group.name)}</option>`).join('')}</select>
        <div data-comparison></div>` : '接入对应微信群并同步后，可在这里核对两份结果。历史导入会继续保留。' });
    const select = $('[data-compare-group]');
    if (!select) return;
    const output = $('[data-comparison]');
    let seq = 0;
    async function show(page) {
      const token = ++seq;
      const result = await api('/recruitment/comparison?source=' + encodeURIComponent(select.value) + '&page=' + page);
      if (token !== seq) return;
      if (!result.ok) { output.textContent = result.error; return; }
      const { total, paired, changed, rows } = result.data;
      const labels = { company: '公司', position: '岗位', location: '地点', apply_url: '网申' };
      output.innerHTML = `<p>一致 ${paired - changed}　字段差异 ${changed}　未配对 ${total - paired}</p>
        <p>按唯一消息编号或相同原文摘要配对。请人工核对，两侧一致也可能有误。</p>
        <div class="compare-line"><b>WorkBuddy</b><b>客户端</b></div>
        ${rows.map(({ a, b, diff }) => `<div class="compare-line">${[a, b].map(item => item ?
          `<div>${Object.entries(labels).map(([key, label]) => `<div class="${diff.includes(key) ? 'changed' : ''}">${label}　${esc(item[key] || '—')}</div>`).join('')}</div>`
          : '<span>未找到配对记录</span>').join('')}</div>`).join('')}
        <div class="app-actions"><button class="btn" data-prev ${page <= 1 ? 'disabled' : ''}>上一页</button>${page} / ${Math.max(1, Math.ceil(total / 20))}<button class="btn" data-next ${page * 20 >= total ? 'disabled' : ''}>下一页</button></div>`;
      $('[data-prev]', output).onclick = () => show(page - 1);
      $('[data-next]', output).onclick = () => show(page + 1);
    }
    select.onchange = () => show(1);
    void show(1);
  }

  function renderRecruitPostingRow(posting) {
    const published = parse(posting.msg_time) || parse(posting.created_at);
    const wasFiltered = posting.filter_status && posting.filter_status !== 'kept';
    const confidence = Number(posting.confidence);
    const dot = Number.isFinite(confidence)
      ? `<span class="confidence-dot is-${confidence >= 0.85 ? 'green' : confidence >= 0.7 ? 'yellow' : 'red'}" title="抽取置信度 ${Math.round(confidence * 100)}%"></span>` : '';
    const session = parse(posting.info_session_time);
    return `<div class="list-row" data-live-posting-row="${esc(posting.id)}"><div class="type-square">${icon('building', 14)}</div><div class="row-main"><div class="row-title">${dot}<span>${esc(posting.company || '（无公司）')}</span><span style="font-weight:400;color:var(--muted)">${esc(posting.position || '岗位未提取')}</span>${wasFiltered ? tag(filterStatusLabel(posting.filter_status), '') : ''}</div><div class="row-meta"><span>${esc(posting.location || '地区未标注')}</span><span>${esc(DEGREE[posting.degree_min] || posting.degree_min || '学历未标注')}</span><span>${esc(posting.sender || '')}</span>${session ? `<span>宣讲 ${monthDay(session)} ${clock(session)}</span>` : ''}</div><div class="row-excerpt">${esc(snippetOf(posting))}</div></div><span class="date-cell">${published ? monthDay(published) : ''}</span><div class="row-actions">${statusPicker('posting', posting)}${posting.apply_url ? btn('网申', 'small primary', `data-live-open-url="${esc(posting.apply_url)}" data-apply-kind="posting" data-apply-id="${esc(posting.id)}"`) : ''}${btn('详情', 'small ghost', `data-live-posting="${esc(posting.id)}"`)}</div></div>`;
  }

  function renderRecruitSmaRow(row) {
    const published = parse(`${row.full_date || ''}T00:00:00`);
    const titles = String(row.positions || '').split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    const positionText = titles.slice(0, 2).join(' / ') + (titles.length > 2 ? ` 等 ${titles.length} 个岗位` : '');
    return `<div class="list-row"><div class="type-square">${icon('building', 14)}</div><div class="row-main"><div class="row-title"><span>${esc(row.company || '（无公司）')}</span><span style="font-weight:400;color:var(--muted)">${esc(positionText || '岗位未标注')}</span>${row.batch ? tag(row.batch, '') : ''}</div><div class="row-meta"><span>${esc(row.location || '城市未标注')}</span><span>${esc(row.industry || '行业未标注')}</span><span>${esc(row.nature || '')}</span></div><div class="row-excerpt">${esc(String(row.evaluation || '').slice(0, 120))}</div></div><span class="date-cell">${published ? monthDay(published) : ''}</span><div class="row-actions">${statusPicker('sma', row)}${row.app_link ? btn('网申', 'small primary', `data-live-open-url="${esc(row.app_link)}" data-apply-kind="sma" data-apply-id="${esc(row.id)}"`) : ''}${btn('详情', 'small ghost', `data-live-sma="${esc(row.id)}"`)}</div></div>`;
  }

  /** 招聘页：来源页签来自 /recruitment/sources；当前来源的筛选、排序、分页一次请求拿回（SQL 里做）。 */
  async function renderRecruitment() {
    const page = $('#page-recruitment');
    if (!page) return;
    $('.app-page-head .app-actions button', page)?.remove();
    const retry = btn('重新读取', 'small', 'data-live-refresh="recruitment"');
    const tabsBar = $('.tabs', page);
    const card = $('.app-content > .list-card', page);
    if (!state.recruit.sources.length) {
      if (tabsBar) tabsBar.innerHTML = '<span class="filter-count">还没有招聘来源</span>';
      if (card) card.innerHTML = emptyState('招聘来源还没准备好') + retry;
      ensurePagerHost(page, 'recruitment').innerHTML = '';
      return;
    }
    const sourceId = state.recruit.sourceId;
    const source = recruitSource();
    const view = recruitView(sourceId);
    if (tabsBar) {
      tabsBar.classList.add('recruit-nav');
      tabsBar.innerHTML = renderRecruitTabs();
      $('.recruit-sources .active', tabsBar)?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
    // 切换来源或连续筛选后，较早发出、较晚返回的请求结果直接丢弃
    const token = ++state.recruit.token;
    const result = await api(`/recruitment/postings?${recruitQuery(sourceId, view).toString()}`);
    if (token !== state.recruit.token || state.recruit.sourceId !== sourceId) return;
    if (!result.ok) {
      state.recruit.data = null;
      if (card) card.innerHTML = emptyState(`招聘列表读取失败：${result.error || '未知错误'}`) + retry;
      return;
    }
    const data = result.data;
    state.recruit.data = data;
    state.recruit.page = data.page;
    state.postings = data.rows; // 只保留当前页，供详情弹窗/搜索定位使用
    const sma = recruitIsSma(source);
    const facets = data.facets || {};
    const total = Number(data.total || 0);
    const libraryTotal = Number(source?.count || 0);
    const selects = $$('.filter-card select', page);
    if (sma) {
      const facetList = (list, allLabel) => [['all', allLabel], ...(list || []).map((row) => [row.v, `${row.v} ${row.n}`])];
      const batchOptions = facetList(facets.batch, `全部批次 ${libraryTotal}`);
      fillSelect(selects[0], batchOptions, batchOptions.some(([value]) => value === view.batch) ? view.batch : 'all');
      const industryOptions = facetList(facets.industry, `全部行业 ${libraryTotal}`);
      fillSelect(selects[1], industryOptions, industryOptions.some(([value]) => value === view.industry) ? view.industry : 'all');
      if (selects[2]) {
        selects[2].hidden = false;
        const locationOptions = facetList(facets.location, '全部城市');
        fillSelect(selects[2], locationOptions, locationOptions.some(([value]) => value === view.location) ? view.location : 'all');
      }
    } else {
      const sortEntries = (map) => Object.entries(map || {}).sort((a, b) => b[1] - a[1]);
      const filterOptions = [['', `全部过滤结果 ${libraryTotal}`], ...sortEntries(facets.filter).map(([value, count]) => [value, `${filterStatusLabel(value)} ${count}`])];
      fillSelect(selects[0], filterOptions, filterOptions.some(([value]) => value === view.filter) ? view.filter : '');
      const degreeOptions = [['', `全部学历 ${libraryTotal}`], ...sortEntries(facets.degree).map(([value, count]) => [value, `${DEGREE[value] || value || '未标注'} ${count}`])];
      fillSelect(selects[1], degreeOptions, degreeOptions.some(([value]) => value === view.degree) ? view.degree : '');
      if (selects[2]) {
        selects[2].hidden = false;
        const link = facets.link || { yes: 0, no: 0 };
        const linkOptions = [['', `全部链接 ${libraryTotal}`], ['yes', `有网申链接 ${link.yes || 0}`], ['no', `只有来源 ${link.no || 0}`]];
        fillSelect(selects[2], linkOptions, linkOptions.some(([value]) => value === view.link) ? view.link : '');
      }
    }
    // 「更多 / 规则」「展示设置」在原型里是示例弹窗（批次、行业、来源渠道本地库都没有），移除
    $$('[data-dialog="moreFilters"], [data-dialog="display"]', page).forEach((node) => node.remove());
    const dateTrigger = $('[data-date] span', page);
    if (dateTrigger) dateTrigger.textContent = dateLabel(view.from, view.to);
    const searchInput = $('.filter-card .search-control', page);
    if (searchInput && searchInput.value !== view.keyword) searchInput.value = view.keyword;

    const counts = facets.status || {};
    const scopedTotal = Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0);
    const chips = $$('[data-chips] .filter-chip', page);
    const labels = [`全部 ${scopedTotal}`, `待处理 ${counts.pending || 0}`, `感兴趣 ${counts.interested || 0}`, `已投递 ${counts.applied || 0}`, `已忽略 ${counts.ignored || 0}`];
    const activeIndex = RECRUIT_STATUS_ORDER.indexOf(view.status || null);
    chips.forEach((chip, index) => {
      if (labels[index]) chip.textContent = labels[index];
      chip.classList.toggle('active', index === (activeIndex < 0 ? 0 : activeIndex));
    });
    const summary = $('.section-title p', page);
    const activeFilters = [
      view.status && '状态',
      sma ? view.batch && '批次' : view.filter && '过滤结果',
      sma ? view.industry && '行业' : view.degree && '学历',
      sma ? view.location && '城市' : view.link && '网申链接',
      (view.from || view.to) && (sma ? '发布日期' : '发布时间'),
      view.keyword.trim() && '关键词'
    ].filter(Boolean);
    if (summary) summary.textContent = `共 ${total} 条${activeFilters.length ? `（已按${activeFilters.join('、')}筛选，库内共 ${libraryTotal} 条）` : ''} · 按${sma ? '发布日期' : '发布时间'}倒序 · 每页 ${data.size} 条`;

    if (!card) return;
    // 卡片内部滚动 + 分页，页面保持一屏
    card.classList.add('live-scroll');
    card.innerHTML = data.rows.length
      ? data.rows.map((row) => (sma ? renderRecruitSmaRow(row) : renderRecruitPostingRow(row))).join('')
      : emptyState(sma ? '这个条件下校招库里没有记录' : '这个条件下没有招聘记录');

    // 底部翻页条：统一用分页组件并吸在内容区底部，列表滚动时不会被推走。
    // 校招库沿用独立的 'sma' 分页 key（验收脚本与历史交互都按它定位），其余来源共用 'recruitment'。
    ensurePagerHost(page, 'recruitment').innerHTML = pagerHtml(sma ? 'sma' : 'recruitment', {
      total, page: data.page, pages: data.pages,
      from: total ? (data.page - 1) * data.size + 1 : 0, to: Math.min(data.page * data.size, total),
    }, '条', true);
  }

  /** 重新取来源列表（新增群、同步完成后计数会变），再重绘当前来源。 */
  async function reloadRecruitment() {
    const result = await api('/recruitment/sources');
    if (result.ok && Array.isArray(result.data)) {
      state.recruit.sources = result.data;
      if (!state.recruit.sources.some((item) => item.id === state.recruit.sourceId)) state.recruit.sourceId = pickRecruitSource(state.recruit.sources);
    }
    await renderRecruitment();
  }

  /* ------------------------------ 校招库与微信群接入 ------------------------------ */

  /** 校招库详情：岗位清单太长，弹窗里展开，状态可改。 */
  function openSmaDialog(id, source) {
    const data = state.recruit.data;
    const row = source || data && (data.rows || []).find((item) => String(item.id) === String(id));
    if (!row) return;
    const titles = String(row.positions || '').split(/[,，、]/).map((item) => item.trim()).filter(Boolean);
    openDialog({
      title: row.company || '校招库条目',
      desc: [row.batch, row.industry, row.nature].filter(Boolean).join(' · ') || '校招库同步记录',
      hideFooter: true,
      body: `
        ${roleAction(row)}${prepareTask('准备投递', '准备投递 · ' + row.company + ' ' + (row.batch || ''), 'sma', row.id)}
        <div class="form-grid">
          ${field('发布日期', row.full_date || '未标注')}
          ${field('城市', row.location || '未标注')}
          ${field('企业性质', row.nature || '未标注')}
          ${field('招聘批次', row.batch || '未标注')}
        </div>
        <div class="reading-preview" style="padding:0;margin-top:12px">
          <h3>岗位（${titles.length}）</h3>
          <p>${esc(titles.join('、') || '未标注')}</p>
          <h3>企业简介</h3>
          <p>${esc(row.evaluation || '（无）')}</p>
        </div>
        <div class="app-actions" style="margin-top:12px">
          <span class="spacer"></span>
          ${row.app_link ? btn('网申页面', 'small primary', `data-live-open-url="${esc(row.app_link)}" data-apply-kind="sma" data-apply-id="${esc(row.id)}"`) : ''}
          ${row.source_link ? btn('招聘原文', 'small ghost', `data-live-open-url="${esc(row.source_link)}"`) : ''}
          ${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`
    });
    bindRoleAction('sma', row);
  }

  /**
   * 添加微信群来源：先检测 WeChatDataAnalysis 是否连接（已连接 / 未连接+原因），
   * 不自动拉起、不做跳转，只给开启步骤和填 Token 的地方；已连接时列出群聊，点「添加」入来源表。
   */
  async function openRecruitAddDialog(patch = null) {
    if (patch) state.recruit.adding = { ...(state.recruit.adding || {}), ...patch };
    if (!state.recruit.adding) state.recruit.adding = { status: null, sessions: null, query: '', error: '' };
    openDialog({
      title: '添加微信群来源',
      desc: '优先通过本机 WeChatDataAnalysis 的 MCP 接口读取；WDA 没开时自动回退本地直连内核（只读解密本机微信数据库）。客户端不自动启动 WDA，也不上传到任何服务器。',
      hideFooter: true,
      body: '<div id="recruit-add-body"><p class="filter-count">正在检测 WeChatDataAnalysis…</p></div>'
    });
    await renderRecruitAddBody();
  }

  async function renderRecruitAddBody() {
    const adding = state.recruit.adding;
    if (!adding) return;
    let body = $('#recruit-add-body');
    if (!body) return;
    const hadSearchFocus = document.activeElement?.matches?.('[data-recruit-session-search]');
    if (!adding.status) {
      const status = await run('recruitment', 'wechat.status').catch((error) => ({ connected: false, code: 'error', message: error.message || '检测失败' }));
      adding.status = status;
      body = $('#recruit-add-body');
      if (!body) return;
    }
    const status = adding.status;
    if (!status.connected) {
      adding.sessions = null;
      body.innerHTML = `
        <div class="dialog-notice">未连接：${esc(status.message || 'WeChatDataAnalysis 没有响应')}</div>
        <div class="reading-preview" style="padding:0;margin-top:10px">
          <h3>需要你手动做（客户端不会自己拉起 WDA）</h3>
          <p>1. 打开微信桌面版并登录（本地直连兜底必须保持微信运行）；<br>2. 可选增强：打开 WeChatDataAnalysis，完成解密后在设置里开启 MCP 服务（默认地址 http://127.0.0.1:10392/mcp），复制 Token 填在下面点「保存并检测」；<br>3. 没装 WDA 也能用：保持微信登录，客户端会用本地直连内核（移植 WDA 解密/读库逻辑）兜底读取，无需 Token。</p>
        </div>
        <div class="form-grid" style="margin-top:10px">
          <label class="form-field full"><span>MCP 地址</span><input data-recruit-cfg="url" value="${esc(adding.url ?? status.url ?? 'http://127.0.0.1:10392/mcp')}"></label>
          <label class="form-field full"><span>MCP Token</span><input data-recruit-cfg="token" type="password" placeholder="粘贴 WeChatDataAnalysis 设置里的 Token"></label>
        </div>
        <div class="app-actions" style="margin-top:10px">
          <span class="spacer"></span>
          ${btn('保存并检测', 'small primary', 'data-live-recruit-config')}
          ${btn('重新检测', 'small ghost', 'data-live-recruit-recheck')}
          ${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`;
      return;
    }
    if (!adding.sessions) {
      body.innerHTML = `<div class="dialog-notice">${esc(status.message || '已连接')}，正在读取群聊列表…</div>`;
      try {
        const result = await run('recruitment', 'wechat.sessions', {});
        adding.sessions = result.sessions || [];
        adding.error = '';
      } catch (error) {
        adding.sessions = [];
        adding.error = error.message || '读取群聊列表失败';
      }
      body = $('#recruit-add-body');
      if (!body || state.recruit.adding !== adding) return;
    }
    const query = (adding.query || '').trim().toLowerCase();
    const sessions = (adding.sessions || []).filter((item) => !query || item.name.toLowerCase().includes(query) || item.username.toLowerCase().includes(query));
    body.innerHTML = `
      <div class="dialog-notice">${esc(status.message || '已连接')}${adding.error ? ` · ${esc(adding.error)}` : ''}</div>
      <div class="app-actions" style="margin-top:10px">
        <input class="search-input" data-recruit-session-search placeholder="搜索群名" value="${esc(adding.query || '')}">
        <span class="spacer"></span>${btn('重新检测', 'small ghost', 'data-live-recruit-recheck')}
      </div>
      <div class="reading-preview" style="padding:0;margin-top:8px;max-height:260px;overflow:auto">
        ${sessions.length ? sessions.slice(0, 60).map((item) => {
          const added = state.recruit.sources.some((source) => source.id === `wechat:${item.username}`);
          return `<div class="list-row" style="padding:6px 0"><div class="row-main"><div class="row-title"><span>${esc(item.name)}</span></div><div class="row-meta"><span>${esc(item.username)}</span>${item.preview ? `<span>${esc(item.preview)}</span>` : ''}</div></div>${added ? tag('已添加', 'green') : btn('添加', 'small primary', `data-live-recruit-add-room="${esc(item.username)}" data-recruit-add-name="${esc(item.name)}"`)}</div>`;
        }).join('') : `<p class="filter-count">${(adding.sessions || []).length ? '没有匹配的群聊' : '没有读到群聊：请确认微信已登录；如使用 WDA MCP，在 WeChatDataAnalysis 里刷新索引后再点「重新检测」。'}</p>`}
      </div>
      <div class="app-actions" style="margin-top:8px">
        <span class="filter-count">群聊只保存在本机，原文保留 24 小时</span>
        <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
      </div>`;
    if (hadSearchFocus) {
      const input = $('[data-recruit-session-search]');
      if (input) { input.focus({ preventScroll: true }); const end = input.value.length; try { input.setSelectionRange(end, end); } catch { /* 非文本输入框 */ } }
    }
  }

  async function saveRecruitWechatConfig() {
    const adding = state.recruit.adding;
    if (!adding) return;
    const url = ($('#dialog-body [data-recruit-cfg="url"]')?.value || '').trim() || 'http://127.0.0.1:10392/mcp';
    const token = ($('#dialog-body [data-recruit-cfg="token"]')?.value || '').trim();
    const payload = { url };
    if (token) payload.token = token;
    try {
      await run('recruitment', 'wechat.config', payload);
      state.recruit.adding = { status: null, sessions: null, query: '', error: '' };
      await renderRecruitAddBody();
      toast('已保存，正在重新检测');
    } catch (error) { toast(error.message || '保存配置失败', true); }
  }

  async function recheckRecruitAdd() {
    if (!state.recruit.adding) return;
    state.recruit.adding.status = null;
    state.recruit.adding.sessions = null;
    state.recruit.adding.error = '';
    await renderRecruitAddBody();
  }

  async function addRecruitRoom(roomId, name) {
    try {
      await run('recruitment', 'sources.add', { roomId, name });
      state.recruit.adding = null;
      closeDialog();
      const sourceId = `wechat:${roomId}`;
      state.recruit.sourceId = sourceId;
      state.recruit.page = 1;
      toast('已添加微信群，正在读取最近消息…');
      await reloadRecruitment();
      const job = await runRecruitSync(sourceId);
      if (job?.status === 'completed' || job?.status === 'cancelled') await openRecruitMessagesDialog(sourceId);
    } catch (error) { toast(error.message || '添加失败', true); }
  }

  async function runRecruitSync(sourceId, { refreshChat = false } = {}) {
    const source = state.recruit.sources.find((item) => item.id === sourceId);
    if (!source) return null;
    toast(`正在同步「${source.name}」，完成后会提示新增条数`);
    let job = null;
    try {
      job = await run('recruitment', 'wechat.sync', { sourceId });
      if (job?.status === 'completed') {
        const filtered = job.filtered ? ` · 过滤无关 ${job.filtered} 条` : '';
        toast(`拉取 ${job.pulled} 条${filtered} · 判招聘 ${job.matched} 条 · 新入库 ${job.ingested} 条${job.queued ? ` · 待确认 ${job.queued}` : ''}`);
      } else if (job?.status === 'cancelled') {
        toast(job.error || '同步已取消，游标保留', true);
      } else {
        toast(job?.error || '同步失败', true);
      }
    } catch (error) { toast(error.message || '同步失败', true); }
    await reloadRecruitment();
    if (refreshChat && state.recruit.chat?.sourceId === sourceId) await loadRecruitMessages();
    return job;
  }

  const RECRUIT_CHAT_TYPE_FALLBACK = [
    ['text', '文本'], ['image', '图片'], ['link', '链接'], ['quote', '引用'], ['chatHistory', '聊天记录'], ['file', '文件'],
    ['emoji', '表情'], ['video', '视频'], ['voice', '语音'], ['location', '位置'], ['transfer', '转账'], ['redPacket', '红包'],
    ['system', '系统'], ['voip', '通话'], ['other', '其他'],
  ];

  function recruitChatMessageText(message) {
    const title = message.title && message.title !== message.content ? `${message.title}\n` : '';
    if (Array.isArray(message.record_items) && message.record_items.length) {
      const items = message.record_items.slice(0, 8).map((item) => [item.title, item.content, item.desc, item.summary].filter(Boolean).join('：') || '（空）').join('\n');
      return `${title}${items}`.trim();
    }
    const body = `${title}${message.content || ''}`.trim();
    if (message.render_type === 'image' && message.image_url) return `${body || '[图片]'}\n${message.image_url}`;
    return body || `[${(RECRUIT_CHAT_TYPE_FALLBACK.find(([value]) => value === message.render_type) || [null, '消息'])[1]}]`;
  }

  function renderRecruitChatBody() {
    const chat = state.recruit.chat;
    const body = $('#recruit-chat-body');
    if (!chat || !body) return;
    if (chat.loading) { body.innerHTML = '<p class="filter-count">正在读取聊天记录…</p>'; return; }
    if (chat.error) { body.innerHTML = `<div class="dialog-notice">读取聊天记录失败：${esc(chat.error)}</div>`; return; }
    const data = chat.data || { messages: [], counts: {}, total: 0, all_total: 0, types: [], message_types: [] };
    const optionList = (data.message_types?.length ? data.message_types.map((item) => [item.value, item.label]) : RECRUIT_CHAT_TYPE_FALLBACK);
    const selected = new Set(data.types || []);
    const defaultLabel = (value) => (optionList.find(([key]) => key === value) || [value, value])[1];
    const chips = optionList.map(([value, label]) => {
      const count = Number(data.counts?.[value] || 0);
      return `<button class="filter-chip${selected.has(value) ? ' active' : ''}" data-recruit-msg-type="${esc(value)}">${esc(label)} ${count}</button>`;
    }).join('');
    const rows = (data.messages || []).map((message) => {
      const time = parse(message.msg_time);
      const url = /^https?:\/\//i.test(message.url || '') ? message.url : '';
      return `<div class="recruit-chat-row" style="padding:8px 0;border-bottom:1px solid var(--line)">
        <div class="row-meta"><span>${time ? `${monthDay(time)} ${clock(time)}` : '时间未知'}</span><span>${esc(message.sender || '未知发送者')}</span>${tag(defaultLabel(message.render_type), '')}</div>
        <div class="row-excerpt" style="margin-top:4px;white-space:pre-wrap;word-break:break-all">${esc(recruitChatMessageText(message))}</div>
        ${url ? `<div class="app-actions" style="margin-top:4px"><span class="spacer"></span>${btn('打开链接', 'small ghost', `data-live-open-url="${esc(url)}"`)}</div>` : ''}
      </div>`;
    }).join('');
    const emptyHint = data.all_total
      ? '当前筛选下没有消息，可以切换上面的消息类型。'
      : '还没有缓存的消息原文。点「立即同步」拉取这个群最近 200 条消息；原文只保留 24 小时，过期后重新同步即可。';
    body.innerHTML = `
      <div class="dialog-notice">默认内置招聘筛选：只保留文本、图片、链接、引用、聊天记录、文件；红包、转账、系统消息、通话、位置、表情、视频、语音等默认不抽取。原文仅保留 24 小时。</div>
      <div class="app-actions" style="margin-top:10px;flex-wrap:wrap;gap:6px">
        ${chips}
        <span class="spacer"></span>
        ${btn('招聘默认', 'small ghost', 'data-recruit-msg-default')}
        ${btn('全部显示', 'small ghost', 'data-recruit-msg-all')}
      </div>
      <div class="reading-preview live-scroll" style="padding:0;margin-top:8px;max-height:360px;overflow:auto">
        ${rows ? rows : `<p class="filter-count" style="padding:10px 0">${emptyHint}</p>`}
      </div>
      <div class="app-actions" style="margin-top:10px">
        <span class="filter-count">显示 ${Number(data.total || 0)} / 全部 ${Number(data.all_total || 0)} 条 · 第 ${1 + (chat.offset || 0) / 50} 页</span>
        <button class="btn small" data-chat-step="-1" ${chat.offset ? '' : 'disabled'}>较新</button>
        <button class="btn small" data-chat-step="1" ${data.has_more ? '' : 'disabled'}>较早</button>
        <span class="spacer"></span>
        ${btn('立即同步', 'small primary', 'data-live-recruit-chat-sync')}<button class="btn small ghost" data-batch-ai="chat">评估本页</button>
        ${btn('关闭', 'small ghost', 'data-live-close')}
      </div>`;
    $$('.recruit-chat-row', body).forEach((row, index) => {
      attachAnalysis(row, 'chat', recruitChatMessageText(data.messages[index]), { ...data.messages[index], sourceId: chat.sourceId });
    });
  }

  async function loadRecruitMessages() {
    const chat = state.recruit.chat;
    if (!chat) return;
    if (chat.lastTypes !== JSON.stringify(chat.types)) chat.offset = 0;
    chat.loading = true;
    chat.error = '';
    renderRecruitChatBody();
    try {
      const offset = chat.offset || 0;
      const payload = { sourceId: chat.sourceId, limit: 50, offset };
      if (Array.isArray(chat.types)) payload.types = chat.types;
      const result = await run('recruitment', 'wechat.messages', payload);
      if (state.recruit.chat !== chat) return;
      if (offset && !result.messages?.length) { chat.offset = 0; return loadRecruitMessages(); }
      chat.data = result;
      chat.types = result.types;
      chat.lastTypes = JSON.stringify(chat.types);
    } catch (error) {
      if (state.recruit.chat !== chat) return;
      chat.error = error.message || '读取失败';
    }
    chat.loading = false;
    renderRecruitChatBody();
  }

  async function openRecruitMessagesDialog(sourceId, { types = null } = {}) {
    const source = state.recruit.sources.find((item) => item.id === sourceId);
    if (!source) return;
    state.recruit.chat = { sourceId, types, data: null, loading: true, error: '' };
    openDialog({
      title: `聊天记录 · ${source.name}`,
      desc: '只读本机已同步并缓存的微信群消息；类型筛选与 WeChatDataAnalysis 导出面板对齐，默认过滤红包、转账、系统消息等无关内容。',
      hideFooter: true,
      body: '<div id="recruit-chat-body"><p class="filter-count">正在读取聊天记录…</p></div>'
    });
    await loadRecruitMessages();
  }

  async function toggleRecruitChatType(type) {
    const chat = state.recruit.chat;
    if (!chat?.data) return;
    const current = new Set(chat.data.types || []);
    if (current.has(type)) current.delete(type); else current.add(type);
    chat.types = [...current];
    await loadRecruitMessages();
  }

  async function setRecruitChatTypes(mode) {
    const chat = state.recruit.chat;
    if (!chat?.data) return;
    if (mode === 'default') chat.types = null;
    else if (mode === 'all') chat.types = chat.data.message_types.map((item) => item.value);
    await loadRecruitMessages();
  }

  /** 待确认队列：低置信度候选在这里人工核对，改公司/岗位/链接后再入库，或直接忽略。 */
  async function openCandidateDialog(sourceId) {
    const source = state.recruit.sources.find((item) => item.id === sourceId);
    let result;
    try { result = await run('recruitment', 'candidates.list', { sourceId, status: 'pending', limit: 100 }); }
    catch (error) { toast(error.message || '读取待确认队列失败', true); return; }
    const candidates = result.candidates || [];
    const cards = candidates.map((candidate) => {
      const fields = candidate.fields || {};
      const confidence = Number(candidate.confidence);
      const tone = confidence >= 0.85 ? 'green' : confidence >= 0.7 ? 'yellow' : 'red';
      return `<div class="recruit-candidate" data-candidate-card="${esc(candidate.id)}">
        <div class="row-title"><span class="confidence-dot is-${tone}"></span><strong>${esc(fields.company || '未识别公司')}</strong>
          <span class="filter-count">置信度 ${Number.isFinite(confidence) ? `${Math.round(confidence * 100)}%` : '—'}${candidate.reason ? ` · ${esc(candidate.reason)}` : ''}</span></div>
        <div class="form-grid" style="margin-top:6px">
          <label class="form-field"><span>公司</span><input data-candidate-field="company" value="${esc(fields.company || '')}"></label>
          <label class="form-field"><span>岗位</span><input data-candidate-field="position" value="${esc(fields.position || '')}"></label>
          <label class="form-field full"><span>网申链接</span><input data-candidate-field="apply_url" value="${esc(fields.apply_url || '')}"></label>
        </div>
        <p class="row-excerpt" style="margin:6px 0 0;white-space:pre-wrap">${esc(candidate.raw_snippet || '')}</p>
        <div class="app-actions" style="margin-top:6px"><span class="filter-count">${esc(String(fields.msg_time || '').slice(0, 16).replace('T', ' '))}</span><span class="spacer"></span>${btn('忽略', 'small ghost', `data-live-candidate-reject="${esc(candidate.id)}"`)}${btn('确认入库', 'small primary', `data-live-candidate-confirm="${esc(candidate.id)}"`)}</div>
      </div>`;
    }).join('<hr style="border:0;border-top:1px solid var(--line);margin:10px 0">');
    openDialog({
      title: `待确认招聘${source ? ` · ${source.name}` : ''}`,
      desc: '规则抽取置信度低于 0.7 的记录不会自动入库：核对后可改公司名/岗位/网申链接，再确认入库或忽略。',
      hideFooter: true,
      body: `${cards ? `<div style="max-height:420px;overflow:auto">${cards}</div>` : '<div class="dialog-notice">没有待确认的条目。低置信度的消息会出现在这里。</div>'}
        <div class="app-actions" style="margin-top:10px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
  }

  async function resolveRecruitCandidate(id, action) {
    const card = $(`#dialog-body [data-candidate-card="${id}"]`);
    const payload = { id, action };
    if (action === 'confirm' && card) {
      const patch = {};
      $$('[data-candidate-field]', card).forEach((input) => { patch[input.dataset.candidateField] = input.value.trim(); });
      payload.patch = patch;
    }
    const sourceId = state.recruit.sourceId;
    const drafts = new Map();
    for (const input of $$('#dialog-body [data-candidate-field]')) {
      drafts.set(input.closest('[data-candidate-card]').dataset.candidateCard + ':' + input.dataset.candidateField, input.value);
    }
    try {
      await run('recruitment', 'candidates.resolve', payload);
      toast(action === 'confirm' ? '已确认入库' : '已忽略');
    } catch (error) { toast(error.message || '操作失败', true); return; }
    await reloadRecruitment();
    if (!card?.isConnected || sourceId !== state.recruit.sourceId) return;
    const source = state.recruit.sources.find(item => item.id === sourceId);
    if (!source || !Number(source.confirm_count)) { closeDialog(); return; }
    await openCandidateDialog(sourceId);
    for (const input of $$('#dialog-body [data-candidate-field]')) {
      const key = input.closest('[data-candidate-card]').dataset.candidateCard + ':' + input.dataset.candidateField;
      if (drafts.has(key)) input.value = drafts.get(key);
    }
  }

  /* ------------------------------ 学习资料 / 成长档案 ------------------------------ */

  /** 学习资料：库里有几张表就画几张，没有就明说没有，不再摆原型里的示例公司。 */
  function renderMaterials() {
    const page = $('#page-materials');
    if (!page) return;
    const data = materialsData();
    const all = data.materials || [];
    // 公司筛选要覆盖公司档案全量，而不是只列已经关联过资料的那几家
    const companies = [...new Set([
      ...(data.companies || []).map((company) => company.name),
      ...(state.companies || []).map((company) => company.name)
    ].filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), 'zh-CN'));
    const companyName = (item) => item.company?.name || item.company || '';
    const learned = (item) => Number(item.sessions || 0) > 0;
    const matches = (item) => {
      const keyword = state.materialKeyword.trim().toLowerCase();
      if (state.materialKind === 'interview' && item.kind !== 'interview') return false;
      if (state.materialKind === 'review' && item.kind !== 'review') return false;
      if (state.materialLearned === 'yes' && !learned(item)) return false;
      if (state.materialLearned === 'no' && learned(item)) return false;
      if (state.materialCompany && companyName(item) !== state.materialCompany) return false;
      if (!inRange(item.updated_at, state.materialDateFrom, state.materialDateTo)) return false;
      return !keyword || [item.title, item.rel_path, companyName(item)].some((value) => String(value || '').toLowerCase().includes(keyword));
    };
    const rows = all.filter(matches).slice().sort((a, b) => (parse(b.updated_at) || 0) - (parse(a.updated_at) || 0));
    const counts = {
      all: all.length,
      interview: all.filter((item) => item.kind === 'interview').length,
      review: all.filter((item) => item.kind === 'review').length
    };
    const groups = new Map();
    for (const item of rows) {
      const name = companyName(item);
      const key = name ? `company:${name}` : 'ungrouped';
      if (!groups.has(key)) groups.set(key, { key, name, items: [] });
      groups.get(key).items.push(item);
    }
    const ordered = [...groups.values()].sort((a, b) => {
      if (!!a.name !== !!b.name) return a.name ? -1 : 1;
      return b.items.length - a.items.length || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
    const pendingMatch = all.filter((item) => !item.company && item.companyNameHint && !item.ignored);
    const matchable = pendingMatch.filter((item) => (item.companySuggestions || []).length === 1);
    const content = $('.app-content', page);
    if (!content) return;
    content.innerHTML = `
      ${pageHead('学习资料', '在自己的资料里积累下一步，浏览不等于学过')}
      <div class="section-title">
        <div class="tabs">
          <button class="tab${!state.materialKind ? ' active' : ''}" data-live-material-tab="">全部资料 <span>${counts.all}</span></button>
          <button class="tab${state.materialKind === 'interview' ? ' active' : ''}" data-live-material-tab="interview">面经与学习 <span>${counts.interview}</span></button>
          <button class="tab${state.materialKind === 'review' ? ' active' : ''}" data-live-material-tab="review">个人复盘 <span>${counts.review}</span></button>
        </div>
        <span class="spacer"></span>
        ${btn(`公司匹配${pendingMatch.length ? ` · ${pendingMatch.length}` : ''}`, 'small ghost', 'data-live-material-match')}
        ${btn('关联目录', 'small primary', 'data-live-material-roots')}
      </div>
      ${pendingMatch.length ? `<div class="dialog-notice" style="margin:0 0 12px">按文件名还有 ${pendingMatch.length} 篇没归到公司${matchable.length ? `，其中 ${matchable.length} 篇能直接对上档案` : ''}。${matchable.length ? btn('自动归组', 'small primary', 'data-live-company-auto-quick') : btn('去处理', 'small ghost', 'data-live-material-match')}</div>` : ''}
      <div class="filter-card"><div class="filter-row">
        <div class="search-wrap">${icon('search', 13)}<input class="control search-control" data-live-material-keyword value="${esc(state.materialKeyword)}" placeholder="文件名 / 路径 / 公司"></div>
        <select class="control" data-live-material-learned>
          <option value=""${!state.materialLearned ? ' selected' : ''}>全部学习状态</option>
          <option value="yes"${state.materialLearned === 'yes' ? ' selected' : ''}>已学过</option>
          <option value="no"${state.materialLearned === 'no' ? ' selected' : ''}>未学习</option>
        </select>
        <select class="control" data-live-material-company>
          <option value=""${!state.materialCompany ? ' selected' : ''}>全部公司</option>
          ${companies.map((name) => `<option value="${esc(name)}"${state.materialCompany === name ? ' selected' : ''}>${esc(name)}</option>`).join('')}
        </select>
        ${btn(dateLabel(state.materialDateFrom, state.materialDateTo), 'small ghost', 'data-live-material-date')}
        <span class="spacer"></span>
        <span class="filter-count">${rows.length} 篇 · ${rows.filter((item) => item.missing).length} 篇找不到文件${data.source === 'plugin' ? '' : ' · 当前是旧索引，目录扫描不可用'}</span>
        ${btn('清空筛选', 'small ghost', 'data-live-material-clear')}
      </div></div>
      <div class="list-card material-list live-scroll">${ordered.length ? ordered.map((group) => {
        const name = group.name || '未归组';
        const done = group.items.filter(learned).length;
        return `<div class="group-head"><h3>${esc(name)}</h3><span class="count">${group.items.length} 篇 · 已学 ${done}</span><span class="line"></span></div>`
          + group.items.map((item) => {
            const title = item.title || item.rel_path || '未命名资料';
            const studied = Number(item.sessions || 0);
            const reviews = Number(item.reviews || 0);
            const onlySuggestion = (item.companySuggestions || []).length === 1 ? item.companySuggestions[0].name : '';
            const suggestion = item.suggestion && item.suggestion.name ? item.suggestion.name : onlySuggestion;
            const companyTag = item.company
              ? tag(`公司：${item.company.name}${item.companySource === 'auto' ? ' · 自动' : item.companySource === 'auto-partial' ? ' · 待核对' : ''}`, item.companySource === 'auto-partial' ? 'amber' : 'blue')
              : item.companyNameHint ? tag(`未匹配公司：${item.companyNameHint}${item.ignored ? ' · 已跳过' : ''}`, 'amber') : '';
            return `<div class="list-row" data-live-material-row="${esc(item.id)}"><div class="type-square">${icon(item.kind === 'review' ? 'check' : 'file', 14)}</div><div class="row-main">
              <div class="row-title"><span>${esc(title)}</span>${item.missing ? tag('文件缺失', 'red') : ''}${studied ? tag(`学过 ${studied} 次`, 'green') : ''}${reviews ? tag(`复盘 ${reviews} 次`, 'violet') : ''}${companyTag || (suggestion && !group.name ? tag(`建议：${suggestion}`, 'amber') : '')}</div>
              <div class="row-meta"><span>${esc(item.rel_path || '')}</span><span>${item.kind === 'review' ? '个人复盘' : '面经与学习'}</span>${item.updated_at ? `<span>更新 ${monthDay(parse(item.updated_at))}</span>` : ''}</div>
            </div><div class="row-actions">${btn('记为学过', 'small ghost', `data-live-material-study="${esc(item.id)}"`)}${btn('阅读', 'small primary', `data-live-material-read="${esc(item.id)}"`)}${btn('更多', 'small ghost', `data-live-material-menu="${esc(item.id)}"`)}</div></div>`;
          }).join('');
      }).join('') : emptyState(all.length ? '这个条件下没有资料' : '还没有资料：先关联一个目录，扫描后按文件名与公司规则自动归组。')}</div>`;
  }

  function materialById(id) {
    return (materialsData().materials || []).find((item) => String(item.id) === String(id));
  }

  async function recordStudy(id) {
    const item = materialById(id);
    if (!item) { toast('资料已变化，请刷新后重试', true); return; }
    try {
      await run('learning-materials', 'material.record', { id, type: 'study', request_id: uuid() });
      toast(`已记为学过：${item.title || item.rel_path || ''}`);
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function openMaterialReader(id) {
    const item = materialById(id);
    if (!item) { toast('资料已变化，请刷新后重试', true); return; }
    let content;
    try { content = await run('learning-materials', 'material.read', { id }); }
    catch (error) { toast(error.message, true); return; }
    openDialog({
      title: item.title || item.rel_path || '阅读资料',
      desc: `${item.rel_path || ''}${item.missing ? ' · 文件缺失' : ''}`,
      hideFooter: true,
      body: `<div class="dialog-notice">已记一次浏览；需要计入成长时再点「记为学过」。图片不会在阅读器里加载，避免相对路径越出资料目录。</div>
        <div class="reading-preview" style="padding:0;margin-top:10px"><pre style="white-space:pre-wrap;font:inherit;line-height:1.7;max-height:48vh;overflow:auto;margin:0">${esc(content.content || '（空文件）')}</pre></div>
        <div class="app-actions" style="margin-top:12px">
          ${prepareTask('稍后复盘', '复盘 · ' + item.title, 'material', id)}
          ${btn('在外部打开', 'small ghost', `data-live-material-open="${esc(id)}"`)}
          ${btn('记为学过', 'small ghost', `data-live-material-study="${esc(id)}"`)}
          <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`
    });
  }

  function openMaterialMenu(id) {
    const item = materialById(id);
    if (!item) { toast('资料已变化，请刷新后重试', true); return; }
    const data = materialsData();
    const companies = data.companies || [];
    const naming = item.naming;
    const hint = item.companyNameHint || '';
    const candidates = (item.companyCandidates || []).map((row) => row.id);
    const suggested = (item.companySuggestions || []).length === 1 ? item.companySuggestions[0].id : (candidates.length === 1 ? candidates[0] : '');
    const suggestion = item.suggestion && item.suggestion.name ? item.suggestion.name : (suggested ? (companies.find((row) => String(row.id) === String(suggested))?.name || item.companySuggestions?.[0]?.name || '') : '');
    const ordered = [...companies].sort((a, b) => candidates.indexOf(String(b.id)) - candidates.indexOf(String(a.id)));
    const companyHint = hint
      ? `文件名公司「${esc(hint)}」${item.company ? `已关联到「${esc(item.company.name)}」` : '还没对上公司档案'}${candidates.length ? `，档案里接近：${candidates.map((cid) => esc(companies.find((row) => String(row.id) === String(cid))?.name || '')).filter(Boolean).join('、')}` : ''}。`
      : '';
    openDialog({
      title: item.title || item.rel_path || '资料设置',
      desc: item.rel_path || '',
      hideFooter: true,
      body: `
        ${naming ? `<div class="dialog-notice">文件名解析：<strong>${esc(naming.company)}</strong> · ${esc(naming.role)} · ${esc(naming.round)} · ${esc(naming.purpose)}。${companyHint}</div>`
          : `<div class="dialog-notice">文件名不符合「公司-岗位-轮次-用途」，只能手动选择公司。${companyHint}</div>`}
        ${suggestion ? `<div class="dialog-notice">${item.company ? '' : `根据文件名建议归到「${esc(suggestion)}」；`}确认后会写入关联，之后改名或重扫都保留。</div>` : ''}
        <div class="form-grid">
          <label class="form-field"><span>资料类别</span><select data-live-material-kind-edit>${optionsOf(['interview', 'review'], item.kind || 'interview', (value) => value === 'review' ? '个人复盘' : '面经与学习')}</select></label>
          <label class="form-field"><span>关联公司</span><select data-live-material-company-edit><option value="">不关联</option>${ordered.map((company) => `<option value="${esc(company.id)}"${String(company.id) === String(item.company?.id || '') ? ' selected' : ''}>${esc(company.name)}${candidates.includes(String(company.id)) ? '（可能是）' : ''}</option>`).join('')}</select></label>
          <details class="form-field full"><summary>＋ 新建公司</summary>
            <input data-single-company placeholder="公司全称" maxlength="60" value="${esc(hint)}">
            <button class="btn small" data-single-create>创建并选中</button>
            <span>公司立即保存，本篇点“保存设置”后关联。</span>
          </details>
          ${hint ? `<label class="form-field full"><span><input type="checkbox" data-live-material-save-alias> 将「${esc(hint)}」登记为档案别名，后续扫描可使用</span></label>` : ''}
          ${item.kind === 'review' ? `<label class="form-field full"><span>复盘体会（选填）</span><input data-review-note maxlength="300"></label>` : ''}
        </div>
        <div class="app-actions" style="margin-top:10px">
          ${item.kind === 'review' ? btn('完成复盘', 'small', 'data-record-review') : ''}
          ${btn('保存设置', 'small primary', `data-live-material-save="${esc(id)}"`)}
          ${btn('学习历史', 'small ghost', `data-live-material-history="${esc(id)}"`)}
          ${btn('在外部打开', 'small ghost', `data-live-material-open="${esc(id)}"`)}
        </div>
        <div class="app-actions" style="margin-top:8px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
    const dialog = $('#dialog-body');
    const create = $('[data-single-create]', dialog);
    const select = $('[data-live-material-company-edit]', dialog);
    create.onclick = async () => {
      const name = $('[data-single-company]', dialog).value.trim();
      if (!name) { toast('请填公司全称', true); return; }
      create.disabled = true;
      try {
        const { company } = await run('learning-materials', 'company.create', { name, single: true });
        select.add(new Option(company.name, company.id, false, true));
        create.closest('details').open = false;
        select.focus();
        await refreshCompanyList();
        renderCompanies();
        toast('公司已创建，保存设置后关联本篇');
      } catch (error) { toast(error.message, true); }
      finally { create.disabled = false; }
    };
    const review = $('[data-record-review]', dialog);
    if (review) {
      const requestId = uuid();
      review.onclick = async () => {
        review.disabled = true;
        try {
          await run('learning-materials', 'material.record', { id, type: 'review', request_id: requestId, note: $('[data-review-note]', dialog).value.trim() });
          review.textContent = '复盘已记录';
          await refreshPluginViews();
        } catch (error) { review.disabled = false; toast(error.message, true); }
      };
    }
  }

  async function saveMaterialMenu(id) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    const kind = $('[data-live-material-kind-edit]', dialog).value;
    const companyId = $('[data-live-material-company-edit]', dialog).value;
    const saveAlias = !!$('[data-live-material-save-alias]', dialog)?.checked;
    try {
      await run('learning-materials', 'material.update', { id, kind });
      const current = materialById(id);
      const hint = current?.companyNameHint || '';
      if (companyId && saveAlias && hint) {
        await run('learning-materials', 'company.alias.save', { companyId, alias: hint });
      }
      if (companyId !== String(current?.company?.id || '')) {
        await run('learning-materials', 'material.company', { id, companyId: companyId || null });
      }
      closeDialog();
      toast('资料设置已保存');
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function openMaterialHistory(id, page = 0) {
    const item = materialById(id);
    try {
      const { rows, total, count } = await run('learning-materials', 'material.history', { id, page, limit: 15 });
      openDialog({
        title: `学习历史：${item?.title || ''}`,
        desc: `${total} 条学习 / 复盘记录`,
        hideFooter: true,
        body: `<div class="list-card">${rows.length ? rows.map((row) => {
          const at = parse(row.at);
          return `<div class="list-row"><span class="date-cell">${at ? `${monthDay(at)} ${clock(at)}` : ''}</span><div class="row-main"><div class="row-title"><span>${row.type === 'review' ? '完成复盘' : '记为学过'}</span>${tag(row.type === 'review' ? '复盘' : '学习', row.type === 'review' ? 'violet' : 'green')}</div><div class="row-meta"><span>${esc(row.note || '')}</span></div></div><button class="btn small ghost" data-correct-study="${rows.indexOf(row)}">更正</button></div>`;
        }).join('') : emptyState('还没有学习记录')}</div><div class="app-actions" style="margin-top:12px">
        <button class="btn small" data-study-prev ${page ? '' : 'disabled'}>上一页</button>
        ${page + 1} / ${count || 1}
        <button class="btn small" data-study-next ${page + 1 < count ? '' : 'disabled'}>下一页</button>
        <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
      });
      $('[data-study-prev]').onclick = () => openMaterialHistory(id, page - 1);
      $('[data-study-next]').onclick = () => openMaterialHistory(id, page + 1);
      for (const button of document.querySelectorAll('[data-correct-study]')) button.onclick = () => {
        const row = rows[Number(button.dataset.correctStudy)];
        const date = new Date(row.at);
        const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
        openDialog({ title: '更正学习历史', hideFooter: true,
          body: `<label class="form-field">时间<input type="datetime-local" step="0.001" data-study-time value="${local}"></label>
          <label class="form-field">体会<textarea maxlength="2000" data-study-note>${esc(row.note || '')}</textarea></label>
          <div class="app-actions"><button class="btn" data-study-back>返回</button><button class="btn primary" data-study-save>保存更正</button></div>` });
        $('[data-study-back]').onclick = () => openMaterialHistory(id, page);
        $('[data-study-save]').onclick = async () => {
          try {
            await run('learning-materials', 'material.history', { id, actionId: row.id, at: new Date($('[data-study-time]').value).toISOString(),
              note: $('[data-study-note]').value, originalAt: row.at, originalNote: row.note });
            await refreshPluginViews();
            await openMaterialHistory(id, page);
          } catch (error) { toast(error.message, true); }
        };
      };
    } catch (error) { toast(error.message, true); }
  }

  function openMaterialRoots() {
    const data = materialsData();
    const roots = data.roots || [];
    openDialog({
      title: '关联资料目录',
      desc: '只扫描 .md / .txt；文件超过 2MB 或目录不可访问时保留旧索引',
      hideFooter: true,
      body: `
        <div class="list-card">${roots.length ? roots.map((root) => {
          const at = parse(root.scanned_at);
          const pattern = root.name_pattern ? '自定义正则' : '默认：公司-岗位-轮次-用途';
          return `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(root.name || root.path)}</span>${root.active === 0 ? tag('已移除', '') : ''}${root.error ? tag('扫描失败', 'red') : ''}</div><div class="row-meta"><span>${esc(root.path)}</span><span>${root.kind === 'review' ? '个人复盘' : '面经与学习'}</span><span>${root.recursive ? '包含子目录' : '仅当前目录'}</span><span>${at ? `扫描于 ${monthDay(at)} ${clock(at)}` : '尚未扫描'}</span></div><div class="row-meta"><span>文件名正则：${esc(pattern)}</span></div>${root.error ? `<div class="row-meta" style="color:var(--red)">${esc(root.error)}</div>` : ''}</div><div class="row-actions">${btn('重绑目录', 'small ghost', `data-rebind="${esc(root.id)}"`)}${btn('文件名正则', 'small ghost', `data-live-root-pattern-edit="${esc(root.id)}"`)}${btn('扫描', 'small', `data-live-root-scan="${esc(root.id)}"`)}${btn('移除', 'small ghost', `data-live-root-remove="${esc(root.id)}"`)}</div></div>`;
        }).join('') : emptyState('还没有关联目录')}</div>
        <div class="form-grid" style="margin-top:12px">
          <label class="form-field full"><span>目录路径</span><div class="filter-row" style="gap:8px"><input class="control" data-live-root-path placeholder="选择目录后自动填入" readonly><button class="btn small" data-live-root-pick>选择目录…</button></div></label>
          <label class="form-field"><span>目录名称</span><input data-live-root-name placeholder="默认使用目录名"></label>
          <label class="form-field"><span>资料类别</span><select data-live-root-kind><option value="interview">面经与学习</option><option value="review">个人复盘</option></select></label>
          <label class="form-field"><span>打开方式</span><select data-live-root-opener><option value="system">系统默认</option><option value="obsidian">Obsidian</option></select></label>
          <label class="form-field"><span>子目录</span><select data-live-root-recursive><option value="true">包含子目录</option><option value="false">仅当前目录</option></select></label>
          <label class="form-field full"><span>文件名正则（留空用默认约定）</span><input data-live-root-pattern placeholder="^(?<company>[^-]+)-(?<role>[^-]+)-(?<round>[^-]+)-(?<purpose>.+)$"><small>要有 company / role / round / purpose 四个命名分组，或按顺序的四个捕获组。</small></label>
        </div>
        <div class="app-actions" style="margin-top:10px">
          ${btn('添加并扫描', 'small primary', 'data-live-root-add')}
          <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
        </div>`
    });
  }

  /**
   * 公司匹配：文件名里的公司段怎么对上公司档案。
   * 打开前先让插件重读一次档案，新增的公司马上能选；
   * 自动关联只补「没有关联、且用户没手动解除过」的资料；对不上的分组可以人工认到某家公司，
   * 认的时候顺手记成别名，后面同名文件就不用再问。
   */
  async function openCompanyMatch() {
    // 下拉框吃的是插件快照里的档案公司，刚在公司档案里新建的公司要刷一下才出现。
    await run('learning-materials', 'company.refresh').catch(() => null);
    await refreshPluginViews();
    const data = materialsData();
    const all = data.materials || [];
    const companies = data.companies || [];
    const aliases = data.companyAliases || [];
    const linked = all.filter((item) => item.company);
    const auto = linked.filter((item) => String(item.companySource || '').startsWith('auto'));
    const review = linked.filter((item) => item.companySource === 'auto-partial');
    const unmatched = all.filter((item) => !item.company && item.companyNameHint && !item.ignored);
    const groups = new Map();
    for (const item of unmatched) {
      const key = item.companyNameHint;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const companyOptions = companies.map((company) => `<option value="${esc(company.id)}">${esc(company.name)}</option>`).join('');
    const sourceNote = data.companySource === 'archive' ? ''
      : data.companySource === 'mail' ? `<div class="dialog-notice" style="background:var(--accent-soft)">公司档案暂时读不到，现在用的是邮件里出现过的 ${companies.length} 家公司；面经里的公司在档案里没登记时会显示未匹配。可以先去「公司档案」补公司，再回来点自动关联。</div>`
      : `<div class="dialog-notice" style="background:var(--accent-soft)">还没有可用的公司档案，文件名里的公司只能手动关联。</div>`;
    openDialog({
      title: '公司匹配',
      desc: '公司段先对档案全名、别名和去掉公司后缀的写法，只有包含关系时标为待核对；文件名怎么写由每个目录的正则在「关联目录」里配',
      hideFooter: true,
      body: `
        <div class="dialog-notice">共 ${all.length} 篇，已关联 ${linked.length} 篇，其中按文件名自动 ${auto.length} 篇；按文件名还没对上公司的 ${unmatched.length} 篇。</div>
        ${sourceNote}
        <div class="app-actions">
          ${btn('按文件名自动关联', 'small primary', 'data-live-company-auto')}
          ${btn('新建公司', 'small ghost', 'data-live-company-create')}
          ${btn('关联目录与正则', 'small ghost', 'data-live-material-roots')}
          <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
        </div>
        <h3 style="font-size:12px;margin:16px 0 6px">未匹配 · ${unmatched.length} 篇</h3>
        <div class="list-card">${groups.size ? [...groups].map(([text, list]) => `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(text)}</span>${tag(`${list.length} 篇`, 'amber')}</div><div class="row-meta"><span>${esc(list.slice(0, 3).map((item) => item.title || item.rel_path).join('、'))}${list.length > 3 ? ' 等' : ''}</span></div></div><div class="row-actions">${btn('关联到…', 'small', `data-live-company-match-text="${esc(text)}"`)}${btn('先跳过', 'small ghost', `data-live-company-skip-text="${esc(text)}"`)}</div></div>`).join('') : emptyState('没有待处理的文件名公司')}</div>
        ${review.length ? `<h3 style="font-size:12px;margin:16px 0 6px">待核对 · ${review.length} 篇（只有包含关系）</h3>
        <div class="list-card">${review.map((item) => `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(item.title || item.rel_path)}</span>${tag(`→ ${item.company.name}`, 'amber')}</div><div class="row-meta"><span>${esc(item.rel_path || '')}</span></div></div><div class="row-actions">${btn('确认', 'small ghost', `data-live-company-confirm="${esc(item.id)}"`)}${btn('改选', 'small ghost', `data-live-material-menu="${esc(item.id)}"`)}</div></div>`).join('')}</div>` : ''}
        <h3 style="font-size:12px;margin:16px 0 6px">公司别名</h3>
        <p style="font-size:10px;color:var(--muted);margin:0 0 8px">别名存在公司档案里，邮件抽取和文件名匹配共用一份；这里加的和「公司档案」里加的是同一张表。</p>
        <div class="form-grid">
          <label class="form-field"><span>别名（文件名里的写法）</span><input data-live-company-alias-name placeholder="例如：蚂蚁集团"></label>
          <label class="form-field"><span>公司</span><select data-live-company-alias-company>${companyOptions}</select></label>
        </div>
        <div class="app-actions" style="margin-top:10px">${btn('添加别名', 'small primary', 'data-live-company-alias-add')}</div>
        <details style="margin-top:12px"><summary style="cursor:pointer;font-size:11px;color:var(--muted)">已记 ${aliases.length} 个（点开可删）</summary>
          <div class="list-card" style="margin-top:8px">${aliases.length ? aliases.map((alias) => `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(alias.alias)}</span>${tag(`→ ${alias.company?.name || ''}`, alias.host ? 'blue' : '')}</div><div class="row-meta"><span>文件名里写「${esc(alias.alias)}」时归到这家公司${alias.host ? ' · 存在公司档案' : ' · 旧本地别名'}</span></div></div><div class="row-actions">${btn('删除', 'small ghost', `data-live-company-alias-remove="${esc(alias.id)}" data-live-company-alias-text="${esc(alias.alias)}"`)}</div></div>`).join('') : `<div class="list-row"><div class="row-main"><div class="row-meta"><span>还没有别名</span></div></div></div>`}</div>
        </details>`
    });
  }

  /** 把文件名里的一段公司写法整体认到某家公司：写别名 + 批量关联已解析的资料。 */
  function openCompanyMatchText(text) {
    const data = materialsData();
    const companies = data.companies || [];
    const count = (data.materials || []).filter((item) => !item.company && item.companyNameHint === text).length;
    openDialog({
      title: `把「${text}」关联到公司`,
      desc: `会给这 ${count} 篇资料建立关联，并把「${text}」记为别名，之后同名文件自动关联`,
      hideFooter: true,
      body: `<label class="form-field"><span>公司</span><select data-live-company-match-company>${companies.map((company) => `<option value="${esc(company.id)}">${esc(company.name)}</option>`).join('')}</select></label>
        <div class="app-actions" style="margin-top:10px"><span class="spacer"></span>${btn('取消', 'small ghost', 'data-live-close')}${btn('关联', 'small primary', `data-live-company-match-save="${esc(text)}"`)}</div>`
    });
  }

  /** 在这里直接补一份公司档案：建完立刻可选，不用切到公司档案页再回来。 */
  function openCompanyCreateFromMatch() {
    openDialog({
      title: '新建公司',
      desc: '档案里还没有这家公司时用它补一条：名称会同时登记成别名，邮件和学习资料都能认。',
      hideFooter: true,
      body: `
        <label class="form-field"><span>公司名称</span><input data-live-company-new-name2 maxlength="60" placeholder="写营业执照或招聘公告上的全名"></label>
        <label class="form-field"><span>备注（可选）</span><textarea data-live-company-new-notes2 rows="2" placeholder="投的岗位、内推人、渠道……"></textarea></label>
        <div class="dialog-notice">重名、撞别名会直接拦下；名称相近会先提醒，避免建出两份档案。</div>
        <div class="app-actions" style="margin-top:10px"><span class="spacer"></span>${btn('取消', 'small ghost', 'data-live-close')}${btn('建好并回到匹配', 'small primary', 'data-live-company-new2-save')}</div>`
    });
    const dialog = $('#prototype-dialog');
    const nameInput = $('[data-live-company-new-name2]', dialog);
    const save = $('[data-live-company-new2-save]', dialog);
    const submit = async () => {
      const name = nameInput?.value.trim();
      const notes = $('[data-live-company-new-notes2]', dialog)?.value.trim();
      if (!name) { toast('先填公司名称', true); return; }
      save.disabled = true;
      try {
        const result = await run('learning-materials', 'company.create', { name, notes });
        await refreshPluginViews();
        await openCompanyMatch();
        toast(`已建好「${result.company?.name || name}」，同名资料已自动关联`);
      } catch (error) {
        save.disabled = false;
        toast(error.message, true);
      }
    };
    nameInput?.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      void submit();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target.closest('[data-live-company-new2-save]')) { event.preventDefault(); void submit(); }
    }, true);
    setTimeout(() => nameInput?.focus(), 30);
  }

  /** 目录级文件名正则：换写法只改这个目录的解析，不动别的目录。 */
  function openRootPattern(rootId) {
    const root = (materialsData().roots || []).find((row) => String(row.id) === String(rootId));
    if (!root) { toast('目录已变化，请重新打开', true); return; }
    openDialog({
      title: `文件名正则：${root.name || root.path}`,
      desc: '留空用默认「公司-岗位-轮次-用途」；填了就按这个正则取四段',
      hideFooter: true,
      body: `
        <label class="form-field"><span>正则（要有 company / role / round / purpose 四个分组）</span>
          <textarea data-live-root-pattern-input rows="3" spellcheck="false" placeholder="^(?<company>[^-]+)-(?<role>[^-]+)-(?<round>[^-]+)-(?<purpose>.+)$">${esc(root.name_pattern || '')}</textarea></label>
        <div class="dialog-notice">例：文件名是「榆林科技_后端_一面_问答」，可以写 <code>^(?&lt;company&gt;[^_]+)_(?&lt;role&gt;[^_]+)_(?&lt;round&gt;[^_]+)_(?&lt;purpose&gt;.+)$</code>。保存后会立即重新解析并扫描这个目录。</div>
        <div class="app-actions" style="margin-top:10px"><span class="spacer"></span>${btn('取消', 'small ghost', 'data-live-close')}${btn('保存并重扫', 'small primary', `data-live-root-pattern-save="${esc(root.id)}"`)}</div>`
    });
  }

  const GROWTH_CATEGORY_LABEL = { first: '首次经历', cumulative: '积累进展', focus: '重点提升', study: '学习与复盘', personal: '成长时刻', turning: '重新开始' };
  const GROWTH_CATEGORY_TONE = { first: 'blue', cumulative: 'green', focus: 'violet', personal: '', turning: 'blue' };

  /** 成就解锁记录可能来自插件快照，也可能来自旧库；来源统一在这里取。 */
  function growthUnlockSources(unlock, catalog) {
    let data = unlock?.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { data = null; }
    }
    if (Array.isArray(data?.sources) && data.sources.length) return data.sources;
    const rule = (catalog || []).find((item) => String(item.id) === String(unlock?.key));
    return Array.isArray(rule?.sources) ? rule.sources : [];
  }

  /**
   * 学习与复盘使用每次学习记录和复盘事实，避免重复展示首次学习统计。
   * - 重点提升：真正完成的 Top Todo；
   * - 成长时刻：自己手动记下的事情；
   * - 首次经历 / 积累进展 / 重新开始：直接展示成就完成，不再重复求职日程里的普通记录。
   */
  function growthTimelineRows(data) {
    const facts = (data.facts || []).slice();
    const rows = [];
    const restartSeen = new Set();
    const completedTodos = new Map();
    for (const fact of facts) {
      if (fact.type === 'todo.completed') {
        const key = String(fact.subject || fact.id);
        const previous = completedTodos.get(key);
        if (!previous || (parse(fact.at) || 0) > (parse(previous.at) || 0)) completedTodos.set(key, fact);
      } else if (fact.type === 'study.session' || fact.type === 'review.completed') {
        rows.push({
          kind: 'fact', fact, at: fact.at, category: 'study',
          title: fact.data?.title || '学习资料',
          description: [fact.type === 'study.session' ? '学过资料' : '完成复盘', fact.data?.note].filter(Boolean).join(' · ')
        });
      } else if (String(fact.type).startsWith('personal.')) {
        rows.push({
          kind: 'fact', fact, at: fact.at, category: 'personal',
          title: fact.data?.title || fact.data?.note || '成长时刻',
          description: fact.data?.note || '记下一个成长时刻'
        });
      }
    }
    for (const fact of completedTodos.values()) {
      rows.push({
        kind: 'fact', fact, at: fact.at, category: 'focus',
        title: fact.data?.title || fact.subject || '重点事项',
        description: '来自 Top Todo · 完成重点事项'
      });
    }
    for (const unlock of data.history || []) {
      if (String(unlock.rule_id || '') === 'return' || unlock.category === 'turning') {
        const sources = growthUnlockSources(unlock, data.catalog || []);
        const source = sources[0] || null;
        // 同一次活动可能同时留下行动事实和日程事实，标题与时间相同，只展示一条。
        const dedupeKey = `${unlock.occurred_at || ''}|${source?.title || unlock.title || ''}`;
        if (restartSeen.has(dedupeKey)) continue;
        restartSeen.add(dedupeKey);
        const gapDays = Number(unlock.data?.gapDays || unlock.gapDays || 0);
        rows.push({
          kind: 'achievement', id: String(unlock.key || ''), at: unlock.occurred_at,
          category: 'turning', title: source?.title || '恭喜重新开始',
          description: gapDays ? `间隔 ${gapDays} 天后，再次开始了一项行动` : (unlock.reason || '间隔一段时间后，再次开始了一项行动'),
          source, sources
        });
        continue;
      }
      if (!['first', 'cumulative'].includes(unlock.category)) continue;
      const rule = (data.catalog || []).find((item) => String(item.id) === String(unlock.key));
      const sources = growthUnlockSources(unlock, data.catalog || []);
      const milestone = sources[Math.min(Math.max(Number(rule?.target || 1) - 1, 0), Math.max(sources.length - 1, 0))] || null;
      rows.push({
        kind: 'achievement', id: String(unlock.key || ''), at: unlock.occurred_at,
        category: unlock.category, title: unlock.title || '成就完成',
        description: unlock.reason || '达成成就',
        source: milestone, sources
      });
    }
    return rows.sort((a, b) => (parse(b.at) || 0) - (parse(a.at) || 0));
  }

  /** 找到成就来源事实：兼容重算后的 fact_id 与历史足迹记录 ID 不一致。 */
  function findGrowthFact({ factId, kind, target, at } = {}, facts = growthData().facts || []) {
    const exact = facts.find((item) => String(item.id) === String(factId));
    if (exact) return exact;
    const sourcePage = { todo: 'todos', material: 'materials', event: 'timeline' }[kind];
    const sameSubject = (item) => target !== undefined && target !== '' && String(item.subject) === String(target);
    const sameKind = (item) => !sourcePage || growthFactSource(item)?.page === sourcePage;
    const matched = facts.find((item) => sameSubject(item) && sameKind(item));
    if (matched) return matched;
    const day = at ? String(at).slice(0, 10) : '';
    return day ? facts.find((item) => sameKind(item) && String(item.at || '').slice(0, 10) === day && String(item.data?.title || '').trim()) : null;
  }

  /**
   * 成就目录的 id 与解锁记录的 key 不一定相同：
   * 可重复获得的「重新开始」在 history 里是 return:activity:...，目录里只有 return。
   */
  function growthUnlockFor(ruleId, history = growthData().history || []) {
    const wanted = String(ruleId || '');
    const exact = history.find((item) => String(item.key) === wanted);
    if (exact) return exact;
    return history
      .filter((item) => String(item.rule_id || '') === wanted)
      .sort((a, b) => (parse(b.occurred_at) || 0) - (parse(a.occurred_at) || 0))[0] || null;
  }

  /** 成长档案：足迹来自 growth_facts 与已解锁成就；不再用原型那套 12/26/8/34。 */
  function renderGrowth() {
    const page = $('#page-growth');
    if (!page) return;
    const data = growthData();
    const facts = data.facts || [];
    const rowsAll = growthTimelineRows(data);
    const catalog = data.catalog || [];
    const unlocked = new Map((data.history || []).map((item) => [item.key, item]));
    const got = (ruleId) => growthUnlockFor(ruleId, data.history || []);
    const stats = data.stats || {};
    const values = [
      state.todos.length,
      stats.studied ?? new Set(facts.filter((fact) => fact.type === 'study.completed').map((fact) => fact.subject)).size,
      stats.reviews ?? new Set(facts.filter((fact) => fact.type === 'review.completed').map((fact) => fact.subject)).size,
      rowsAll.length
    ];
    if (!Object.hasOwn(GROWTH_CATEGORY_LABEL, state.growthCategory)) state.growthCategory = '';
    const rows = rowsAll.filter((row) => {
      if (state.growthCategory && row.category !== state.growthCategory) return false;
      return inRange(row.at, state.growthFrom, state.growthTo);
    });
    const achievementRows = catalog.filter((rule) => {
      const gotRule = got(rule.id);
      const progress = Number(rule.progress || 0);
      const target = Number(rule.target || 1);
      if (state.growthAchievement === 'got') return !!gotRule;
      if (state.growthAchievement === 'doing') return !gotRule && progress > 0;
      if (state.growthAchievement === 'locked') return !gotRule && progress === 0;
      return true;
    });
    const content = $('.app-content', page);
    if (!content) return;
    content.innerHTML = `
      ${pageHead('成长档案', '保留里程碑，也看看此刻正在积累什么')}
      <div class="growth-stats">
        ${[['重点事项', values[0]], ['学过资料', values[1]], ['完成复盘', values[2]], ['成长记录', values[3]]].map(([label, value]) => `<div class="growth-stat"><span>${label}</span><strong>${value}</strong></div>`).join('')}
      </div>
      <div class="section-title">
        <div class="tabs" data-view-group="growth">
          <button class="tab${state.growthTab === 'history' ? ' active' : ''}" data-view="history">成长足迹 <span>${rows.length}</span></button>
          <button class="tab${state.growthTab === 'achievements' ? ' active' : ''}" data-view="achievements">成就一览 <span>${catalog.filter((rule) => !!got(rule.id)).length} / ${catalog.length}</span></button>
        </div>
        <p>${data.source === 'plugin' ? '只记录已经发生的行动；历史记录不会因重算或调整阈值而消失。' : '当前显示旧库中的成长记录；安装并启用成长插件后可重算与记录时刻。'}</p>
        ${data.source === 'plugin' ? btn('全部规则', 'small ghost', 'data-live-growth-rules') : ''}
      </div>
      <div data-view-panel="history"${state.growthTab === 'history' ? '' : ' hidden'}>
        <div class="filter-card"><div class="filter-row">
          <select class="control" data-live-growth-category>
            <option value=""${!state.growthCategory ? ' selected' : ''}>全部类别</option>
            <option value="first"${state.growthCategory === 'first' ? ' selected' : ''}>首次经历</option>
            <option value="cumulative"${state.growthCategory === 'cumulative' ? ' selected' : ''}>积累进展</option>
            <option value="focus"${state.growthCategory === 'focus' ? ' selected' : ''}>重点提升</option>
            <option value="study"${state.growthCategory === 'study' ? ' selected' : ''}>学习与复盘</option>
            <option value="personal"${state.growthCategory === 'personal' ? ' selected' : ''}>成长时刻</option>
            <option value="turning"${state.growthCategory === 'turning' ? ' selected' : ''}>重新开始</option>
          </select>
          ${btn(dateLabel(state.growthFrom, state.growthTo), 'small ghost', 'data-live-growth-date')}
          <span class="spacer"></span>${btn('回收站', 'small ghost', 'data-growth-bin')}${btn('记录成长时刻', 'small', 'data-live-growth-moment')}${btn('成长设置', 'small ghost', 'data-live-growth-settings')}${btn('清空筛选', 'small ghost', 'data-live-growth-clear')}
        </div></div>
        <div class="live-scroll growth-scroll" data-live-growth-scroll="history">${rows.length ? renderGrowthTimeline(rows) : emptyState(rowsAll.length ? '这个条件下没有成长记录' : '还没有成长足迹：完成一个重点事项或记下一个成长时刻，会出现在这里。')}</div>
      </div>
      <div data-view-panel="achievements"${state.growthTab === 'achievements' ? '' : ' hidden'}>
        <div class="filter-row" style="margin-bottom:8px">
          ${[['', '全部'], ['got', '已获得'], ['doing', '进行中'], ['locked', '未解锁']].map(([value, label]) => `<button class="filter-chip${state.growthAchievement === value ? ' active' : ''}" data-live-growth-achievement="${value}">${label}</button>`).join('')}
          <span class="spacer"></span><span class="filter-count">规则只使用公开事实，不读取资料正文或邮件内容</span>
        </div>
        <div class="live-scroll growth-scroll" data-live-growth-scroll="achievements"><div class="achievement-grid">${achievementRows.length ? achievementRows.map((rule) => {
          const unlock = got(rule.id);
          const progress = Math.min(Number(rule.progress || 0), Number(rule.target || 1));
          const target = Number(rule.target || 1);
          const repeatCount = rule.id === 'return' ? rowsAll.filter((row) => row.category === 'turning').length : 0;
          const meta = repeatCount > 1
            ? `共 ${repeatCount} 次 · 最近 ${unlock?.occurred_at ? `${monthDay(parse(unlock.occurred_at))} ${clock(parse(unlock.occurred_at))}` : ''} 解锁`
            : `${Math.min(progress, target)} / ${target}${unlock && unlock.occurred_at ? ` · ${monthDay(parse(unlock.occurred_at))} 解锁` : ''}`;
          return `<article class="card achievement-card${unlock ? ' unlocked' : ''}" data-live-growth-rule="${esc(rule.id)}"><span class="achievement-icon">${unlock ? '🏅' : progress ? '◐' : '🔒'}</span><div class="row-title"><h3>${esc(rule.title)}</h3>${unlock ? tag('已获得', 'green') : progress ? tag('进行中', 'amber') : tag('未解锁', '')}</div><p>${esc(rule.description || '')}</p><div class="progress"><i style="width:${Math.round((progress / target) * 100)}%"></i></div><span class="row-meta">${meta}</span></article>`;
        }).join('') : emptyState('这个筛选下没有成就')}</div></div>
      </div>`;
    const tabs = $$('[data-view-group="growth"] .tab', content);
    tabs.forEach((tab) => tab.addEventListener('click', () => {
      state.growthTab = tab.dataset.view;
      tabs.forEach((node) => node.classList.toggle('active', node === tab));
      $$('[data-view-panel]', content).forEach((panel) => { panel.hidden = panel.dataset.viewPanel !== tab.dataset.view; });
    }));
  }

  function renderGrowthTimeline(rows) {
    const days = new Map();
    for (const row of rows) {
      const at = parse(row.at);
      if (!at) continue;
      const key = dayKey(at);
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(row);
    }
    return [...days.entries()].map(([key, list]) => {
      const date = parse(`${key}T00:00:00`);
      const week = WEEKDAYS[date.getDay()];
      return `<div class="growth-day"><div class="growth-date">${date.getMonth() + 1} 月 ${date.getDate()} 日<br>${week}</div><div class="growth-track"><span class="growth-dot"></span></div><div>`
        + list.map((row) => {
          const [label, tone] = [GROWTH_CATEGORY_LABEL[row.category] || '成长记录', GROWTH_CATEGORY_TONE[row.category] || ''];
          const at = parse(row.at);
          let source = '';
          if (row.kind === 'fact') {
            if (row.fact.type === 'personal.moment') source = btn('编辑', 'small ghost', `data-edit-moment="${esc(row.fact.id)}"`);
            else if (growthFactSource(row.fact)) source = `<button class="source-link" data-live-growth-source="${esc(row.fact.id)}">查看来源 →</button>`;
          } else if (row.source) {
            const item = row.source;
            const sourceButton = (source) => `<button class="source-link" data-live-growth-fact="${esc(source.fact_id || '')}" data-live-growth-kind="${esc(source.kind || '')}" data-live-growth-target="${esc(source.id || '')}" data-live-growth-message="${esc(source.message_id || '')}" data-live-growth-title="${esc(source.title || '')}" data-live-growth-at="${esc(source.at || '')}">${esc(source.title || source.id || '查看来源')}${source.at ? ` · ${monthDay(parse(source.at))}` : ''} →</button>`;
            const items = row.sources?.length ? row.sources : [item];
            source = `<div class="growth-sources">${items.map(sourceButton).join('')}</div>`;
          }
          const recordId = row.kind === 'fact' ? ` data-live-growth-fact-id="${esc(row.fact.id)}"` : ` data-live-growth-rule-record="${esc(row.id)}"`;
          const description = String(row.description || '').trim();
          const detail = [description && description !== String(row.title || '').trim() ? esc(description) : '', at ? clock(at) : ''].filter(Boolean).join(' · ');
          return `<article class="card growth-record"${recordId}><div class="row-title">${tag(label, tone)}<h4>${esc(String(row.title).slice(0, 60))}</h4></div><p>${detail}</p>${source}</article>`;
        }).join('') + '</div></div>';
    }).join('') || emptyState('还没有成长记录');
  }

  /** 邮件插件和主库各有一套 event.id，用 message_id 找主库里真正那条日程。 */
  function growthEventFor({ id, messageId, title, at } = {}) {
    const events = state.events || [];
    const normalize = (value) => String(value || '').replace(/^mail:/, '');
    if (messageId) {
      const matched = events.find((event) => normalize(event.message_id) === normalize(messageId));
      if (matched) return matched;
    }
    const atTime = parse(at)?.getTime();
    const candidates = title ? events.filter((event) => event.company === title) : [];
    if (candidates.length) {
      if (Number.isFinite(atTime)) {
        const closest = candidates
          .map((event) => ({ event, diff: Math.abs((parse(event.start_time || event.created_at)?.getTime() || 0) - atTime) }))
          .sort((a, b) => a.diff - b.diff)[0];
        if (closest && closest.diff <= 3 * 86400000) return closest.event;
      }
      const direct = candidates.find((event) => String(event.id) === String(id));
      if (direct) return direct;
      if (!Number.isFinite(atTime)) return candidates[0];
    }
    return null;
  }

  /** 一条成长事实真正对应的业务对象：决定「查看来源」该跳到哪个页面。 */
  function growthFactSource(fact) {
    if (!fact) return null;
    const id = String(fact.id || '');
    const subject = String(fact.subject || '');
    const type = String(fact.type || '');
    if (id.startsWith('activity:todo:') || subject.startsWith('todo:') || ['todo.completed', 'todo.created'].includes(type)) {
      return { page: 'todos', id: id.startsWith('activity:todo:') ? id.slice('activity:todo:'.length) : subject.replace(/^todo:/, ''), title: fact.data?.title || '' };
    }
    if (id.startsWith('activity:event:') || subject.startsWith('event:') || type.startsWith('interview.') || type === 'offer.received') {
      const event = growthEventFor({ id: fact.data?.eventId, messageId: fact.data?.messageId, title: fact.data?.title, at: fact.at });
      const eventId = event ? event.id : (fact.data?.eventId || (id.startsWith('activity:event:') ? id.slice('activity:event:'.length) : subject.replace(/^event:/, '')));
      return { page: 'timeline', id: String(eventId), title: fact.data?.title || '', at: fact.at, messageId: fact.data?.messageId || '' };
    }
    if (id.startsWith('activity:material:') || ['study.completed', 'study.session', 'review.completed'].includes(type)) {
      return { page: 'materials', id: subject };
    }
    return null;
  }

  function findDataNode(selector, attribute, value) {
    return [...document.querySelectorAll(selector)].find((node) => node.getAttribute(attribute) === String(value));
  }

  function navigateToPage(pageId) {
    if (PAGE_PLUGIN[pageId] && pluginDisabled(PAGE_PLUGIN[pageId])) {
      toast('该页面的插件已停用，重新启用后才能进入', true);
      return false;
    }
    const trigger = document.querySelector(`.app-nav button[data-goto="${pageId}"]`);
    if (!trigger || trigger.hidden) return false;
    trigger.click();
    return true;
  }

  function clearJumpHighlights() {
    [...document.querySelectorAll('.jump-highlight')].forEach((item) => {
      clearTimeout(item._jumpTimer);
      item.classList.remove('jump-highlight');
    });
  }

  function highlightJump(node) {
    if (!node) return;
    // 每次跳转只保留当前目标的高亮，上一次的高亮必须先清掉，
    // 否则连续查看多个来源时页面上会残留旧高亮，看起来像跳错了地方。
    clearJumpHighlights();
    clearTimeout(node._jumpTimer);
    node.classList.add('jump-highlight');
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
    node._jumpTimer = setTimeout(() => node.classList.remove('jump-highlight'), 1800);
  }

  /** 成长足迹「查看来源」：跳到具体事项、日程或资料，并高亮那一行。 */
  function openGrowthSource(factId) {
    const fact = (growthData().facts || []).find((item) => String(item.id) === String(factId));
    jumpGrowthSource(growthFactSource(fact));
  }

  /** 跳到具体事项、日程或资料，并高亮那一行。 */
  function jumpGrowthSource(source) {
    clearJumpHighlights();
    if (!source) {
      toast('这条记录没有可跳转的业务来源');
      return;
    }
    if (source.page === 'todos') {
      if (!navigateToPage('todos')) { toast('没有找到 Top Todo 页面'); return; }
      requestAnimationFrame(() => {
        let card = findDataNode('#page-todos [data-todo-id]', 'data-todo-id', source.id);
        // 老记录可能保留的是已删除事项的 UUID，按标题再找一次当前事项。
        if (!card && source.title) card = findDataNode('#page-todos [data-todo-title]', 'data-todo-title', source.title);
        if (!card) { toast('没有找到对应事项，可能已被删除'); return; }
        highlightJump(card);
      });
      return;
    }
    if (source.page === 'timeline') {
      if (!navigateToPage('timeline')) { toast('没有找到日程页面'); return; }
      const event = growthEventFor(source);
      const eventId = String(event?.id ?? source.id);
      const current = (state.events || []).find((item) => String(item.id) === eventId);
      const tab = current?.start_time
        ? document.querySelector('#page-timeline [data-view-group="schedule"][data-view="timeline"]')
        : document.querySelector('#page-timeline [data-view-group="schedule"][data-view="undated"]');
      if (tab && !tab.classList.contains('active')) tab.click();
      requestAnimationFrame(() => {
        const button = findDataNode('#page-timeline [data-live-event]', 'data-live-event', eventId);
        if (!button) { toast('没有找到对应日程，可能已被删除'); return; }
        highlightJump(button.closest('.list-row') || button);
      });
      return;
    }
    if (source.page === 'materials') {
      if (!navigateToPage('materials')) { toast('没有找到学习资料页面'); return; }
      let row = findDataNode('#page-materials [data-live-material-row]', 'data-live-material-row', source.id);
      if (!row) {
        state.materialKeyword = ''; state.materialKind = ''; state.materialLearned = ''; state.materialCompany = '';
        state.materialDateFrom = ''; state.materialDateTo = '';
        renderMaterials();
        row = findDataNode('#page-materials [data-live-material-row]', 'data-live-material-row', source.id);
      }
      if (!row) { toast('没有找到对应资料，可能已被移出目录'); return; }
      highlightJump(row);
    }
  }

  /** 成就详情 / 足迹里的「来源」：直接去对应的 Top Todo / 日程 / 资料。 */
  function openAchievementSource(reference) {
    closeDialog();
    const page = { todo: 'todos', material: 'materials', event: 'timeline' }[reference.kind];
    if (page === 'timeline') {
      const event = growthEventFor({ id: reference.target, messageId: reference.messageId, title: reference.title, at: reference.at });
      if (event) { jumpGrowthSource({ page, id: String(event.id), messageId: reference.messageId || '' }); return; }
    } else if (page) {
      if (reference.target !== undefined && reference.target !== '') {
        jumpGrowthSource({ page, id: String(reference.target), title: reference.title || '' });
        return;
      }
    }
    const fact = findGrowthFact(reference);
    if (fact) { openGrowthSource(fact.id); return; }
    toast('这条来源记录已不在成长足迹里');
  }

  function growthCatalog() {
    const data = growthData();
    if (data.catalog && data.catalog.length) return data.catalog;
    return (data.history || []).map((item) => ({ id: item.key, title: item.title, category: item.category || 'turning', description: item.reason || '', progress: 1, target: 1 }));
  }

  function openGrowthRule(id) {
    const rule = growthCatalog().find((item) => item.id === id);
    if (!rule) { toast('规则已变化，请刷新后重试', true); return; }
    const unlock = growthUnlockFor(id);
    const history = growthData().history || [];
    // 重新开始可以多次获得：来源取全部解锁记录里的来源，并按时间与标题去重。
    const occurrences = history.filter((item) => String(item.rule_id || '') === String(id) || String(item.key) === String(id));
    const seenSources = new Set();
    const sources = occurrences.flatMap((item) => growthUnlockSources(item, growthCatalog())
      .map((source) => ({ ...source, at: source.at || item.occurred_at })))
      .filter((source) => {
        const key = `${source.at || ''}|${source.title || source.id || ''}`;
        if (seenSources.has(key)) return false;
        seenSources.add(key);
        return true;
      });
    if (!sources.length && Array.isArray(rule.sources)) sources.push(...rule.sources);
    openDialog({
      title: rule.title,
      desc: `${GROWTH_CATEGORY_LABEL[rule.category] || rule.category} · ${unlock ? '已获得' : Number(rule.progress || 0) ? '进行中' : '未解锁'}${String(id) === 'return' && sources.length > 1 ? ` · 共 ${sources.length} 次` : ''}`,
      hideFooter: true,
      body: `${occurrences.map(entry => btn('撤销成就 · ' + String(entry.occurred_at || '').slice(0,10), 'small ghost', `data-revoke-growth="${esc(entry.key)}"`)).join('')}<div class="dialog-notice">${esc(rule.description || '')}</div>
        <div class="progress" style="margin:12px 0"><i style="width:${Math.round((Math.min(Number(rule.progress || 0), Number(rule.target || 1)) / Number(rule.target || 1)) * 100)}%"></i></div>
        <div class="form-grid">${field('进度', `${Math.min(Number(rule.progress || 0), Number(rule.target || 1))} / ${Number(rule.target || 1)}`)}${field('解锁时间', unlock?.occurred_at ? `${fullDay(parse(unlock.occurred_at))} ${clock(parse(unlock.occurred_at))}` : '尚未解锁')}</div>
        ${sources.length ? `<div class="section-title" style="margin-top:12px"><p>来源记录</p></div><div class="stack">${sources.map((source) => `<button class="source-link" data-live-growth-fact="${esc(source.fact_id || '')}" data-live-growth-kind="${esc(source.kind || '')}" data-live-growth-target="${esc(source.id || '')}" data-live-growth-message="${esc(source.message_id || '')}" data-live-growth-title="${esc(source.title || '')}" data-live-growth-at="${esc(source.at || '')}">${esc(source.title || source.id || '')}${source.at ? ` · ${monthDay(parse(source.at))}` : ''} →</button>`).join('')}</div>` : ''}
        <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
  }

  function openAllGrowthRules() {
    const catalog = growthCatalog();
    const unlocked = (rule) => !!growthUnlockFor(rule.id);
    openDialog({
      title: '全部成就规则',
      desc: `${catalog.length} 条公开规则 · 只使用行动事实`,
      hideFooter: true,
      body: `<div class="list-card">${catalog.map((rule) => `<div class="list-row" data-live-growth-rule="${esc(rule.id)}"><div class="row-main"><div class="row-title"><span>${esc(rule.title)}</span>${unlocked(rule) ? tag('已获得', 'green') : tag(GROWTH_CATEGORY_LABEL[rule.category] || '', '')}</div><div class="row-meta"><span>${esc(rule.description || '')}</span></div></div></div>`).join('')}</div>
        <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
  }

  function openGrowthMoment(moment = null) {
    const now = new Date();
    openDialog({
      title: moment ? '编辑成长时刻' : '记录成长时刻',
      desc: '只写下你愿意回顾的一句话，不参与任务完成判定',
      hideFooter: true,
      body: `<div class="form-grid">
        <label class="form-field full"><span>这一刻 *</span><input data-live-moment-title maxlength="80" placeholder="例如：第一次独立讲完一个项目"></label>
        <label class="form-field full"><span>补充说明</span><textarea data-live-moment-note rows="3" maxlength="2000" placeholder="发生了什么、为什么想记住"></textarea></label>
        <label class="form-field"><span>发生时间</span><input type="datetime-local" data-live-moment-at value="${esc(localInput(now.toISOString()))}"></label>
      </div>
      <div class="app-actions" style="margin-top:12px">
        <span class="filter-count">会立即出现在成长足迹，并可能解锁「成长时刻」类成就。</span>
        <span class="spacer"></span>${btn('保存', 'small primary', 'data-live-moment-save')}${btn('取消', 'small ghost', 'data-live-close')}
      </div>`
    });
    const save = $('[data-live-moment-save]');
    if (moment) {
      $('[data-live-moment-title]').value = moment.data.title || '';
      $('[data-live-moment-note]').value = moment.data.note || '';
      $('[data-live-moment-at]').value = localInput(moment.at);
      save.dataset.momentId = moment.id;
      const remove = document.createElement('button');
      remove.className = 'btn small ghost';
      remove.textContent = '删除';
      remove.onclick = async () => {
        if (!window.confirm('删除这条个人时刻？已获得的成就会保留。')) return;
        try {
          await run('growth-archive', 'growth.moment.edit', { id: moment.id, remove: true });
          closeDialog();
          await refreshPluginViews();
        } catch (error) { toast(error.message, true); }
      };
      save.before(remove);
    }
  }

  async function saveGrowthMoment() {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    const title = $('[data-live-moment-title]', dialog).value.trim();
    const note = $('[data-live-moment-note]', dialog).value.trim();
    const at = $('[data-live-moment-at]', dialog).value;
    if (!title) { toast('先写一句这一刻', true); return; }
    try {
      const id = $('[data-live-moment-save]', dialog).dataset.momentId;
      const date = at ? new Date(at).toISOString() : undefined;
      await run('growth-archive', id ? 'growth.moment.edit' : 'growth.moment', { id, title, note, occurred_at: date, at: date });
      closeDialog();
      toast('已记下这一刻');
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  function openGrowthSettings() {
    const data = growthData();
    const settings = data.settings || { enabled: true, gapDays: 7 };
    openDialog({
      title: '成长设置',
      desc: '自动记录开关、重新开始阈值与历史事实',
      hideFooter: true,
      body: `<div class="form-grid">
        <label class="form-field"><span>自动记录</span><select data-live-growth-enabled><option value="true"${settings.enabled !== false ? ' selected' : ''}>开启</option><option value="false"${settings.enabled === false ? ' selected' : ''}>关闭（保留历史）</option></select></label>
        <label class="form-field"><span>重新开始阈值（天）</span><input type="number" min="5" max="30" data-live-growth-gap value="${esc(settings.gapDays ?? 7)}"></label>
      </div>
      <div class="dialog-notice" style="margin-top:10px">阈值只影响「恭喜重新开始」的判断，不改写已有成就；关闭自动记录后新行动不再生成成长事实，历史记录与已授予成就都保留。</div>
      <div class="app-actions" style="margin-top:12px">
        ${btn('静默重算', 'small ghost', 'data-live-growth-reconcile')}
        <span class="spacer"></span>${btn('保存设置', 'small primary', 'data-live-growth-settings-save')}${btn('关闭', 'small ghost', 'data-live-close')}
      </div>`
    });
  }

  async function saveGrowthSettings() {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    const enabled = $('[data-live-growth-enabled]', dialog).value === 'true';
    const gapDays = Number($('[data-live-growth-gap]', dialog).value);
    if (!Number.isInteger(gapDays) || gapDays < 5 || gapDays > 30) { toast('阈值应为 5—30 天的整数', true); return; }
    try {
      await run('growth-archive', 'growth.settings', { enabled, gapDays });
      closeDialog();
      toast('成长设置已保存');
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function reconcileGrowth() {
    try { await run('growth-archive', 'growth.reconcile'); toast('已按当前事实静默重算'); await refreshPluginViews(); }
    catch (error) { toast(error.message, true); }
  }

  const EFFECT_GLYPHS = { A1: '✓', A2: '✦', A3: '▰', B1: '❊', B2: '◈', B3: '⚑' };
  const EFFECT_NAMES = { A1: '描边 + 一句夸', A2: '星屑迸点', A3: '进度填满 + 数字跳', B1: '彩带雨', B2: '成就卡', B3: '里程碑横幅' };
  const SCENE_LABELS = { item: '子行动完成', full: '整个 Top Todo 完成', module: '成长时刻' };

  /** 模板 key：内置效果从 id 推断，自建效果读 template_key，本地代码为空。 */
  function effectTemplate(effect) {
    if (!effect) return '';
    if (effect.template_key) return effect.template_key;
    return effect.id?.startsWith('builtin.') ? effect.id.split('.')[1].toUpperCase() : '';
  }

  /** 只有成就卡（B2）会真正渲染贴纸；没有显式选素材时默认用小纸鹤。 */
  function effectsUsingAsset(assetId) {
    return (celebrationData().effects || []).filter((effect) => {
      if (effectTemplate(effect) !== 'B2') return false;
      const bound = effect.params?.asset_id;
      return bound ? bound === assetId : assetId === 'asset_builtin_crane';
    });
  }

  function assetOf(assetId) {
    return (celebrationData().assets || []).find((asset) => asset.id === assetId) || null;
  }

  function dataUrlOf(asset) {
    return asset ? `data:${asset.mime};base64,${asset.data}` : '';
  }

  function renderEffects() {
    const page = $('#page-effects');
    if (!page) return;
    const data = celebrationData();
    const effects = data.effects || [];
    const assets = data.assets || [];
    const selected = data.selected || {};
    const installed = data.installed !== false;
    const allowCode = !!data.allowCode;
    const usable = effects.filter((effect) => effect.enabled && (effect.kind !== 'file' || allowCode));
    const eligible = (level) => usable.filter((effect) => [level, 'both'].includes(effect.level));
    const library = effects.filter((effect) => effect.kind !== 'file');
    const fileEffects = effects.filter((effect) => effect.kind === 'file');
    const scenes = ['item', 'full', 'module'].map((level) => {
      const options = eligible(level);
      const current = selected[level] || '';
      const currentEffect = effects.find((effect) => effect.id === current);
      return `<div class="list-row"><div class="row-main"><div class="row-title"><span>${SCENE_LABELS[level]}</span>${current ? tag('已启用', 'green') : tag('未绑定', '')}</div><div class="row-meta"><span>${level === 'item' ? '每完成一个小行动' : level === 'full' ? '一个 Top Todo 的主事项完成' : '解锁新成就或记下成长时刻'}${currentEffect ? ` · ${esc(currentEffect.name)}` : ''}</span></div></div>
        <select class="control" data-live-effect-select="${level}"><option value="">不播放</option>${options.map((effect) => `<option value="${esc(effect.id)}"${effect.id === current ? ' selected' : ''}>${esc(effect.name)}${effect.kind === 'file' ? '（本地代码）' : ''}</option>`).join('')}</select>
        ${currentEffect ? btn('演示', 'small ghost', `data-live-effect-preview="${esc(current)}" data-live-effect-level="${level}"`) : ''}</div>`;
    }).join('');
    const content = $('.app-content', page);
    if (!content) return;
    content.innerHTML = `
      ${pageHead('庆祝效果', '给完成的事一点回应，不让设置盖过工作本身')}
      <div class="scene-panel">
      <div class="section-title"><div><h2>场景绑定</h2><p>实际完成时按触发点播放；演示只模拟场景，不形成任务完成或成长记录。</p></div><div class="app-actions"><span class="filter-count">${installed ? '庆祝反馈已开启' : '庆祝反馈已关闭'}</span><button class="switch ${installed ? 'on' : ''}" data-live-effect-installed aria-label="庆祝反馈开关"></button></div></div>
      <div class="list-card scene-list">${scenes}</div>
      </div>
      <div class="effects-scroll">
      <div class="section-title effects-library-head">
        <div class="tabs">
          <button class="tab${state.effectsTab === 'library' ? ' active' : ''}" data-live-effect-tab="library">效果库 <span>${library.length}</span></button>
          <button class="tab${state.effectsTab === 'assets' ? ' active' : ''}" data-live-effect-tab="assets">图片素材 <span>${assets.length}</span></button>
          <button class="tab${state.effectsTab === 'advanced' ? ' active' : ''}" data-live-effect-tab="advanced">高级 · 本地效果 <span>${fileEffects.length}</span></button>
        </div>
        ${state.effectsTab === 'library' ? btn('从模板创建', 'small primary', 'data-live-effect-create') : state.effectsTab === 'assets' ? btn('导入图片', 'small primary', 'data-live-asset-import') : ''}
      </div>
      <div data-live-effect-panel="library"${state.effectsTab !== 'library' ? ' hidden' : ''}>
        <div class="effect-grid">${library.length ? library.map((effect) => {
          const key = effectTemplate(effect), asset = key === 'B2' ? assetOf(effect.params?.asset_id || 'asset_builtin_crane') : null;
          const bound = ['item', 'full', 'module'].filter((level) => selected[level] === effect.id).map((level) => SCENE_LABELS[level]);
          return `<article class="card effect-card${effect.enabled ? '' : ' disabled'}" data-template="${esc(key || 'custom')}"><div class="effect-visual tmpl-${esc(key || 'custom')}">${asset ? `<img alt="" src="${dataUrlOf(asset)}">` : `<span class="burst">${EFFECT_GLYPHS[key] || '✦'}</span>`}<span class="effect-glyph">${EFFECT_GLYPHS[key] || '✦'}</span></div><div class="row-title"><h3>${esc(effect.name)}</h3>${effect.origin === 'builtin' ? tag('内置', '') : tag('自建', 'blue')}${bound.length ? tag('使用中', 'green') : ''}</div><p>${esc(EFFECT_NAMES[key] || '自定义效果')} · ${effect.level === 'both' ? '子行动 / 完整事项' : SCENE_LABELS[effect.level] || effect.level}${effect.params?.duration ? ` · ${effect.params.duration}ms` : ''}</p><p class="effect-bind">${bound.length ? `已绑定：${bound.join('、')}` : '未绑定场景'}</p><div class="app-actions">${btn('演示', 'small ghost', `data-live-effect-preview="${esc(effect.id)}"`)}${btn('编辑', 'small ghost', `data-live-effect-edit="${esc(effect.id)}"`)}<button class="switch ${effect.enabled ? 'on' : ''}" data-live-effect-toggle="${esc(effect.id)}" aria-label="${effect.enabled ? '停用' : '启用'}${esc(effect.name)}"></button></div></article>`;
        }).join('') : emptyState('还没有效果')}</div>
      </div>
      <div data-live-effect-panel="assets"${state.effectsTab !== 'assets' ? ' hidden' : ''}>
        <div class="effect-grid">${assets.length ? assets.map((asset) => {
          const users = effectsUsingAsset(asset.id);
          const usage = asset.builtin
            ? `成就卡默认贴纸${users.length ? ` · ${users.length} 个效果在用` : ''}`
            : users.length ? `被 ${users.length} 个效果使用：${users.map((effect) => effect.name).join('、')}` : '未使用';
          const action = asset.builtin ? '<span class="filter-count">内置素材 · 不可删除</span>' : users.length ? btn('解除引用并删除', 'small ghost', `data-live-asset-detach="${esc(asset.id)}"`) : btn('删除', 'small ghost', `data-live-asset-delete="${esc(asset.id)}"`);
          return `<article class="card effect-card asset-card"><div class="asset-preview"><img alt="${esc(asset.name)}" src="${dataUrlOf(asset)}"></div><div class="row-title"><h3>${esc(asset.name)}</h3>${asset.builtin ? tag('内置', '') : tag('自建', 'blue')}</div><p>${Math.round(String(asset.data || '').length * 0.75 / 1024)} KB · ${esc(asset.mime)}</p><p class="asset-usage ${users.length ? 'used' : 'unused'}">${usage}</p><div class="app-actions">${action}</div></article>`;
        }).join('') : emptyState('还没有图片素材')}</div>
      </div>
      <div data-live-effect-panel="advanced"${state.effectsTab !== 'advanced' ? ' hidden' : ''}>
        <div class="dialog-notice">可信本地代码是高级入口：只在你自己编写或完全信任 .mjs 时开启。开启后可导入导出 meta 与 default 播放函数的文件；效果仍受层级、启停与场景绑定约束。关闭后本地代码效果会从场景绑定中移除。</div>
        <div class="filter-row" style="margin-top:10px"><span class="filter-count">允许可信本地代码</span><button class="switch ${allowCode ? 'on' : ''}" data-live-effect-code-toggle aria-label="允许可信本地代码"></button><span class="filter-count">${allowCode ? '开启中 · 演示会真实执行本地模块' : '关闭时导入与演示都不可用'}</span><span class="spacer"></span>${btn('导入 .mjs', 'small ghost', 'data-live-effect-import')}</div>
        <div class="list-card" style="margin-top:10px">${fileEffects.length ? fileEffects.map((effect) => `<div class="list-row"><div class="row-main"><div class="row-title"><span>${esc(effect.name)}</span>${tag(effect.enabled ? '已启用' : '已停用', effect.enabled ? 'green' : '')}${!allowCode ? tag('代码未启用', 'amber') : ''}</div><div class="row-meta"><span>${SCENE_LABELS[effect.level] || effect.level}</span><span>${Object.keys(effect.param_schema || {}).length ? `${Object.keys(effect.param_schema).length} 个可调参数` : esc(effect.id)}</span></div></div><div class="row-actions">${btn('演示', 'small ghost', `data-live-effect-preview="${esc(effect.id)}"`)}${btn('编辑', 'small ghost', `data-live-effect-edit="${esc(effect.id)}"`)}${btn('删除', 'small ghost', `data-live-effect-delete="${esc(effect.id)}"`)}<button class="switch ${effect.enabled ? 'on' : ''}" data-live-effect-toggle="${esc(effect.id)}" aria-label="${effect.enabled ? '停用' : '启用'}${esc(effect.name)}"></button></div></div>`).join('') : emptyState('还没有导入本地效果')}</div>
      </div>
      </div>`;
  }

  function effectParamField(key, spec, params) {
    const current = Object.prototype.hasOwnProperty.call(params || {}, key) ? params[key] : spec.default;
    const attrs = `data-live-effect-param="${esc(key)}" data-live-effect-param-type="${esc(spec.type)}"`;
    const label = `<span>${esc(spec.label || key)}</span>`;
    const help = spec.help ? `<small>${esc(spec.help)}</small>` : '';
    let control;
    if (spec.type === 'textarea') {
      control = `<textarea rows="${Number(spec.rows) || 3}" ${attrs} placeholder="${esc(spec.placeholder || '')}">${esc(current ?? '')}</textarea>`;
    } else if (spec.type === 'number') {
      control = `<input type="number" ${attrs} value="${esc(current ?? '')}"${Number.isFinite(spec.min) ? ` min="${spec.min}"` : ''}${Number.isFinite(spec.max) ? ` max="${spec.max}"` : ''}${Number.isFinite(spec.step) ? ` step="${spec.step}"` : ''}>`;
    } else if (spec.type === 'color') {
      control = `<input type="color" ${attrs} value="${esc(current || '#b07b13')}">`;
    } else if (spec.type === 'boolean') {
      control = `<select ${attrs}><option value="true"${current === true ? ' selected' : ''}>开启</option><option value="false"${current === false ? ' selected' : ''}>关闭</option></select>`;
    } else if (spec.type === 'select') {
      control = `<select ${attrs}>${(spec.options || []).map((option) => `<option value="${esc(option.value)}"${String(current) === option.value ? ' selected' : ''}>${esc(option.label || option.value)}</option>`).join('')}</select>`;
    } else {
      control = `<input ${attrs} value="${esc(current ?? '')}" placeholder="${esc(spec.placeholder || '')}">`;
    }
    return `<label class="form-field${spec.type === 'textarea' ? ' full' : ''}">${label}${control}${help}</label>`;
  }

  function openEffectEditor(id) {
    const data = celebrationData();
    state.effectEditingId = id || null;
    const effect = id ? (data.effects || []).find((row) => row.id === id) : null;
    const templates = data.templates || [];
    const assets = data.assets || [];
    const isFile = effect?.kind === 'file';
    const paramSchema = isFile && effect?.param_schema && typeof effect.param_schema === 'object' ? effect.param_schema : {};
    const paramKeys = Object.keys(paramSchema);
    const useSchema = isFile && paramKeys.length > 0;
    let templateKey = effect?.template_key || (isFile ? '' : templates[0]?.key || 'A1');
    const template = () => templates.find((row) => row.key === templateKey) || { key: templateKey, name: templateKey, level: 'item' };
    const supportsAsset = () => templateKey === 'B2';
    const body = () => `<div class="form-grid">
      <label class="form-field"><span>名称 *</span><input data-live-effect-name value="${esc(effect?.name || '')}" placeholder="例如：一句夸 + 描边"></label>
      ${isFile ? '' : `<label class="form-field"><span>模板</span><select data-live-effect-template${effect ? ' disabled' : ''}>${templates.map((row) => `<option value="${row.key}"${row.key === templateKey ? ' selected' : ''}>${esc(row.name)}（${row.level}）</option>`).join('')}</select></label>`}
      <label class="form-field"><span>触发层级</span><select data-live-effect-level-select>${optionsOf(['item', 'full', 'module', 'both'], effect?.level || template().level, (value) => value === 'both' ? '子行动 + 完整事项' : SCENE_LABELS[value] || value)}</select></label>
      ${isFile
        ? (useSchema
          ? `${paramKeys.map((key) => effectParamField(key, paramSchema[key], effect?.params || {})).join('')}<div class="dialog-notice full">参数来自这个 .mjs 的 <code>meta.params</code>；<code>help</code> 会显示成下面的说明，不需要手写 JSON。</div>`
          : `<label class="form-field full"><span>参数 JSON</span><textarea rows="7" data-live-effect-file-params spellcheck="false" placeholder='{"duration": 3200}'>${esc(JSON.stringify(effect?.params || {}, null, 2))}</textarea><small>这个文件没有声明 meta.params，暂时只能用 JSON 编辑；在 .mjs 里加上参数定义后重新导入，就会变成表单。</small></label>`)
        : `<label class="form-field"><span>时长（毫秒）</span><input type="number" min="200" max="6000" step="100" data-live-effect-duration value="${esc(effect?.params?.duration || '')}" placeholder="留空使用默认"></label>
      ${supportsAsset() ? `<label class="form-field"><span>图片素材</span><select data-live-effect-asset><option value="">使用默认纸鹤</option>${assets.map((asset) => `<option value="${esc(asset.id)}"${effect?.params?.asset_id === asset.id ? ' selected' : ''}>${esc(asset.name)}</option>`).join('')}</select></label>` : ''}`}
    </div>
    <div class="dialog-notice" style="margin-top:10px">${isFile ? '本地代码效果由 .mjs 自己负责画面；名称、触发层级和参数会保存到效果记录，导入的代码本身不会被改写。' : effect ? '已有绑定与未在表单里管理的参数会原样保留；改名不会影响绑定。' : '从模板创建只填写模板实际支持的参数；创建后仍可停用或改层级。'}</div>
    <div class="app-actions" style="margin-top:12px">
      ${isFile ? btn('更新 .mjs 代码', 'small ghost', `data-live-effect-replace="${esc(effect.id)}"`) : ''}
      ${effect && effect.origin !== 'builtin' ? btn('删除效果', 'small ghost', `data-live-effect-delete="${esc(effect.id)}"`) : ''}
      <span class="spacer"></span>${btn(effect ? '保存' : '创建', 'small primary', 'data-live-effect-save')}${btn('取消', 'small ghost', 'data-live-close')}
    </div>`;
    openDialog({ title: effect ? `编辑：${effect.name}` : '从模板创建', desc: isFile ? (useSchema ? '参数和说明由这个 .mjs 的 meta.params 提供' : '这个本地效果还没有声明参数，可用 JSON 临时编辑') : '模板参数只控制可调项，播放逻辑由客户端负责', hideFooter: true, body: body() });
    const dialog = $('#prototype-dialog');
    const templateSelect = $('[data-live-effect-template]', dialog);
    if (templateSelect && !effect) templateSelect.addEventListener('change', () => {
      templateKey = templateSelect.value;
      const grid = $('.form-grid', dialog);
      const current = $('[data-live-effect-asset]', dialog)?.closest('.form-field');
      if (supportsAsset() && !current) {
        grid.insertAdjacentHTML('beforeend', `<label class="form-field"><span>图片素材</span><select data-live-effect-asset><option value="">使用默认纸鹤</option>${assets.map((asset) => `<option value="${esc(asset.id)}">${esc(asset.name)}</option>`).join('')}</select></label>`);
      } else if (!supportsAsset() && current) current.remove();
    });
  }

  async function replaceEffectCode(id) {
    toast('选择新的 .mjs 代码…');
    try {
      const result = await run('celebration', 'effect.replaceCode', { id });
      if (result?.cancelled) return;
      await refreshPluginViews();
      toast('代码已更新，参数表单已按新文件重新生成');
      openEffectEditor(id);
    } catch (error) { toast(error.message, true); }
  }

  async function saveEffect(id) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    const name = $('[data-live-effect-name]', dialog).value.trim();
    const level = $('[data-live-effect-level-select]', dialog).value;
    const durationInput = $('[data-live-effect-duration]', dialog);
    const durationValue = durationInput ? durationInput.value.trim() : '';
    const duration = durationValue ? Number(durationValue) : null;
    if (!name) { toast('效果名称不能为空', true); return; }
    if (duration !== null && (!Number.isInteger(duration) || duration < 200 || duration > 6000)) { toast('时长应为 200—6000 毫秒', true); return; }
    if (id) {
      const existing = (celebrationData().effects || []).find((row) => row.id === id);
      const isFile = existing?.kind === 'file';
      const edits = {};
      let fileParams;
      if (isFile) {
        const schemaInputs = $$('[data-live-effect-param]', dialog);
        if (schemaInputs.length) {
          fileParams = { ...(existing?.params || {}) };
          for (const input of schemaInputs) {
            const key = input.dataset.liveEffectParam;
            const type = input.dataset.liveEffectParamType;
            const value = input.value.trim();
            if (type === 'number') {
              if (!value) { delete fileParams[key]; continue; }
              const number = Number(value);
              if (!Number.isFinite(number)) { toast(`${key} 应为数字`, true); return; }
              fileParams[key] = number;
            } else if (type === 'boolean') fileParams[key] = value === 'true';
            else fileParams[key] = value;
          }
        } else {
          const raw = $('[data-live-effect-file-params]', dialog)?.value.trim() || '{}';
          let parsed;
          try { parsed = JSON.parse(raw); } catch { toast('参数 JSON 格式不正确', true); return; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { toast('参数应是一个 JSON 对象', true); return; }
          fileParams = parsed;
        }
        if (JSON.stringify(fileParams).length > 8192) { toast('参数不能超过 8KB', true); return; }
      } else {
        edits.duration = duration;
        const asset = $('[data-live-effect-asset]', dialog);
        if (asset) edits.asset_id = asset.value || null;
      }
      try {
        await run('celebration', 'effect.update', {
          id, name, level, enabled: existing ? existing.enabled : true,
          ...(isFile ? { params: fileParams } : {}),
          ...(Object.keys(edits).length ? { parameterEdits: edits } : {})
        });
        closeDialog(); toast('效果已保存'); await refreshPluginViews();
      } catch (error) { toast(error.message, true); }
      return;
    }
    const params = {};
    if (duration !== null) params.duration = duration;
    const asset = $('[data-live-effect-asset]', dialog);
    if (asset && asset.value) params.asset_id = asset.value;
    try {
      await run('celebration', 'effect.create', { name, template_key: $('[data-live-effect-template]', dialog).value, level, params });
      closeDialog(); toast('效果已创建'); await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function setCelebrationSettings(payload, message) {
    try { await run('celebration', 'celebration.settings', payload); if (message) toast(message); await refreshPluginViews(); }
    catch (error) { toast(error.message, true); }
  }

  async function togglePreference(key) {
    if (!['reducedMotion', 'completionToasts', 'nativeNotifications'].includes(key)) return;
    const next = !(state.preferences || {})[key];
    try {
      await bridge.setPreferences({ [key]: next });
      state.preferences = { ...(state.preferences || {}), [key]: next };
      if (key === 'reducedMotion') document.documentElement.dataset.reducedMotion = String(next);
      if (key === 'completionToasts') window.workbenchCompletionToasts = next;
      if (key === 'nativeNotifications') toast(next ? 'Windows 桌面通知已开启' : 'Windows 桌面通知已关闭');
      const toggle = document.querySelector(`[data-live-pref="${key}"]`);
      if (toggle) toggle.classList.toggle('on', next);
    } catch (error) { toast(error.message, true); }
  }

  async function setPluginEnabled(id, enabled) {
    const previous = state.plugins?.[id]?.status;
    // 先让界面立即响应：宿主关闭插件可能要等在跑的邮件任务收尾，不能把页面卡在旧状态。
    if (state.plugins?.[id]) state.plugins[id].status = enabled ? 'enabled' : 'disabled';
    const switchButton = document.querySelector(`[data-live-plugin-toggle="${id}"]`);
    switchButton?.classList.toggle('on', enabled);
    applyPluginVisibility();
    if (id === 'mail-workflow') renderToday();
    toast(enabled ? '正在启用插件…' : '正在停用插件…');
    try {
      await bridge.setEnabled(id, enabled);
      toast(enabled ? '插件已启用' : '插件已停用 · 页面与入口已隐藏');
      await refreshPluginViews();
    } catch (error) {
      if (state.plugins?.[id] && previous) state.plugins[id].status = previous;
      switchButton?.classList.toggle('on', !enabled);
      applyPluginVisibility();
      if (id === 'mail-workflow') renderToday();
      toast(error.message, true);
    }
  }

  async function uninstallPlugin(id) {
    const plugin = state.plugins?.[id];
    openDialog({
      title: `卸载「${plugin?.name || id}」？`,
      desc: '卸载将移除入口并使授权失效。可选择保留插件私有数据。',
      hideFooter: true,
      body: `<div class="dialog-notice">${plugin?.origin === 'user' ? '将删除本机插件目录。当前版本不支持重新下载，请先确认你保留了原始安装包。' : '客户端保留内置副本，可在插件中心中离线恢复。'}</div>
        <label class="form-field full" style="margin-top:12px"><span>本机插件数据</span><select data-live-uninstall-data>
          <option value="false">保留（推荐）· 只关闭入口，之后可恢复</option>
          <option value="true">同时清除插件私有数据与配置</option>
        </select><small>业务库、历史通知和独立备份会保留。</small></label>
        <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('取消', 'small ghost', 'data-live-close')}${btn('确认卸载', 'small primary', `data-live-plugin-uninstall-confirm="${esc(id)}"`)}</div>`
    });
  }

  async function loadPluginStore(force = false) {
    if (state.pluginStore.status === 'loading') return;
    if (!force && state.pluginStore.status === 'ready') return;
    if (typeof bridge.pluginStoreIndex !== 'function') {
      state.pluginStore = { status: 'error', data: null, error: '当前客户端没有插件商店接口' };
      if (state.settingsTab === 'store') renderSettings();
      return;
    }
    state.pluginStore = { status: 'loading', data: state.pluginStore.data, error: '' };
    if (state.settingsTab === 'store') renderSettings();
    try {
      const data = await bridge.pluginStoreIndex();
      state.pluginStore = { status: 'ready', data, error: '' };
    } catch (error) {
      state.pluginStore = { status: 'error', data: state.pluginStore.data, error: error.message || '插件索引读取失败' };
    }
    if (state.settingsTab === 'store') renderSettings();
  }

  async function reinstallPlugin(id) {
    toast('正在重新安装插件…');
    try {
      await bridge.reinstall(id);
      // 宿主已恢复；先立刻把本页插件行的状态翻回来，避免激活邮件插件时等待历史快照造成“已卸载”假象。
      const local = state.plugins?.[id];
      if (local) { local.status = 'enabled'; local.uninstalled = false; local.enabled = true; }
      toast('插件已重新安装并启用');
      try { renderSettings(); applyPluginVisibility(); } catch { /* 完整刷新会兜底 */ }
      await refreshPluginViews();
    } catch (error) { toast(error.message, true); }
  }

  async function toggleEffect(id) {
    const effect = (celebrationData().effects || []).find((row) => row.id === id);
    if (!effect) return;
    try { await run('celebration', 'effect.update', { id, enabled: !effect.enabled }); await refreshPluginViews(); }
    catch (error) { toast(error.message, true); }
  }

  async function deleteEffect(id) {
    const effect = (celebrationData().effects || []).find((row) => row.id === id);
    const ok = await confirmDialog(`删除效果「${effect?.name || id}」？已绑定场景会改为不播放。`, '删除');
    if (!ok) return;
    try { await run('celebration', 'effect.delete', { id }); toast('效果已删除'); await refreshPluginViews(); }
    catch (error) { toast(error.message, true); }
  }

  const CELEBRATE_COLORS = ['#dfab01', '#2eaadc', '#eb5757', '#0f7b6c', '#9b6dd6', '#f2994a'];
  const CELEBRATE_PHRASES = ['这一步很稳', '又清掉一件', '进度往前挪了一点', '保持这个节奏', '把注意力留给下一件事', '今天的手感不错'];
  const CELEBRATE_DURATION = { A1: 1500, A2: 1200, A3: 2000, B1: 2500, B2: 2800, B3: 2600 };

  function celebrationReduced() {
    if (document.documentElement.dataset.reducedMotion === 'true') return true;
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function celebratePhrase() {
    return CELEBRATE_PHRASES[Math.floor(Math.random() * CELEBRATE_PHRASES.length)];
  }

  function celebrationPoint(anchor) {
    const fallback = { x: window.innerWidth / 2, y: window.innerHeight * 0.42 };
    if (!anchor) return fallback;
    const left = Number(anchor.left ?? anchor.x ?? 0), top = Number(anchor.top ?? anchor.y ?? 0);
    const width = Number(anchor.width ?? 0), height = Number(anchor.height ?? 0);
    // 触发节点可能在 await 后被重绘掉，此时 rect 全为 0；不能把它当成左上角锚点。
    if (![left, top, width, height].every(Number.isFinite) || (!left && !top && !width && !height)) return fallback;
    return {
      x: Math.min(window.innerWidth - 24, Math.max(24, left + width / 2)),
      y: Math.min(window.innerHeight - 24, Math.max(24, top + height / 2))
    };
  }

  /** 每次播放用一张独立覆盖层；关闭时统一清理动画帧、计时器与本地模块的 cleanup。 */
  function createCelebrationLayer(duration) {
    const layer = document.createElement('div');
    layer.className = 'lc-layer';
    layer.setAttribute('role', 'status');
    layer.setAttribute('aria-live', 'polite');
    document.body.append(layer);
    const cleanups = [];
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      for (const cleanup of cleanups) { try { cleanup(); } catch { /* 单个模块清理失败不影响其他 */ } }
      layer.classList.add('lc-out');
      setTimeout(() => layer.remove(), 220);
    };
    const timer = setTimeout(close, duration);
    return {
      layer,
      close,
      onClose(cleanup) { if (closed) cleanup(); else cleanups.push(cleanup); },
      canvas() {
        const canvas = document.createElement('canvas');
        canvas.className = 'lc-canvas';
        layer.append(canvas);
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const width = window.innerWidth, height = window.innerHeight;
        canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
        const ctx = canvas.getContext('2d');
        ctx.scale(ratio, ratio);
        cleanups.push(() => canvas.remove());
        return { ctx, width, height };
      }
    };
  }

  function playQuotePill(layer, point, text, duration) {
    const pill = document.createElement('div');
    pill.className = 'lc-quote';
    pill.innerHTML = `<span class="lc-check">✓</span><span>${esc(text)}</span>`;
    pill.style.left = `${point.x}px`;
    pill.style.top = `${Math.max(58, point.y - 52)}px`;
    layer.append(pill);
    requestAnimationFrame(() => pill.classList.add('in'));
    setTimeout(() => pill.classList.add('out'), Math.max(300, duration - 420));
  }

  function playSparks(layer, point, duration) {
    const canvas = layer.canvas();
    const { ctx, width, height } = canvas;
    const parts = Array.from({ length: 38 }, (_, index) => {
      const angle = Math.random() * Math.PI * 2;
      const speed = 120 + Math.random() * 360;
      return {
        x: point.x, y: point.y,
        vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 40,
        size: 2 + Math.random() * 4.2, rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 7, life: 520 + Math.random() * 520,
        gravity: 240 + Math.random() * 160, star: index % 4 === 0,
        color: CELEBRATE_COLORS[index % CELEBRATE_COLORS.length]
      };
    });
    const start = window.performance.now();
    let raf = 0;
    const frame = (now) => {
      const elapsed = now - start;
      ctx.clearRect(0, 0, width, height);
      const ring = Math.min(1, elapsed / 520);
      if (ring < 1) {
        ctx.save();
        ctx.globalAlpha = (1 - ring) * 0.75;
        ctx.strokeStyle = '#dfab01';
        ctx.lineWidth = 2.5 - ring * 1.5;
        ctx.beginPath();
        ctx.arc(point.x, point.y, 16 + ring * 84, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      for (const part of parts) {
        if (elapsed > part.life) continue;
        const t = elapsed / 1000;
        const x = part.x + part.vx * t;
        const y = part.y + part.vy * t + 0.5 * part.gravity * t * t;
        const alpha = Math.max(0, 1 - elapsed / part.life);
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(part.rot + t * part.vr);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = part.color;
        ctx.shadowColor = part.color;
        ctx.shadowBlur = 10;
        if (part.star) {
          const s = part.size * 1.7;
          ctx.beginPath();
          for (let i = 0; i < 8; i += 1) {
            const radius = i % 2 === 0 ? s : s * 0.34;
            const angle = (i / 8) * Math.PI * 2;
            ctx[i === 0 ? 'moveTo' : 'lineTo'](Math.cos(angle) * radius, Math.sin(angle) * radius);
          }
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillRect(-part.size / 2, -part.size / 2, part.size, part.size * 0.72);
        }
        ctx.restore();
      }
      if (elapsed < duration + 300) raf = requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, width, height);
    };
    raf = requestAnimationFrame(frame);
    layer.onClose(() => cancelAnimationFrame(raf));
  }

  function playProgress(layer, point, payload, duration) {
    const total = Math.max(0, Number(payload?.todo?.itemCount) || 0);
    const done = Math.max(0, Number(payload?.todo?.completedItemCount ?? total) || 0);
    const card = document.createElement('div');
    card.className = 'lc-progress';
    card.innerHTML = `<span class="lc-progress-label">${esc(payload?.todo?.name || '这一步')}</span>
      <strong class="lc-progress-num">0</strong>
      <span class="lc-progress-bar"><i></i></span>
      <small>${total > 1 ? (done >= total ? '全部小行动完成' : `${done} / ${total} 个小行动`) : '进度已填满'}</small>`;
    card.style.left = `${Math.min(window.innerWidth - 150, Math.max(150, point.x))}px`;
    card.style.top = `${Math.min(window.innerHeight - 120, Math.max(120, point.y + 34))}px`;
    layer.layer.append(card);
    requestAnimationFrame(() => card.classList.add('in'));
    const num = $('.lc-progress-num', card), bar = $('.lc-progress-bar i', card);
    const start = window.performance.now();
    const target = total || 1;
    let raf = 0;
    const frame = (now) => {
      const progress = Math.min(1, (now - start) / Math.max(600, duration * 0.62));
      const eased = 1 - Math.pow(1 - progress, 3);
      num.textContent = total ? `${Math.round(target * eased)} / ${total}` : '完成';
      bar.style.transform = `scaleX(${eased})`;
      if (progress < 1) raf = requestAnimationFrame(frame);
      else card.classList.add('done');
    };
    raf = requestAnimationFrame(frame);
    layer.onClose(() => cancelAnimationFrame(raf));
  }

  function playConfetti(layer, duration) {
    const { ctx, width, height } = layer.canvas();
    const pieces = Array.from({ length: 130 }, (_, index) => ({
      x: Math.random() * width, y: -30 - Math.random() * height * 0.7,
      vy: 130 + Math.random() * 210, sway: 12 + Math.random() * 42,
      phase: Math.random() * Math.PI * 2, rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 9, w: 4 + Math.random() * 5, h: 8 + Math.random() * 8,
      color: CELEBRATE_COLORS[index % CELEBRATE_COLORS.length],
      streamer: index % 5 === 0, delay: Math.random() * 420
    }));
    const start = window.performance.now();
    let last = start, raf = 0;
    const frame = (now) => {
      const dt = Math.min(34, now - last) / 1000;
      last = now;
      const elapsed = now - start;
      ctx.clearRect(0, 0, width, height);
      for (const piece of pieces) {
        if (elapsed < piece.delay) continue;
        piece.y += piece.vy * dt;
        piece.x += Math.sin(elapsed / 420 + piece.phase) * piece.sway * dt;
        piece.rot += piece.vr * dt;
        if (piece.y > height + 20) { piece.y = -30; piece.x = Math.random() * width; }
        ctx.save();
        ctx.translate(piece.x, piece.y);
        ctx.rotate(piece.rot);
        ctx.globalAlpha = Math.min(1, Math.max(0, (duration - elapsed) / 400));
        ctx.fillStyle = piece.color;
        if (piece.streamer) ctx.fillRect(-1.3, -piece.h / 2, 2.6, piece.h * 1.8);
        else ctx.fillRect(-piece.w / 2, -piece.h / 2, piece.w, piece.h);
        ctx.restore();
      }
      if (elapsed < duration) raf = requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, width, height);
    };
    raf = requestAnimationFrame(frame);
    layer.onClose(() => cancelAnimationFrame(raf));
  }

  function playAchievementCard(layer, effect, text, duration) {
    const asset = assetOf(effect?.params?.asset_id || 'asset_builtin_crane');
    const card = document.createElement('div');
    card.className = 'lc-achievement';
    card.innerHTML = `<span class="lc-achievement-glow"></span>
      ${asset ? `<img alt="" src="${dataUrlOf(asset)}">` : '<span class="lc-achievement-glyph">✦</span>'}
      <div><small>成就解锁</small><h3>${esc(effect?.name || '成就解锁')}</h3><p>${esc(text)}</p></div>`;
    layer.append(card);
    requestAnimationFrame(() => card.classList.add('in'));
    setTimeout(() => card.classList.add('out'), Math.max(400, duration - 460));
  }

  function playMilestoneBanner(layer, effect, text, duration) {
    const banner = document.createElement('div');
    banner.className = 'lc-banner';
    banner.innerHTML = `<span class="lc-banner-flag">⚑</span><div><small>里程碑</small><strong>${esc(effect?.name || '里程碑')}</strong></div><em>${esc(text)}</em>`;
    layer.append(banner);
    requestAnimationFrame(() => banner.classList.add('in'));
    setTimeout(() => banner.classList.add('out'), Math.max(400, duration - 460));
  }

  async function playFileEffect(layer, effect, level, payload) {
    const { token } = await bridge.effectFrame({
      id: effect.id, level, reducedMotion: celebrationReduced(),
      payload: { level, at: new Date().toISOString(), ...payload, params: effect.params || {} },
    });
    let closed = false;
    layer.onClose(() => {
      if (closed) return;
      closed = true;
      void bridge.releaseEffectFrame(token).catch(() => {});
    });
  }

  function playCelebration(level, effect, payload = {}) {
    const data = celebrationData();
    if (data.installed === false || pluginDisabled('celebration')) return;
    const template = effectTemplate(effect);
    const duration = Math.min(6000, Math.max(200, Number(effect?.params?.duration) || CELEBRATE_DURATION[template] || (effect?.kind === 'file' ? 4000 : 1800)));
    const point = celebrationPoint(payload.anchor);
    if (celebrationReduced()) {
      const layer = createCelebrationLayer(1200);
      playQuotePill(layer.layer, point, celebratePhrase(), 1200);
      return;
    }
    if (effect?.kind === 'file') {
      const layer = createCelebrationLayer(Math.max(duration, 4000) + 260);
      playFileEffect(layer, effect, level, payload).catch((error) => {
        toast(`本地效果播放失败：${error.message || error}`, true);
        playQuotePill(layer.layer, point, celebratePhrase(), 1400);
      });
      return;
    }
    const text = celebratePhrase();
    const layer = createCelebrationLayer(duration + 320);
    if (template === 'A1') playQuotePill(layer.layer, point, text, duration);
    else if (template === 'A2') playSparks(layer, point, duration);
    else if (template === 'A3') playProgress(layer, point, payload, duration);
    else if (template === 'B1') playConfetti(layer, duration);
    else if (template === 'B2') playAchievementCard(layer.layer, effect, text, duration);
    else if (template === 'B3') playMilestoneBanner(layer.layer, effect, text, duration);
    else playQuotePill(layer.layer, point, `${effect?.name || '完成'} · ${text}`, duration);
  }

  async function previewEffect(id, level) {
    const effect = (celebrationData().effects || []).find((row) => row.id === id);
    if (!effect) return;
    try {
      await run('celebration', 'effect.preview', { id, level: level || undefined });
      try { playCelebration(level || (effect.level === 'both' ? 'full' : effect.level), effect); }
      catch (error) { console.error('[celebration] 演示失败', error); toast(`演示失败：${error.message}`, true); }
    } catch (error) { toast(error.message, true); }
  }

  /* ---------------------------------------------------------------- 设置 */

  const SETTINGS_TABS = [
    ['general', '常规与外观'], ['mail', '邮箱与读取'], ['notify', '通知'],
    ['business', '业务设置'], ['data', '数据与备份'], ['plugins', '插件中心'], ['logs', '运行记录'], ['about', '关于 Archisles']
  ];

  function settingsRow(title, desc, control) {
    return `<div class="setting-row"><div><h4>${title}</h4><p>${desc}</p></div><div class="settings-control">${control}</div></div>`;
  }

  function settingsSection(title, desc, body) {
    return `<section class="card setting-section"><h3>${title}</h3><p>${desc}</p>${body}</section>`;
  }

  function timeText(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${clock(date)}`;
  }

  const LOCAL_PERMISSION_MEANINGS = {
    'storage.self': '在自己的插件空间保存数据（最多 5 MiB）',
    'ui.toast': '显示一条简短提示',
    'ui.confirm': '请求你确认一次操作',
    'ui.setActions': '在插件页顶部添加操作按钮（最多 3 个）',
    'ui.setBadge': '在左侧导航显示数字角标',
  };

  let localGuidePromise = null;
  let localBound = null;
  let localCloseBound = null;
  function localGuide() {
    localGuidePromise ||= bridge.localGuide().catch((error) => { localGuidePromise = null; throw error; });
    return localGuidePromise;
  }
  async function copyLocalText(text, message) {
    if (!text) return;
    try { await bridge.copyText(text); toast(message); }
    catch (error) { toast(error.message || '复制失败', true); }
  }
  function bindLocalDialog(handler) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    if (localBound) dialog.removeEventListener('click', localBound, true);
    if (localCloseBound) dialog.removeEventListener('close', localCloseBound);
    const closeHandler = () => {
      // 复用的对话框可能在同一轮里关闭后立即打开下一个弹窗，旧 close 事件到达时 dialog.open 仍为 true，不能清掉新绑定。
      if (dialog.open) return;
      dialog.removeEventListener('click', handler, true);
      if (localBound === handler) localBound = null;
      if (localCloseBound === closeHandler) localCloseBound = null;
    };
    localBound = handler;
    localCloseBound = closeHandler;
    dialog.addEventListener('click', handler, true);
    dialog.addEventListener('close', closeHandler);
  }
  function localStatus(p) {
    if (p.blocked) return { label: '已封禁', tone: 'red', hint: '已命中封禁清单：' + p.blocked };
    if (!p.installed) return { label: '已卸载 · 数据保留', tone: 'amber', hint: '运行副本和授权已移除，旧数据仍保留在本机。重新导入同一实例且内容未变化时，确认后会继续使用这份数据。' };
    if (p.tampered) return { label: '文件被改动，已停用', tone: 'red', hint: '快照文件被改动，需要重新导入并再次确认授权。' };
    if (!p.authorized) return { label: '授权已撤销', tone: '', hint: '需要重新导入并再次确认后才能启用；已保存的数据仍保留。' };
    if (p.enabled) return { label: '已启用', tone: 'green', hint: '' };
    return { label: '已停用', tone: '', hint: '页面和后台已停止，已保存的数据仍保留。' };
  }
  function localUsageMarkup(p) {
    const usage = Math.max(0, Number(p.usage) || 0);
    const percent = Math.min(100, Math.round(usage / 5242880 * 100));
    return `<span class="local-usage"><span class="local-usage-track"><i style="width:${percent}%"></i></span><span class="local-usage-text">${(usage / 1048576).toFixed(2)} / 5 MiB</span></span>`;
  }
  function localPluginRow(p) {
    const status = localStatus(p);
    const control = (action, title, tone = 'primary') => btn(title, 'small ' + tone, `data-community-command="${action}" data-plugin-id="${esc(p.id)}"`);
    const open = p.enabled && p.pages?.[0] ? btn('打开', 'small primary', `data-community-open="${esc(p.id + '/' + p.pages[0].id)}"`) : '';
    const enable = p.installed && p.authorized && !p.tampered && !p.blocked && !p.enabled ? control('enable', '启用') : '';
    const reimport = !p.blocked && (!p.installed || !p.authorized || p.tampered) ? btn('重新导入', 'small primary', `data-local-reimport="${esc(p.id)}"`) : '';
    const manage = btn('管理', 'small ghost', `data-local-manage="${esc(p.id)}"`);
    const problem = p.blocked || p.tampered || !p.authorized || !p.installed ? `<br><span class="local-row-hint">${esc(status.hint)}</span>` : '';
    return settingsRow(`${esc(p.name)} <span class="filter-count">v${esc(p.version)}</span> ${tag('本地', 'amber')} ${tag(status.label, status.tone)}`,
      `来源：${esc(p.localSource || '本地文件')} · 仅在本机运行，不联网、不上传。${problem}` +
      `<div class="local-row-meta">${localUsageMarkup(p)}<span>${p.pages?.length ? `${p.pages.length} 个页面` : '无页面'}</span><span>${p.permissions.length ? p.permissions.length + ' 项权限' : '无额外权限'}</span></div>`,
      `<div class="app-actions local-row-actions">${open || enable || reimport}${manage}</div>`);
  }

  function openLocalImportChooser({ reimportOf = null, onInstalled = null, onCancel = null } = {}) {
    openDialog({
      title: reimportOf ? '重新导入本地插件' : '导入本地插件', desc: '选择文件夹或 ZIP；导入前只检查文件，不会执行来稿代码。', hideFooter: true,
      body: `<div class="dialog-notice">本地插件来自本机文件，未经商店审核，仅在本机使用。请只导入你信任的来源。</div>
        <div class="app-actions" style="margin-top:12px">
          <button class="btn small primary" data-local-pick="folder">选择文件夹</button>
          <button class="btn small" data-local-pick="zip">选择 ZIP 文件</button>
          <span class="spacer"></span><button class="btn small ghost" data-local-pick="cancel">取消</button>
        </div>`,
    });
    bindLocalDialog((event) => {
      const pick = event.target.closest('[data-local-pick]');
      if (!pick) return;
      event.preventDefault();
      if (pick.dataset.localPick === 'cancel') { closeDialog(); onCancel?.(); return; }
      void runLocalInspect(pick.dataset.localPick, { reimportOf, onInstalled, onCancel });
    });
  }

  async function runLocalInspect(kind, { reimportOf = null, onInstalled = null, onCancel = null, path = null, sample = null } = {}) {
    try {
      toast('正在检查插件文件…');
      const result = await window.communityShell.request({
        type: 'localInspect', kind,
        ...(reimportOf ? { reimportOf } : {}),
        ...(path ? { path } : {}),
        ...(sample ? { sample } : {}),
      });
      if (result.status === 'cancelled') { onCancel?.(); return; }
      if (result.status === 'problems') { showLocalProblems(result, { reimportOf, onInstalled, onCancel }); return; }
      showLocalConfirm(result.candidate, { onInstalled, onCancel });
    } catch (error) { toast(error.message || '检查插件失败', true); }
  }

  function showLocalProblems(result, ctx = {}) {
    openDialog({
      title: '插件检查未通过', desc: '没有启用，也没有执行任何来稿代码。', hideFooter: true,
      body: `<div class="dialog-notice">请把下面的位置和原因一起交给制作插件的 AI 修改，然后重新导出完整的文件夹或 ZIP。</div>
        <ul class="local-problems">${result.problems.map((item) => `<li><strong>${esc(item.path)}</strong>：${esc(item.reason)}</li>`).join('')}</ul>
        ${result.submissionHint ? '<p>如果它是满足商店契约的作品，可以调整后通过插件中心「我的投稿」送审；当前为本机模拟收件。</p>' : ''}
        <div class="app-actions">
          <button class="btn small primary" data-local-copy-fix>复制修复说明</button>
          <button class="btn small" data-local-choose-again>重新选择文件</button>
          <span class="spacer"></span><button class="btn small ghost" data-local-problem-close>关闭</button>
        </div>`,
    });
    bindLocalDialog((event) => {
      if (event.target.closest('[data-local-copy-fix]')) { event.preventDefault(); void copyLocalText(result.fixText, '修复说明已复制，可发给 AI 修改'); }
      else if (event.target.closest('[data-local-choose-again]')) { event.preventDefault(); openLocalImportChooser(ctx); }
      else if (event.target.closest('[data-local-problem-close]')) { event.preventDefault(); closeDialog(); ctx.onCancel?.(); }
    });
  }

  function showLocalConfirm(candidate, ctx = {}) {
    const existing = candidate.existing;
    const changed = !existing || candidate.contentChanged;
    const keepDisabled = existing && (!candidate.dataVersionCompatible || !candidate.contentChanged);
    const permissionRows = candidate.permissions.map((row) => `<li><strong>${esc(row.name)}</strong>：${esc(row.declared || row.meaning)}${row.declared && row.declared !== row.meaning ? `<br><small>${esc(row.meaning)}</small>` : ''}</li>`).join('');
    const warnings = candidate.warnings.length ? `<h4>提交审核前需补齐</h4><ul>${candidate.warnings.map((item) => `<li>${esc(item.path)}：${esc(item.reason)}</li>`).join('')}</ul><p>这些只影响以后分享上架，不影响本地自用。</p>` : '';
    const conflict = candidate.storeConflict ? `<div class="dialog-notice">商店已安装同 ID 版本「${esc(candidate.storeConflict.name)}」${candidate.storeConflict.version ? ' v' + esc(candidate.storeConflict.version) : ''}${candidate.storeConflict.enabled ? '（当前已启用）' : ''}。确认后会先停用商店版本并清理活动会话；本地版本独立授权，不会接管商店数据。商店版本重新启用时仍按原规则校验。</div>` : '';
    const reimport = existing ? `<div class="dialog-notice">${existing.installed === false && !candidate.contentChanged
      ? '该插件当前已卸载，旧数据和实例记录仍保留。确认后会恢复同一实例、重新授权并继续使用现有数据。'
      : `将替换本地实例 ${esc(existing.instance)}：版本 ${esc(existing.version)} → ${esc(candidate.version)}；${candidate.contentChanged ? '内容已变化，需要重新确认授权' : '内容未变化'}。`}${candidate.permissionsAdded.length ? '新增权限：' + esc(candidate.permissionsAdded.join('、')) + '。' : ''}${candidate.permissionsRemoved.length ? '移除权限：' + esc(candidate.permissionsRemoved.join('、')) + '。' : ''}</div>
        ${candidate.contentChanged
    ? (candidate.dataVersionCompatible ? '' : `<p>数据版本 ${esc(existing.dataVersion)} → ${esc(candidate.dataVersion)} 不兼容，只能使用空数据试启动。</p>`)
    : '<p>内容未变化，确认后会重新授权并启用当前实例，保留现有数据。</p>'}` : '';
    openDialog({
      title: `${existing ? '确认重新导入并启用' : '确认并启用'}「${candidate.name}」？`,
      desc: `本地 · 未经商店审核 · v${candidate.version} · ${candidate.fileCount} 个文件`, hideFooter: true,
      body: `<div class="local-detail local-confirm">
          <div class="dialog-notice"><strong>此插件未经商店审核，仅在本机使用。</strong>请确认你信任它的来源，并核对下面的权限。</div>
          ${conflict}${reimport}
          <h4>插件信息</h4>
          <p>manifest.json 是插件说明，runtime.js 是后台逻辑，ui/ 里是页面文件；只有下面列出的静态文件会被复制。</p>
          <ul class="local-meta">
            <li>插件 ID：${esc(candidate.pluginId)}</li>
            <li>版本：v${esc(candidate.version)} · 数据版本 ${esc(candidate.dataVersion)}</li>
            <li>来源：${esc(candidate.sourceLabel)} · ${candidate.fileCount} 个文件 · ${(candidate.totalBytes / 1024).toFixed(1)} KiB</li>
          </ul>
          <details><summary>文件清单</summary><ul>${candidate.files.map((file) => `<li>${esc(file.path)} · ${file.size} 字节</li>`).join('')}</ul></details>
          <h4>申请的权限与说明</h4><ul class="local-permission-list">${permissionRows || '<li>无额外权限</li>'}</ul>
          ${warnings}
          ${existing && candidate.contentChanged ? `<div class="setting-row"><div><h4>数据</h4><p>默认使用空数据试启动；保留旧数据须明确勾选并通过数据版本检查。试启动失败时保留原版本与原数据。</p></div><div class="settings-control"><label><input type="checkbox" data-local-keep ${keepDisabled ? 'disabled' : ''}> 保留旧数据${keepDisabled ? '（数据版本不兼容）' : ''}</label></div></div>` : ''}
          <p class="local-confirm-error" data-local-confirm-error hidden></p>
          <div class="app-actions" data-local-error-actions hidden><button class="btn small ghost" data-local-copy-error>复制失败信息</button></div>
          <div class="app-actions" style="margin-top:4px">
            <span class="spacer"></span>
            <button class="btn small ghost" data-local-confirm-cancel>取消</button>
            <button class="btn small primary" data-local-confirm>${existing ? '确认重新导入并启用' : '确认并启用'}</button>
          </div>
        </div>`,
    });
    let failureMessage = '';
    bindLocalDialog((event) => {
      const dialog = $('#prototype-dialog');
      if (event.target.closest('[data-local-copy-error]')) {
        event.preventDefault();
        void copyLocalText(`本地插件启用失败（${candidate.pluginId} v${candidate.version}）\n${failureMessage}\n请把这条信息发给制作插件的 AI，修改后重新导出完整的文件夹或 ZIP 再导入。`, '失败信息已复制，可发给 AI 修改');
        return;
      }
      if (event.target.closest('[data-local-confirm-cancel]')) {
        event.preventDefault();
        void window.communityShell.request({ type: 'localCancel', token: candidate.token }).catch(() => {});
        closeDialog();
        ctx.onCancel?.();
        return;
      }
      const confirm = event.target.closest('[data-local-confirm]');
      if (!confirm) return;
      event.preventDefault();
      confirm.disabled = true;
      const keep = !!$('[data-local-keep]', dialog)?.checked;
      void window.communityShell.request({ type: 'localConfirm', token: candidate.token, keepOldData: keep, disableStore: !!candidate.storeConflict })
        .then(async (plugin) => {
          closeDialog();
          toast(`已启用「${plugin.name}」 · 本地 · 未经商店审核`);
          await window.communityShell.refresh(true);
          ctx.onInstalled?.(plugin);
        })
        .catch((error) => {
          confirm.disabled = false;
          failureMessage = error.message || '未能启用该插件';
          const note = $('[data-local-confirm-error]', dialog);
          if (note) { note.hidden = false; note.textContent = failureMessage; }
          const actions = $('[data-local-error-actions]', dialog);
          if (actions) actions.hidden = false;
          toast(failureMessage, true);
        });
    });
  }

  function confirmLocalUninstall(p) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
        if (value !== null) closeDialog();
      };
      openDialog({
        title: `卸载「${p.name}」？`,
        desc: '卸载会移除运行副本和授权；已保存的数据默认保留。', hideFooter: true,
        body: `<div class="dialog-notice">若只是暂时不用，建议用「停用」，之后启用即可继续使用。卸载后重新导入同一插件且内容未变化时，确认后会继续使用这份数据。</div>
          <label class="local-check"><input type="checkbox" data-local-uninstall-clear><span><strong>同时清除已保存的数据</strong><small>勾选后会删除此插件的本机数据，无法恢复。</small></span></label>
          <div class="app-actions local-dialog-actions"><span class="spacer"></span><button class="btn small ghost" data-local-remove-cancel>取消</button><button class="btn small primary" data-local-remove-confirm>确认卸载</button></div>`,
      });
      const dialog = $('#prototype-dialog');
      bindLocalDialog((event) => {
        if (event.target.closest('[data-local-remove-cancel]')) { event.preventDefault(); finish(null); closeDialog(); return; }
        if (event.target.closest('[data-local-remove-confirm]')) {
          event.preventDefault();
          finish($('[data-local-uninstall-clear]', dialog)?.checked === true);
        }
      });
      dialog.addEventListener('close', () => finish(null), { once: true });
    });
  }
  async function runLocalDetailAction(p, action, value = false, clear = false) {
    try {
      await window.communityShell.configure(p.id, action, value, clear);
      if (action === 'uninstall') {
        closeDialog();
        toast(clear ? `已卸载「${p.name}」并清除数据` : `已卸载「${p.name}」，数据已保留，可重新导入继续使用`);
        return;
      }
      if (action === 'clear') { closeDialog(); toast(`已清除「${p.name}」的数据`); return; }
      if (action === 'revoke') toast('已撤销授权，数据仍保留');
      if (action === 'enable') toast(`已启用「${p.name}」`);
      if (action === 'disable') toast(`已停用「${p.name}」`);
      const fresh = await window.communityShell.request({ type: 'details', pluginId: p.id });
      localDetailsDialog(fresh);
    } catch (error) { toast(error.message || '操作失败', true); }
  }
  function localDetailsDialog(p) {
    const status = localStatus(p);
    const usage = Math.max(0, Number(p.usage) || 0);
    const permissionRows = (p.permissions || []).map((name) => `<li><strong>${esc(name)}</strong>：${esc(LOCAL_PERMISSION_MEANINGS[name] || '')}</li>`).join('');
    const audit = (p.audit || []).map((row) => `<p>${esc(timeText(row.at) + ' · ' + row.request + ' · ' + row.result)}</p>`).join('');
    const logs = (p.logs || []).map((row) => `<p>${esc(timeText(row.at) + ' · ' + row.message)}</p>`).join('');
    const canOpen = p.enabled && p.pages?.[0];
    const canEnable = p.installed && p.authorized && !p.tampered && !p.blocked && !p.enabled;
    const canDisable = p.enabled;
    const canReimport = !p.blocked;
    const canClear = usage > 0;
    const canRevoke = p.installed && p.authorized && !p.tampered && !p.blocked;
    const canUninstall = p.installed;
    const canApply = p.installed && p.authorized && !p.tampered && !p.blocked && p.pluginId !== 'review-console';
    const primary = [];
    if (canOpen) primary.push(btn('打开插件', 'small primary', `data-local-detail-open="${esc(p.id + '/' + p.pages[0].id)}"`));
    if (canEnable) primary.push(btn('启用', 'small primary', 'data-local-detail-action="enable"'));
    if (canApply) primary.push(btn('申请上架', 'small', 'data-local-detail-apply="1"'));
    const secondary = [];
    if (canDisable) secondary.push(btn('停用', 'small ghost', 'data-local-detail-action="disable"'));
    if (canReimport) secondary.push(btn('重新导入', 'small ghost', 'data-local-detail-action="reimport"'));
    if (canClear) secondary.push(btn('清除数据', 'small ghost', 'data-local-detail-action="clear"'));
    if (canRevoke) secondary.push(btn('撤销授权', 'small ghost', 'data-local-detail-action="revoke"'));
    if (canUninstall) secondary.push(btn('卸载', 'small ghost', 'data-local-detail-action="uninstall"'));
    const primaryRows = primary.join('') || (secondary.length ? '' : '<span class="local-action-empty">当前没有可执行的启用操作</span>');
    openDialog({
      title: `${p.name} · 插件管理`, desc: `本地 · 未经商店审核 · v${p.version} · ${status.label}`, hideFooter: true,
      body: `<div class="local-detail">
        ${status.hint ? `<div class="dialog-notice local-status-notice">${esc(status.hint)}</div>` : ''}
        <div class="local-detail-stats">
          <div><span>当前状态</span><strong>${esc(status.label)}</strong></div>
          <div><span>本机数据</span><strong>${(usage / 1048576).toFixed(2)} / 5 MiB</strong></div>
          <div><span>页面数量</span><strong>${p.pages?.length || 0}</strong></div>
        </div>
        <dl class="local-detail-meta">
          <div><dt>来源</dt><dd>${esc(p.localSource || '本地文件')}</dd></div>
          <div><dt>插件 ID</dt><dd>${esc(p.pluginId || p.id)}</dd></div>
        </dl>
        <h4>已确认权限</h4>
        <ul class="local-permission-list">${permissionRows || '<li>无额外权限</li>'}</ul>
        ${primaryRows ? `<h4>常用操作</h4><div class="local-action-group">${primaryRows}</div>` : ''}
        ${secondary.length ? `<details class="local-more-actions"><summary>更多操作（${secondary.length}）</summary><div class="local-action-group local-action-secondary">${secondary.join('')}</div></details>` : ''}
        ${(audit || logs) ? `<details class="local-audit"><summary>运行记录与审计</summary>${audit ? `<h4>调用审计</h4>${audit}` : ''}${logs ? `<h4>插件日志</h4>${logs}` : ''}</details>` : ''}
      </div>`,
    });
    bindLocalDialog(async (event) => {
      const applyButton = event.target.closest('[data-local-detail-apply]');
      if (applyButton) {
        event.preventDefault();
        const source = { kind: 'local', instance: p.id, label: `本地插件 · ${p.name} v${p.version}` };
        closeDialog();
        await openSubmissionFlow({ source });
        return;
      }
      const openButton = event.target.closest('[data-local-detail-open]');
      if (openButton) {
        event.preventDefault();
        const [id, pageId] = openButton.dataset.localDetailOpen.split('/');
        closeDialog();
        await window.communityShell.open(id, { pageId });
        return;
      }
      const actionButton = event.target.closest('[data-local-detail-action]');
      if (!actionButton) return;
      event.preventDefault();
      if (actionButton.disabled) return;
      const action = actionButton.dataset.localDetailAction;
      if (action === 'reimport') { closeDialog(); openLocalImportChooser({ reimportOf: p.id }); return; }
      if (action === 'uninstall') {
        const clear = await confirmLocalUninstall(p);
        if (clear === null) return;
        await runLocalDetailAction(p, 'uninstall', false, clear);
        return;
      }
      if (action === 'clear') {
        if (!(await window.workbenchLiveData.confirmCommunityClear(p.name))) return;
        await runLocalDetailAction(p, 'clear');
        return;
      }
      await runLocalDetailAction(p, action);
    });
  }

  async function copyLocalGuide() {
    try {
      const guide = await localGuide();
      await copyLocalText(guide.guide, '开发说明已复制，可粘贴给支持生成文件的 AI 工具');
    } catch (error) { toast(error.message || '开发说明读取失败', true); }
  }

  async function openLocalGuide() {
    let guide;
    try { guide = await localGuide(); }
    catch (error) { toast(error.message || '开发说明读取失败', true); return; }
    const state = { step: 1, idea: guide.exampleIdea, installed: false, plugin: null };
    const render = () => {
      const total = 5;
      const steps = {
        1: `<h4>第 1 步 · 写下想法</h4><p>用一句话写下你想让插件做什么。之后可以改成你自己的需求，也可以直接用示例体验完整流程。</p>
          <label class="form-field full"><span>你的想法</span><textarea class="control" data-local-guide-idea rows="4">${esc(state.idea)}</textarea></label>
          <div class="app-actions"><span class="spacer"></span><button class="btn small ghost" data-local-guide-skip>跳过</button><button class="btn small primary" data-local-guide-next>下一步：复制给 AI</button></div>`,
        2: `<h4>第 2 步 · 复制给 AI</h4><p>下面是一整段可以直接发给外部 AI 的请求（包含你的想法和完整开发说明）。点击复制后，粘贴给能生成文件的 AI 工具。</p>
          <textarea class="control local-guide-preview" data-local-guide-preview readonly rows="10">${esc(state.idea.trim() + '\n\n' + guide.guide)}</textarea>
          <p>本说明只在点击“复制”时写入本机剪贴板，不会自动上传你的想法或工作台数据。</p>
          <div class="app-actions"><button class="btn small ghost" data-local-guide-prev>上一步</button><button class="btn small primary" data-local-guide-copy>复制给 AI</button><button class="btn small" data-local-guide-next>下一步：拿回文件</button><button class="btn small ghost" data-local-guide-skip>跳过</button></div>`,
        3: `<h4>第 3 步 · 拿回成品文件</h4><p>请让 AI 交付一个<strong>文件夹</strong>，或一个可以直接下载的 <strong>ZIP</strong>；文件夹或 ZIP 的顶层应直接包含 manifest.json。</p>
          <p>如果它只给了代码或片段，点击下面的按钮，把补充要求发给它。</p>
          <div class="app-actions"><button class="btn small ghost" data-local-guide-supplement-toggle>只有代码怎么办</button></div>
          <div data-local-guide-supplement hidden><textarea class="control local-guide-preview" readonly rows="4">${esc(guide.supplement)}</textarea><div class="app-actions"><button class="btn small primary" data-local-guide-copy-supplement>复制这段要求</button></div></div>
          <div class="app-actions"><button class="btn small ghost" data-local-guide-prev>上一步</button><span class="spacer"></span><button class="btn small ghost" data-local-guide-skip>跳过</button><button class="btn small primary" data-local-guide-next>下一步：导入并试用</button></div>`,
        4: `<h4>第 4 步 · 导入并试用</h4><p>拿到文件夹或 ZIP 后，在下面导入。检查通过后核对权限并点“确认并启用”。</p>
          <div class="app-actions"><button class="btn small primary" data-local-guide-import>选择文件夹或 ZIP</button><button class="btn small" data-local-guide-sample>没有现成文件？导入内置示例试试</button></div>
          <p>如果检查未通过，会显示位置和原因，并提供“复制修复说明”——把它发给 AI 修改后重新导出完整包即可。</p>
          ${state.installed ? '<div class="dialog-notice">已启用，可以打开试用了。</div>' : ''}
          <div class="app-actions"><button class="btn small ghost" data-local-guide-prev>上一步</button><span class="spacer"></span><button class="btn small ghost" data-local-guide-skip>跳过</button></div>`,
        5: `<h4>第 5 步 · 你可以自己决定是否分享</h4><p>自用已经足够：现在就可以在左侧导航使用刚导入的插件。</p>
          <p>以后想分享，可点「申请上架」核对公开内容；当前先写入本机模拟收件，不会联网或上传任何内容。</p>
          <div class="dialog-notice">读书计数器自检：点两次“加一本”，再点一次“撤销上一次”，应显示 1 本；关闭页面重新打开，仍应显示 1 本。</div>
          <div class="app-actions"><button class="btn small ghost" data-local-guide-prev>上一步</button><span class="spacer"></span><button class="btn small" data-local-guide-apply ${state.plugin ? '' : 'disabled'}>申请上架</button><button class="btn small primary" data-local-guide-done>开始使用</button></div>`,
      };
      openDialog({ title: '第一次做插件', desc: `第 ${state.step} / ${total} 步 · 不需要懂编程，按步骤让外部 AI 做出成品，再导入本机试用`, hideFooter: true,
        body: `<div class="local-guide">${steps[state.step]}</div>` });
      bindLocalDialog(onGuideClick);
    };
    const advance = (step) => { state.step = step; render(); };
    const afterInstall = (plugin) => { state.installed = true; state.plugin = plugin || state.plugin; state.step = 5; render(); };
    const backToGuide = () => render();
    const onGuideClick = (event) => {
      const target = event.target;
      if (target.closest('[data-local-guide-skip]') || target.closest('[data-local-guide-done]')) { event.preventDefault(); closeDialog(); return; }
      if (target.closest('[data-local-guide-prev]')) { event.preventDefault(); advance(Math.max(1, state.step - 1)); return; }
      if (target.closest('[data-local-guide-next]')) {
        event.preventDefault();
        if (state.step === 1) state.idea = ($('[data-local-guide-idea]')?.value || '').trim() || guide.exampleIdea;
        advance(Math.min(4, state.step + 1));
        return;
      }
      if (target.closest('[data-local-guide-copy]')) { event.preventDefault(); void copyLocalText(state.idea.trim() + '\n\n' + guide.guide, '已复制，可粘贴给 AI'); return; }
      if (target.closest('[data-local-guide-supplement-toggle]')) { event.preventDefault(); const box = $('[data-local-guide-supplement]'); if (box) box.hidden = !box.hidden; return; }
      if (target.closest('[data-local-guide-copy-supplement]')) { event.preventDefault(); void copyLocalText(guide.supplement, '补充要求已复制'); return; }
      if (target.closest('[data-local-guide-import]')) { event.preventDefault(); openLocalImportChooser({ onInstalled: afterInstall, onCancel: backToGuide }); return; }
      if (target.closest('[data-local-guide-sample]')) { event.preventDefault(); void runLocalInspect('sample', { onInstalled: afterInstall, onCancel: backToGuide }); return; }
      if (target.closest('[data-local-guide-apply]')) {
        event.preventDefault();
        const plugin = state.plugin;
        if (!plugin) { toast('请先导入并启用一个本地插件', true); return; }
        closeDialog();
        void openSubmissionFlow({ source: { kind: 'local', instance: plugin.id, label: `本地插件 · ${plugin.name} v${plugin.version}` } });
        return;
      }
    };
    render();
  }

  /* ------------------------------ 投稿与本地审核 ------------------------------ */

  const SUBMISSION_STATUS_META = {
    checking: ['检查中', 'blue'],
    pending_review: ['待审核', 'amber'],
    needs_changes: ['需修改', 'amber'],
    reviewing: ['审核中', 'blue'],
    rejected: ['已拒绝', 'red'],
    approved_pending_release: ['已通过，待发布', 'green'],
    withdrawn: ['已撤回', ''],
    published: ['已上架', 'green'],
  };
  let prGuidePromise = null;
  let submissionInputHandler = null;
  let submissionChangeHandler = null;
  let submissionInputDialog = null;

  function submissionRequest(message) {
    return window.communityShell.request(message);
  }
  function prGuideData() {
    prGuidePromise ||= bridge.prGuide().catch((error) => { prGuidePromise = null; throw error; });
    return prGuidePromise;
  }
  function submissionStatusTag(status, label) {
    const [text, tone] = SUBMISSION_STATUS_META[status] || [label || status, ''];
    return tag(esc(label || text), tone);
  }
  function clearSubmissionInputBinding() {
    if (submissionInputDialog) {
      if (submissionInputHandler) submissionInputDialog.removeEventListener('input', submissionInputHandler);
      if (submissionChangeHandler) submissionInputDialog.removeEventListener('change', submissionChangeHandler);
    }
    submissionInputDialog = null;
    submissionInputHandler = null;
    submissionChangeHandler = null;
  }
  function bindSubmissionInputs(handler) {
    const dialog = $('#prototype-dialog');
    if (!dialog) return;
    clearSubmissionInputBinding();
    submissionInputDialog = dialog;
    submissionInputHandler = (event) => handler(event, 'input');
    submissionChangeHandler = (event) => handler(event, 'change');
    dialog.addEventListener('input', submissionInputHandler);
    dialog.addEventListener('change', submissionChangeHandler);
  }

  function submissionSourceCandidates() {
    return (window.communityShell?.list() || []).filter((p) => p.local && p.installed && p.authorized
      && !p.blocked && !p.tampered && p.pluginId !== 'review-console');
  }
  function submissionWizardDraft(wiz) {
    const source = wiz.source || {};
    return {
      pluginId: wiz.candidate?.pluginId || wiz.submission?.pluginId || '',
      name: wiz.candidate?.name || wiz.submission?.name || '',
      version: wiz.candidate?.version || wiz.submission?.version || '',
      releaseNotes: wiz.form.releaseNotes || '',
      publicNote: wiz.form.publicNote || '',
      privateNotes: wiz.form.privateNotes || '',
      channel: wiz.channel,
      packageSource: wiz.source ? { kind: source.kind || 'local', instance: source.instance || '', path: source.path || '', label: source.label || '' } : null,
    };
  }
  async function saveSubmissionWizardDraft(wiz, { silent = false } = {}) {
    const draft = submissionWizardDraft(wiz);
    if (!draft.pluginId && !draft.releaseNotes && !draft.publicNote && !draft.privateNotes && !draft.packageSource) return null;
    try {
      const saved = await submissionRequest({ type: 'submissionDraftSave', ...(wiz.draftId ? { id: wiz.draftId } : {}), draft });
      wiz.draftId = saved.id;
      if (!silent) toast('草稿已保存在本机，不会上传');
      return saved;
    } catch (error) {
      if (!silent) toast(error.message || '保存草稿失败', true);
      return null;
    }
  }
  function scheduleSubmissionDraft(wiz) {
    clearTimeout(wiz.saveTimer);
    wiz.saveTimer = setTimeout(() => { void saveSubmissionWizardDraft(wiz, { silent: true }); }, 500);
  }

  function submissionSummaryMarkup(candidate) {
    return `<div class="submission-summary">
      <div class="submission-summary-head"><strong>${esc(candidate.name)}</strong><span class="filter-count">v${esc(candidate.version)}</span></div>
      <dl class="local-detail-meta">
        <div><dt>插件 ID</dt><dd>${esc(candidate.pluginId)}</dd></div>
        <div><dt>公开署名</dt><dd>${esc(candidate.author)}</dd></div>
        <div><dt>摘要</dt><dd>${esc(candidate.description)}</dd></div>
        <div><dt>来源</dt><dd>${esc(candidate.sourceLabel || '已检查的投稿包')}</dd></div>
        <div><dt>包摘要</dt><dd>${candidate.fileCount} 个文件 · ${(candidate.totalBytes / 1024).toFixed(1)} KiB · sha256 ${esc(candidate.sha256.slice(0, 16))}…</dd></div>
      </dl>
      <h4>公开权限与用途</h4>
      <ul class="local-permission-list">
        ${(candidate.permissionRows || []).map((row) => `<li><strong>${esc(row.name)}</strong>：${esc(row.purpose || '未说明')}</li>`).join('')
          || '<li>无额外权限</li>'}
        ${(candidate.grantRows || []).map((row) => `<li><strong>${esc(row.name)}</strong>：${esc(row.purpose || '未说明')}</li>`).join('')}
        ${(candidate.exportRows || []).map((row) => `<li><strong>只读导出 ${esc(row.name)}</strong>：${esc(row.description || '')}（字段：${esc((row.fields || []).join('、'))}）</li>`).join('')}
      </ul>
      <details><summary>自动检查（${(candidate.checks || []).length} 项）与文件清单</summary>
        <ul class="submission-check-list">${(candidate.checks || []).map((row) => `<li>${esc(row.label)}：${row.status === 'pass' ? '通过' : '未通过'} · ${esc(row.note || '')}</li>`).join('')}</ul>
        <ul class="submission-file-list">${(candidate.files || []).slice(0, 80).map((file) => `<li>${esc(file.path)} · ${file.size} 字节</li>`).join('')}${(candidate.files || []).length > 80 ? '<li>其余文件已收进投稿包</li>' : ''}</ul>
      </details>
      <details><summary>README 摘要（公开）</summary><pre class="submission-pre">${esc(candidate.readmeExcerpt || '')}</pre></details>
    </div>`;
  }

  async function openSubmissionFlow({ channel = 'page', source = null, submission = null, draft = null } = {}) {
    const wiz = {
      mode: submission ? 'revise' : 'submit',
      channel: draft?.channel === 'pr' ? 'pr' : channel === 'pr' ? 'pr' : 'page',
      submission,
      draftId: draft?.id || null,
      step: 1,
      source: source || null,
      candidate: null,
      problems: null,
      fixText: '',
      error: '',
      busy: false,
      email: '',
      code: '',
      devCode: '',
      auth: null,
      guide: null,
      requestKey: crypto.randomUUID(),
      form: {
        releaseNotes: draft?.releaseNotes || '',
        publicNote: draft?.publicNote || '',
        privateNotes: draft?.privateNotes || '',
      },
      saveTimer: null,
    };
    if (draft?.packageSource?.kind === 'local' && draft.packageSource.instance && !wiz.source) {
      wiz.source = { kind: 'local', instance: draft.packageSource.instance, label: draft.packageSource.label || '草稿来源' };
    }
    if (wiz.channel === 'pr') {
      try { wiz.guide = await prGuideData(); }
      catch (error) { wiz.error = error.message || 'PR 指南读取失败'; }
    }
    try {
      const session = await submissionRequest({ type: 'submissionAuthSession' });
      wiz.auth = session?.publisherId ? session : null;
    } catch { wiz.auth = null; }

    const totalSteps = () => (wiz.channel === 'pr' ? 3 : 4);
    const stepTitle = () => {
      if (wiz.step === 1) return wiz.mode === 'revise' ? '选择修改后的包' : '选择要分享的插件';
      if (wiz.step === 2) return '核对公开内容与私密材料';
      if (wiz.channel === 'pr') return '写入确认协议';
      if (wiz.step === 3) return '验证作者身份';
      return '最终确认提交';
    };

    const inspectSource = async (nextSource) => {
      wiz.busy = true; wiz.problems = null; wiz.fixText = ''; wiz.error = ''; wiz.source = nextSource; render();
      try {
        const result = await submissionRequest({
          type: 'submissionInspect', kind: nextSource.kind,
          ...(nextSource.kind === 'local' ? { instance: nextSource.instance } : {}),
        });
        wiz.busy = false;
        if (result.status === 'cancelled') { wiz.source = null; render(); return; }
        if (result.status === 'problems') {
          wiz.problems = result.problems; wiz.fixText = result.fixText || ''; wiz.candidate = null; wiz.source = null; render(); return;
        }
        wiz.candidate = result.candidate;
        wiz.source = { kind: nextSource.kind, instance: nextSource.instance || '', path: nextSource.path || '', label: result.candidate.sourceLabel };
        if (wiz.mode === 'revise' && result.candidate.pluginId !== wiz.submission.pluginId) {
          wiz.error = `重交包的插件 ID（${result.candidate.pluginId}）与原申请（${wiz.submission.pluginId}）不一致，请重新选择。`;
          return;
        }
        wiz.step = 2;
        render();
      } catch (error) {
        wiz.busy = false; wiz.error = error.message || '检查投稿包失败'; render();
      }
    };

    const resetSource = () => {
      if (wiz.candidate?.token) void submissionRequest({ type: 'submissionCancel', token: wiz.candidate.token }).catch(() => {});
      wiz.candidate = null; wiz.source = null; wiz.step = 1; wiz.error = ''; wiz.problems = null; render();
    };

    const render = () => {
      let body = '';
      const commonHeader = wiz.mode === 'revise'
        ? `<div class="dialog-notice">正在修改申请 ${esc(wiz.submission.id)}（${esc(wiz.submission.name)} · 第 ${wiz.submission.revision} 轮）：修订会保留旧意见与审核记录，重新进入待审核。</div>`
        : '';
      const errorBlock = wiz.error ? `<div class="dialog-notice">${esc(wiz.error)}</div>` : '';
      const problemsBlock = wiz.problems ? `<div class="dialog-notice"><strong>插件检查未通过，尚未收件。</strong><ul class="local-problems">${wiz.problems.map((item) => `<li><strong>${esc(item.path)}</strong>：${esc(item.reason)}</li>`).join('')}</ul></div>
        <div class="app-actions"><button class="btn small ghost" data-sub-action="copy-fix">复制修复说明</button></div>` : '';

      if (wiz.step === 1) {
        const candidates = submissionSourceCandidates();
        const draftHint = draft && wiz.draftId && !wiz.source ? `<div class="dialog-notice">已恢复草稿。草稿不保存包副本，请重新选择 ZIP 或文件夹以确认最新内容。</div>` : '';
        body = `<div class="local-detail submission-dialog">
          <div class="dialog-notice">${wiz.channel === 'pr'
            ? 'GitHub PR 入口会先检查包，再按写入确认协议生成<strong>本地待提交文件夹</strong>；不会自动联网或创建 PR。'
            : '页面投稿当前用<strong>本机模拟收件</strong>：只有点击「提交审核」才写入本机收件目录，不会联网或写 GitHub。'}</div>
          ${commonHeader}${draftHint}${errorBlock}${problemsBlock}
          ${wiz.busy ? '<div class="submission-loading">正在检查插件包，不执行来稿代码…</div>' : `
          <h4>从已导入的本地插件选择</h4>
          <div class="submission-source-list">${candidates.length ? candidates.map((p) => `
            <div class="submission-source-row">
              <div><strong>${esc(p.name)}</strong> <span class="filter-count">v${esc(p.version)}</span>
                <small>${esc(p.pluginId)} · ${esc(p.localSource || '本地文件')}</small></div>
              <button class="btn small primary" data-sub-action="pick-source" data-kind="local" data-instance="${esc(p.id)}">选择</button>
            </div>`).join('') : '<p>还没有已启用的本地插件；也可以直接选择 ZIP 或文件夹，无需先安装。</p>'}</div>
          <h4>直接选择包</h4>
          <p>只检查文件，不执行来稿代码；投稿与本地自用状态相互独立。</p>
          <div class="app-actions">
            <button class="btn small" data-sub-action="pick-source" data-kind="zip">选择 ZIP 文件</button>
            <button class="btn small" data-sub-action="pick-source" data-kind="folder">选择文件夹</button>
          </div>`}
          <div class="app-actions"><span class="spacer"></span><button class="btn small ghost" data-sub-action="close">取消</button></div>
        </div>`;
      } else if (wiz.step === 2) {
        body = `<div class="local-detail submission-dialog">
          ${commonHeader}${errorBlock}
          ${submissionSummaryMarkup(wiz.candidate)}
          <h4>公开内容</h4>
          <label class="form-field full"><span>公开更新日志${wiz.mode === 'revise' ? '（建议填写）' : '（更新版本必填）'}</span>
            <textarea class="control" data-sub-field="releaseNotes" rows="3" placeholder="例如：修复关闭后未记住记录的问题">${esc(wiz.form.releaseNotes)}</textarea></label>
          <label class="form-field full"><span>公开说明（可选，会出现在条目和 PR 说明中）</span>
            <textarea class="control" data-sub-field="publicNote" rows="2" placeholder="一句话说明用途或本次变更">${esc(wiz.form.publicNote)}</textarea></label>
          ${wiz.channel === 'page' ? `<div class="submission-private-box">
            <h4>私密材料（仅作者与维护者可见）</h4>
            <p>邮箱在下一步验证；这里填写给审核员看的测试步骤或私密说明。不会进入条目 JSON、公开 PR 或商店索引。</p>
            <label class="form-field full"><span>测试步骤 / 私密说明</span>
              <textarea class="control" data-sub-field="privateNotes" rows="3" placeholder="例如：点两次加一本，再点撤销，关闭重开应显示 1">${esc(wiz.form.privateNotes)}</textarea></label>
          </div>` : '<div class="dialog-notice">GitHub PR 是公开入口：私密测试说明不会被填写或导出，请勿在公开文件中放入个人信息。</div>'}
          <div class="app-actions">
            <button class="btn small ghost" data-sub-action="reselect">重新选择来源</button>
            <button class="btn small ghost" data-sub-action="save-draft">存为草稿</button>
            <span class="spacer"></span>
            <button class="btn small primary" data-sub-action="next">${wiz.channel === 'pr' ? '下一步：写入确认' : '下一步：验证邮箱'}</button>
          </div>
        </div>`;
      } else if (wiz.channel === 'pr') {
        const items = wiz.guide?.items || [];
        body = `<div class="local-detail submission-dialog">
          ${commonHeader}${errorBlock}
          ${submissionSummaryMarkup(wiz.candidate)}
          <h4>GitHub PR 写入确认协议（版本 ${esc(wiz.guide?.version || '')}）</h4>
          <ol class="submission-protocol">${items.map((item) => `<li><strong>${esc(item.title)}</strong><span>${esc(item.detail)}</span></li>`).join('')}</ol>
          <div class="dialog-notice">确认后只在本机生成待提交文件夹（ZIP、同名条目 JSON、README、公开投稿说明、确认记录）；不会创建 GitHub PR，也不会伪造写入成功。</div>
          <label class="local-check"><input type="checkbox" data-pr-confirm><span><strong>我已阅读并同意写入确认协议</strong><small>确认拥有分发授权，公开文件中不含邮箱、验证码、私密说明或密钥。</small></span></label>
          <div class="app-actions">
            <button class="btn small ghost" data-sub-action="prev">上一步</button>
            <button class="btn small ghost" data-sub-action="save-draft">存为草稿</button>
            <span class="spacer"></span>
            <button class="btn small primary" data-sub-action="pr-export">确认并生成 PR 投稿包</button>
          </div>
        </div>`;
      } else if (wiz.step === 3) {
        const verified = !!wiz.auth?.publisherId;
        body = `<div class="local-detail submission-dialog">
          ${commonHeader}${errorBlock}
          ${verified ? `<div class="dialog-notice"><strong>已通过本地模拟邮箱验证</strong><br>${esc(wiz.auth.emailMasked)} · 发布者 ID ${esc(wiz.auth.publisherId)}</div>
            <div class="app-actions"><button class="btn small ghost" data-sub-action="auth-logout">更换邮箱</button></div>` : `
          <div class="dialog-notice">首次投稿需要验证邮箱，方便以后修改、撤回和绑定发布者。当前为<strong>本地模拟验证</strong>，不会发送真实邮件，验证码只显示在本机界面。</div>
          <label class="form-field full"><span>邮箱</span><input class="control" type="email" data-sub-email value="${esc(wiz.email)}" placeholder="name@example.com"></label>
          <div class="app-actions"><button class="btn small" data-sub-action="auth-request">获取本地模拟验证码</button></div>
          ${wiz.devCode ? `<div class="dialog-notice">本地模拟验证码：<strong>${esc(wiz.devCode)}</strong>（仅本机演示）</div>` : ''}
          <label class="form-field full"><span>验证码</span><input class="control" inputmode="numeric" data-sub-code value="${esc(wiz.code)}" placeholder="6 位验证码"></label>
          <div class="app-actions"><button class="btn small primary" data-sub-action="auth-verify">验证并继续</button></div>`}
          <div class="app-actions">
            <button class="btn small ghost" data-sub-action="prev">上一步</button>
            ${verified ? '<span class="spacer"></span><button class="btn small primary" data-sub-action="next">下一步：最终确认</button>' : ''}
          </div>
        </div>`;
      } else {
        const publicInfo = `<div class="submission-split">
          <div class="submission-box">
            <h4>公开内容</h4>
            <ul class="local-permission-list">
              <li><strong>插件</strong>：${esc(wiz.candidate.name)} v${esc(wiz.candidate.version)}（${esc(wiz.candidate.pluginId)}）</li>
              <li><strong>署名</strong>：${esc(wiz.candidate.author)}</li>
              <li><strong>摘要</strong>：${esc(wiz.candidate.description)}</li>
              <li><strong>权限</strong>：${esc((wiz.candidate.permissions || []).join('、') || '无')}</li>
              <li><strong>更新日志</strong>：${esc(wiz.form.releaseNotes || '（未填写）')}</li>
              <li><strong>公开说明</strong>：${esc(wiz.form.publicNote || '（未填写）')}</li>
              <li><strong>自动检查</strong>：${(wiz.candidate.checks || []).length} 项通过</li>
            </ul>
          </div>
          <div class="submission-box submission-private-box">
            <h4>私密材料（不会进入公开部分）</h4>
            <ul class="local-permission-list">
              <li><strong>验证邮箱</strong>：${esc(wiz.auth?.emailMasked || '—')}（本地模拟验证）</li>
              <li><strong>发布者 ID</strong>：${esc(wiz.auth?.publisherId || '—')}</li>
              <li><strong>私密测试说明</strong>：${esc(wiz.form.privateNotes || '（未填写）')}</li>
            </ul>
          </div>
        </div>`;
        body = `<div class="local-detail submission-dialog">
          ${commonHeader}${errorBlock}
          ${publicInfo}
          <div class="dialog-notice">点击「${wiz.mode === 'revise' ? '提交修订' : '提交审核'}」后只写入本机模拟收件目录；不会联网、不会写 GitHub、也不会伪造已上架。</div>
          <label class="local-check"><input type="checkbox" data-sub-check-public><span><strong>我已核对公开内容</strong><small>确认公开部分不含邮箱、验证码、私密说明、个人数据或本地路径。</small></span></label>
          <div class="app-actions">
            <button class="btn small ghost" data-sub-action="prev">上一步</button>
            <button class="btn small ghost" data-sub-action="save-draft">存为草稿</button>
            <span class="spacer"></span>
            <button class="btn small primary" data-sub-action="submit" ${wiz.busy ? 'disabled' : ''}>${wiz.busy ? '正在提交…' : (wiz.mode === 'revise' ? '提交修订' : '提交审核')}</button>
          </div>
        </div>`;
      }
      openDialog({
        title: wiz.channel === 'pr' ? (wiz.mode === 'revise' ? 'PR 重交 · ' : 'GitHub PR 投稿 · ') + stepTitle() : `${wiz.mode === 'revise' ? '按意见修改' : '申请上架'} · ${stepTitle()}`,
        desc: `第 ${wiz.step} / ${totalSteps()} 步 · 本地模拟收件，不联网、不伪造写入`,
        hideFooter: true, body,
      });
      bindLocalDialog(handleClick);
      bindSubmissionInputs((event, type) => {
        const fieldName = event.target?.dataset?.subField;
        if (fieldName && fieldName in wiz.form) {
          wiz.form[fieldName] = event.target.value;
          scheduleSubmissionDraft(wiz);
        }
        if (type === 'input' && event.target?.matches?.('[data-sub-email]')) wiz.email = event.target.value;
        if (type === 'input' && event.target?.matches?.('[data-sub-code]')) wiz.code = event.target.value;
      });
    };

    const handleClick = async (event) => {
      const actionEl = event.target.closest('[data-sub-action]');
      if (!actionEl) return;
      event.preventDefault();
      const action = actionEl.dataset.subAction;
      if (action === 'close') {
        void saveSubmissionWizardDraft(wiz, { silent: true });
        clearSubmissionInputBinding();
        closeDialog();
        return;
      }
      if (action === 'copy-fix') { void copyLocalText(wiz.fixText, '修复说明已复制，可发给 AI 修改'); return; }
      if (action === 'save-draft') { await saveSubmissionWizardDraft(wiz); return; }
      if (action === 'pick-source') {
        const kind = actionEl.dataset.kind;
        if (kind === 'local') await inspectSource({ kind: 'local', instance: actionEl.dataset.instance });
        else await inspectSource({ kind });
        return;
      }
      if (action === 'reselect') {
        if (wiz.candidate?.token) void submissionRequest({ type: 'submissionCancel', token: wiz.candidate.token }).catch(() => {});
        wiz.candidate = null; wiz.source = null; wiz.step = 1; wiz.error = ''; wiz.problems = null; render(); return;
      }
      if (action === 'prev') { wiz.step = Math.max(1, wiz.step - 1); render(); return; }
      if (action === 'next') {
        if (wiz.step === 2) {
          const isUpdate = wiz.mode === 'revise' || !!wiz.candidate?.updateHint;
          if (wiz.channel === 'page' && !wiz.form.releaseNotes.trim() && wiz.mode === 'revise') {
            await saveSubmissionWizardDraft(wiz);
          }
          if (wiz.channel === 'pr') { wiz.step = 3; render(); return; }
          if (!wiz.auth?.publisherId) { wiz.step = 3; render(); return; }
          wiz.step = 4; render(); return;
        }
        if (wiz.step === 3) { wiz.step = 4; render(); return; }
        return;
      }
      if (action === 'auth-request') {
        wiz.email = ($('[data-sub-email]')?.value || wiz.email || '').trim();
        if (!wiz.email) { toast('请先填写邮箱', true); return; }
        actionEl.disabled = true;
        try {
          const result = await submissionRequest({ type: 'submissionAuthRequest', email: wiz.email });
          wiz.devCode = result.code || '';
          toast('已生成本地模拟验证码');
          render();
        } catch (error) { actionEl.disabled = false; wiz.error = error.message; render(); }
        return;
      }
      if (action === 'auth-verify') {
        wiz.email = ($('[data-sub-email]')?.value || wiz.email || '').trim();
        wiz.code = ($('[data-sub-code]')?.value || wiz.code || '').trim();
        actionEl.disabled = true;
        try {
          const session = await submissionRequest({ type: 'submissionAuthVerify', email: wiz.email, code: wiz.code });
          wiz.auth = session; wiz.devCode = ''; wiz.code = ''; wiz.error = '';
          toast('邮箱已验证');
          wiz.step = wiz.channel === 'pr' ? 3 : 4;
          render();
        } catch (error) { actionEl.disabled = false; wiz.error = error.message; render(); }
        return;
      }
      if (action === 'auth-logout') {
        try {
          await submissionRequest({ type: 'submissionAuthLogout' });
          wiz.auth = null; wiz.devCode = ''; wiz.code = ''; render();
        } catch (error) { toast(error.message, true); }
        return;
      }
      if (action === 'submit') {
        const checked = $('[data-sub-check-public]')?.checked === true;
        if (!checked) { toast('请先勾选确认公开内容已核对', true); return; }
        if (wiz.busy) return;
        wiz.busy = true; wiz.error = ''; render();
        try {
          const payload = {
            token: wiz.candidate.token, requestKey: wiz.requestKey,
            releaseNotes: wiz.form.releaseNotes, publicNote: wiz.form.publicNote,
            privateNotes: wiz.form.privateNotes,
          };
          const result = wiz.mode === 'revise'
            ? await submissionRequest({ type: 'submissionRevise', id: wiz.submission.id, ...payload })
            : await submissionRequest({ type: 'submissionSubmit', ...payload });
          if (wiz.draftId) await submissionRequest({ type: 'submissionDraftDelete', id: wiz.draftId }).catch(() => {});
          wiz.busy = false;
          clearSubmissionInputBinding();
          showSubmissionReceipt(result.submission, wiz.mode);
        } catch (error) {
          wiz.busy = false; wiz.error = error.message || '提交失败'; render();
        }
        return;
      }
      if (action === 'pr-export') {
        if ($('[data-pr-confirm]')?.checked !== true) { toast('请先勾选同意写入确认协议', true); return; }
        if (wiz.busy) return;
        wiz.busy = true; wiz.error = ''; render();
        try {
          const result = await submissionRequest({
            type: 'submissionPrExport', token: wiz.candidate.token,
            releaseNotes: wiz.form.releaseNotes, publicNote: wiz.form.publicNote,
          });
          if (wiz.draftId) await submissionRequest({ type: 'submissionDraftDelete', id: wiz.draftId }).catch(() => {});
          wiz.busy = false;
          clearSubmissionInputBinding();
          showPrExportResult(result);
        } catch (error) { wiz.busy = false; wiz.error = error.message || '生成 PR 投稿包失败'; render(); }
      }
    };

    render();
    if (wiz.source?.kind === 'local' && !wiz.candidate && !wiz.busy) { await inspectSource(wiz.source); }
    else if (draft?.packageSource?.kind && draft.packageSource.kind !== 'local' && !wiz.source) { /* 等待重新选择文件 */ }
  }

  function showSubmissionReceipt(submission, mode) {
    openDialog({
      title: mode === 'revise' ? '修订已收件' : '投稿已收件',
      desc: `${submission.id} · ${submission.statusText} · 第 ${submission.revision} 轮`,
      hideFooter: true,
      body: `<div class="local-detail submission-dialog">
        <div class="dialog-notice">已写入<strong>本机模拟收件目录</strong>。审核插件关闭时也会保留申请；当前已验证可重启恢复，不会联网、写 GitHub 或伪造上架。</div>
        <div class="local-detail-stats">
          <div><span>申请编号</span><strong>${esc(submission.id)}</strong></div>
          <div><span>当前状态</span><strong>${esc(submission.statusText)}</strong></div>
          <div><span>当前修订</span><strong>第 ${submission.revision} 轮</strong></div>
        </div>
        <p>公开内容与私密材料已分文件保存；可在「我的投稿」查看处理结果、修改重交或撤回。</p>
        <div class="app-actions"><span class="spacer"></span>
          <button class="btn small ghost" data-receipt-action="close">关闭</button>
          <button class="btn small primary" data-receipt-action="mine">查看我的投稿</button>
        </div>
      </div>`,
    });
    bindLocalDialog((event) => {
      const action = event.target.closest('[data-receipt-action]');
      if (!action) return;
      event.preventDefault();
      if (action.dataset.receiptAction === 'mine') { closeDialog(); void openMySubmissionsDialog({ reviewOpen: false }); }
      else closeDialog();
    });
  }

  function showPrExportResult(result) {
    openDialog({
      title: 'PR 投稿包已生成',
      desc: `${result.exportId} · 仅写入本机，不会创建 GitHub PR`,
      hideFooter: true,
      body: `<div class="local-detail submission-dialog">
        <div class="dialog-notice">未配置真实仓库写入凭据，因此只生成待提交文件夹。请自行核对文件后，在 GitHub 提交 PR；客户端没有写入远端，也不会报告“PR 已创建”。</div>
        <dl class="local-detail-meta">
          <div><dt>本机目录</dt><dd>${esc(result.directory)}</dd></div>
          <div><dt>确认协议</dt><dd>${esc(result.confirmation.protocolVersion)} · ${esc(result.confirmation.files.length)} 个文件</dd></div>
        </dl>
        <h4>文件清单</h4>
        <ul class="local-permission-list">${result.files.map((file) => `<li>${esc(file)}</li>`).join('')}</ul>
        <p>${esc(result.note || '')}</p>
        <div class="app-actions">
          <button class="btn small ghost" data-pr-result-copy>复制本机目录</button>
          <span class="spacer"></span><button class="btn small primary" data-pr-result-close>关闭</button>
        </div>
      </div>`,
    });
    bindLocalDialog((event) => {
      if (event.target.closest('[data-pr-result-copy]')) { event.preventDefault(); void copyLocalText(result.directory, 'PR 投稿包目录已复制'); return; }
      if (event.target.closest('[data-pr-result-close]')) { event.preventDefault(); closeDialog(); }
    });
  }

  async function openPrGuideDialog() {
    let guide;
    try { guide = await prGuideData(); }
    catch (error) { toast(error.message || 'PR 指南读取失败', true); return; }
    const items = guide.items || [];
    openDialog({
      title: '开发者 PR 指南',
      desc: `公开投稿入口 · 写入确认协议 ${guide.version || ''}`,
      hideFooter: true,
      body: `<div class="local-detail submission-dialog">
        <div class="dialog-notice"><strong>GitHub PR 内容会立即公开。</strong>不要把邮箱、验证码、内部备注、真实用户记录、Token、私钥或本地路径放进 PR。</div>
        <h4>写入确认协议</h4>
        <ol class="submission-protocol">${items.map((item) => `<li><strong>${esc(item.title)}</strong><span>${esc(item.detail)}</span></li>`).join('')}</ol>
        <details><summary>查看完整 Markdown 指南</summary><pre class="submission-pre">${esc(guide.markdown || '')}</pre></details>
        <p>也可以直接在客户端检查包并生成待提交 PR 文件包；生成过程只写本机，不会声称已创建 PR。</p>
        <div class="app-actions">
          <button class="btn small ghost" data-pr-guide-copy>复制完整指南</button>
          <span class="spacer"></span>
          <button class="btn small ghost" data-pr-guide-close>关闭</button>
          <button class="btn small primary" data-pr-guide-export>选择插件包并生成 PR 投稿文件</button>
        </div>
      </div>`,
    });
    bindLocalDialog((event) => {
      if (event.target.closest('[data-pr-guide-copy]')) { event.preventDefault(); void copyLocalText(guide.markdown, 'PR 指南已复制'); return; }
      if (event.target.closest('[data-pr-guide-close]')) { event.preventDefault(); closeDialog(); return; }
      if (event.target.closest('[data-pr-guide-export]')) { event.preventDefault(); closeDialog(); void openSubmissionFlow({ channel: 'pr' }); }
    });
  }

  async function openSubmissionDetailDialog(id) {
    let submission;
    try { submission = await submissionRequest({ type: 'submissionDetail', id }); }
    catch (error) { toast(error.message || '读取投稿详情失败', true); return; }
    const decisions = submission.decisions || [];
    const latest = decisions[decisions.length - 1];
    const feedbackText = decisions.map((row) => `第 ${row.revision} 轮 · ${row.action === 'needs_changes' ? '需修改' : row.action === 'reject' ? '拒绝' : '通过'}${row.publicReason ? '\n' + row.publicReason : ''}`).join('\n\n');
    openDialog({
      title: `${submission.name} · 投稿详情`,
      desc: `${submission.id} · ${submission.statusText} · 第 ${submission.revision} 轮`,
      hideFooter: true,
      body: `<div class="local-detail submission-dialog">
        <div class="local-detail-stats">
          <div><span>当前状态</span><strong>${esc(submission.statusText)}</strong></div>
          <div><span>当前修订</span><strong>第 ${submission.revision} 轮</strong></div>
          <div><span>验证邮箱</span><strong>${esc(submission.private?.emailMasked || '—')}</strong></div>
        </div>
        <div class="dialog-notice">${esc(submission.publishNote || '')}</div>
        ${latest?.publicReason ? `<div class="submission-box"><h4>最近审核意见（公开给作者）</h4><pre class="submission-pre">${esc(latest.publicReason)}</pre></div>` : ''}
        ${submission.canRevise ? `<div class="dialog-notice">请根据上面的意见修改插件，再重新导入并选择修改后的包提交同一申请；旧意见与审核记录会保留。</div>` : ''}
        <h4>公开内容摘要</h4>
        <ul class="local-permission-list">
          <li><strong>插件</strong>：${esc(submission.name)} v${esc(submission.version)}（${esc(submission.pluginId)}）</li>
          <li><strong>署名 / 摘要</strong>：${esc(submission.entry?.author || '')} · ${esc(submission.entry?.summary || '')}</li>
          <li><strong>公开说明</strong>：${esc(submission.publicData?.publicNote || '（未填写）')}</li>
          <li><strong>更新日志</strong>：${esc(submission.publicData?.releaseNotes || '（未填写）')}</li>
          <li><strong>权限</strong>：${esc((submission.entry?.permissions || []).join('、') || '无')}</li>
          <li><strong>私密测试说明</strong>：${esc(submission.private?.privateNotes || '（未填写）')}</li>
        </ul>
        <details class="local-audit" ${submission.canRevise ? 'open' : ''}><summary>修订与处理记录</summary>
          <h4>已提交修订</h4>
          <ul class="local-permission-list">${(submission.revisions || []).map((row) => `<li>第 ${row.n} 轮 · v${esc(row.version)} · ${timeText(row.at)} · ${esc(row.sha256.slice(0, 12))}… · ${esc(SUBMISSION_STATUS_META[row.status]?.[0] || row.status)}</li>`).join('')}</ul>
          ${decisions.length ? `<h4>公开审核决定</h4><ul class="local-permission-list">${decisions.map((row) => `<li>第 ${row.revision} 轮 · ${esc(row.action === 'needs_changes' ? '需修改' : row.action === 'reject' ? '拒绝' : '通过')} · ${timeText(row.at)}${row.publicReason ? '<br>' + esc(row.publicReason) : ''}</li>`).join('')}</ul>` : ''}
          ${(submission.history || []).length ? `<h4>状态记录</h4><ul class="local-permission-list">${submission.history.map((row) => `<li>${timeText(row.at)} · ${esc(SUBMISSION_STATUS_META[row.status]?.[0] || row.status)} · ${esc(row.note || '')}</li>`).join('')}</ul>` : ''}
        </details>
        <h4>分享与发布</h4>
        <p>${submission.shareAvailable && submission.share ? '已上架，可复制分享信息。' : '发布通道尚未接入：审核通过后先停在「已通过，待发布」，当前不会生成商店分享入口。'}</p>
        <div class="app-actions">
          <button class="btn small ghost" data-detail-action="back">返回我的投稿</button>
          ${feedbackText ? '<button class="btn small ghost" data-detail-action="copy-feedback">复制修改意见</button>' : ''}
          ${submission.canWithdraw ? '<button class="btn small" data-detail-action="withdraw">撤回申请</button>' : ''}
          <span class="spacer"></span>
          ${submission.canRevise ? '<button class="btn small primary" data-detail-action="revise">按意见修改重交</button>' : ''}
        </div>
      </div>`,
    });
    bindLocalDialog(async (event) => {
      const actionEl = event.target.closest('[data-detail-action]');
      if (!actionEl) return;
      event.preventDefault();
      const action = actionEl.dataset.detailAction;
      if (action === 'back') { closeDialog(); void openMySubmissionsDialog(); return; }
      if (action === 'copy-feedback') { void copyLocalText(feedbackText, '修改意见已复制'); return; }
      if (action === 'revise') {
        closeDialog();
        await openSubmissionFlow({ submission, channel: submission.channel || 'page' });
        return;
      }
      if (action === 'withdraw') {
        const yes = await confirmDialog('撤回后本次申请结束；本地插件、已保存的数据和公开草稿不会受影响。撤回与发布锁定以先成功者为准。', '确认撤回');
        if (!yes) { void openSubmissionDetailDialog(id); return; }
        try {
          const result = await submissionRequest({ type: 'submissionWithdraw', id });
          toast(`已撤回申请 ${result.id}`);
          void openMySubmissionsDialog();
        } catch (error) { toast(error.message || '撤回失败', true); void openSubmissionDetailDialog(id); }
      }
    });
  }

  async function openMySubmissionsDialog({ reviewOpen = false } = {}) {
    let submissions = []; let drafts = []; let session = { publisherId: null }; let review = { unlocked: false };
    try {
      [submissions, drafts, session, review] = await Promise.all([
        submissionRequest({ type: 'submissionMy' }).catch((error) => {
          if (error.code === 'UNAUTHENTICATED') return [];
          throw error;
        }),
        submissionRequest({ type: 'submissionDraftList' }),
        submissionRequest({ type: 'submissionAuthSession' }),
        submissionRequest({ type: 'submissionReviewStatus' }),
      ]);
    } catch (error) { toast(error.message || '读取我的投稿失败', true); return; }
    const reviewPlugins = (window.communityShell?.list() || []).filter((p) => p.local && p.pluginId === 'review-console');
    const reviewPlugin = reviewPlugins[0] || null;
    const mineRows = submissions.length ? submissions.map((item) => `
      <div class="submission-list-row">
        <div><strong>${esc(item.name)}</strong> <span class="filter-count">v${esc(item.version)}</span> ${submissionStatusTag(item.status, item.statusText)}
          <small>${esc(item.id)} · 第 ${item.revision} 轮 · ${timeText(item.updatedAt)}${item.latestDecision?.publicReason ? ' · ' + esc(item.latestDecision.publicReason.slice(0, 56)) : ''}</small></div>
        <button class="btn small" data-mine-action="detail" data-id="${esc(item.id)}">查看</button>
      </div>`).join('') : `<div class="settings-empty">${emptyState('还没有投稿。可在「提交插件」或本地插件详情里申请上架。')}</div>`;
    const draftRows = drafts.length ? `<h4>本机草稿（未投稿）</h4>${drafts.map((draft) => `
      <div class="submission-list-row">
        <div><strong>${esc(draft.name || draft.pluginId || '未命名草稿')}</strong>${draft.version ? ` <span class="filter-count">v${esc(draft.version)}</span>` : ''}
          <small>草稿 · ${draft.channel === 'pr' ? 'GitHub PR' : '页面投稿'} · ${timeText(draft.updatedAt)} · 只保存在本机</small></div>
        <div class="app-actions">
          <button class="btn small primary" data-mine-action="draft" data-id="${esc(draft.id)}">继续编辑</button>
          <button class="btn small ghost" data-mine-action="draft-delete" data-id="${esc(draft.id)}">删除</button>
        </div>
      </div>`).join('')}` : '';
    const accountRow = session.publisherId
      ? `<span class="settings-path">${esc(session.emailMasked)} · ${esc(session.publisherId)}</span><button class="btn small ghost" data-mine-action="logout">退出模拟身份</button>`
      : `<span class="settings-path">尚未验证邮箱（提交时模拟验证）</span>`;
    const reviewBody = review.unlocked
      ? `<div class="dialog-notice">本地审核模式已开启（仅本机模拟，不连接 GitHub）。只有带审核标记的本地审核插件可以调用审核接口；退出或重启后自动失效。</div>
        ${reviewPlugin ? `<p>审核插件：${esc(reviewPlugin.name)} v${esc(reviewPlugin.version)} · ${reviewPlugin.enabled ? '已启用' : reviewPlugin.installed ? '已停用' : '未安装'}</p>
          <div class="app-actions"><button class="btn small primary" data-mine-action="open-review" data-id="${esc(reviewPlugin.id)}">${reviewPlugin.enabled ? '打开插件审核台' : '启用并打开插件审核台'}</button></div>`
        : `<p>尚未导入审核插件。可以先导入一个小型本地审核插件示例，再打开审核台。</p>
          <div class="app-actions"><button class="btn small primary" data-mine-action="import-review">导入小型审核插件</button></div>`}
        <div class="app-actions"><button class="btn small ghost" data-mine-action="review-lock">退出本地审核模式</button></div>`
      : `<p>仅供维护者本地模拟审核使用，不连接 GitHub 或正式审核仓库。演示口令：<code>${esc(review.demoCode || '246810')}</code></p>
        <label class="form-field"><span>维护者口令</span><input class="control" data-review-code inputmode="numeric" placeholder="输入演示口令"></label>
        <div class="app-actions"><button class="btn small" data-mine-action="review-unlock">开启本地审核模式</button></div>`;
    openDialog({
      title: '我的投稿',
      desc: '本机模拟投稿记录与草稿 · 公开内容与私密材料分开保存',
      hideFooter: true,
      body: `<div class="local-detail submission-dialog">
        <div class="submission-mine-head"><div>${accountRow}</div><button class="btn small primary" data-mine-action="submit">提交插件</button></div>
        ${draftRows}
        <h4>已提交申请</h4>
        <div class="submission-list">${mineRows}</div>
        <details class="local-audit submission-review-panel" ${reviewOpen || review.unlocked ? 'open' : ''}>
          <summary>本地审核模式（维护者 · 不联网）</summary>
          <div class="submission-review-body">${reviewBody}</div>
        </details>
        <div class="app-actions"><span class="spacer"></span><button class="btn small ghost" data-mine-action="close">关闭</button></div>
      </div>`,
    });
    bindLocalDialog(async (event) => {
      const actionEl = event.target.closest('[data-mine-action]');
      if (!actionEl) return;
      event.preventDefault();
      const action = actionEl.dataset.mineAction;
      if (action === 'close') { closeDialog(); return; }
      if (action === 'submit') { closeDialog(); await openSubmissionFlow(); return; }
      if (action === 'detail') { closeDialog(); await openSubmissionDetailDialog(actionEl.dataset.id); return; }
      if (action === 'logout') {
        try { await submissionRequest({ type: 'submissionAuthLogout' }); toast('已退出模拟身份'); await openMySubmissionsDialog({ reviewOpen: true }); }
        catch (error) { toast(error.message, true); }
        return;
      }
      if (action === 'draft') {
        try { const draft = await submissionRequest({ type: 'submissionDraftLoad', id: actionEl.dataset.id }); closeDialog(); await openSubmissionFlow({ draft }); }
        catch (error) { toast(error.message, true); }
        return;
      }
      if (action === 'draft-delete') {
        try { await submissionRequest({ type: 'submissionDraftDelete', id: actionEl.dataset.id }); toast('草稿已删除'); await openMySubmissionsDialog({ reviewOpen: true }); }
        catch (error) { toast(error.message, true); }
        return;
      }
      if (action === 'review-unlock') {
        const code = ($('[data-review-code]')?.value || '').trim();
        if (!code) { toast('请输入维护者演示口令', true); return; }
        try {
          await submissionRequest({ type: 'submissionReviewUnlock', code });
          toast('本地审核模式已开启');
          await openMySubmissionsDialog({ reviewOpen: true });
        } catch (error) { toast(error.message || '口令无效', true); }
        return;
      }
      if (action === 'review-lock') {
        try { await submissionRequest({ type: 'submissionReviewLock' }); toast('已退出本地审核模式'); await openMySubmissionsDialog({ reviewOpen: true }); }
        catch (error) { toast(error.message, true); }
        return;
      }
      if (action === 'import-review') {
        closeDialog();
        await runLocalInspect('sample', {
          sample: 'review-console',
          onInstalled: () => { toast('审核插件已导入并启用'); void openMySubmissionsDialog({ reviewOpen: true }); },
          onCancel: () => { void openMySubmissionsDialog({ reviewOpen: true }); },
        });
        return;
      }
      if (action === 'open-review') {
        const plugin = reviewPlugins.find((p) => p.id === actionEl.dataset.id) || reviewPlugin;
        if (!plugin) { toast('审核插件不存在，请重新导入', true); return; }
        try {
          if (!plugin.enabled) await window.communityShell.configure(plugin.id, 'enable');
          closeDialog();
          await window.communityShell.open(plugin.id, { pageId: plugin.pages[0]?.id || 'queue' });
        } catch (error) { toast(error.message || '打开审核台失败', true); }
      }
    });
  }

  function communityRows() {
    return (window.communityShell?.list() || []).map((p) => {
      if (p.local) return localPluginRow(p);
      const control = (action, title) => btn(title, 'small ghost', `data-community-command="${action}" data-plugin-id="${esc(p.id)}"`);
      const open = p.id === 'focus-counter' ? btn(p.enabled ? '打开示例' : p.installed ? '启用并打开' : '重新安装', 'small', 'data-community-demo') :
        !p.installed || p.blocked ? '' : !p.enabled ? control('enable', '启用') :
          btn('打开', 'small', `data-community-open="${esc(p.id + '/' + p.pages[0].id)}"`);
      const search = p.enabled && p.permissions.includes('search.provide')
        ? control('search', p.search ? '关闭搜索' : '开启搜索') : '';
      const config = p.installed ? Object.entries(p.configSchema || {}).map(([k, def]) =>
        btn(esc(def.label) + (p.config[k] ? ' · 开' : ' · 关'), 'small ghost',
          `data-community-command="config" data-plugin-id="${esc(p.id)}" data-key="${esc(k)}"`)).join('') : '';
      const status = p.blocked ? '已封禁' : !p.installed ? '已卸载' : p.enabled ? '已启用' : '已停用';
      const details = p.id === 'focus-counter' ? '本地示例，可保存计数、发送通知、显示任务和确认框。' : esc(p.id + ' · v' + p.version + ' · ' + (p.blocked || ''));
      const placement = p.enabled ? p.pages.filter((item) => item.placement === 'settings')
        .map((item) => btn(esc(item.title), 'small', `data-community-open="${esc(p.id + '/' + item.id)}"`)).join('') : '';
      return settingsRow(esc(p.name) + ' · ' + status, details + '开启搜索后会收到至少两个字符的搜索词。' +
        `<br>已使用 ${(p.usage / 1048576).toFixed(2)} / 5 MiB${p.usage >= 3145728 ? ' · 建议清理' : ''}`,
        `<div class="app-actions community-controls">${config}${placement}${open}${search}${control('details', '详情与审计')}${p.usage ? control('clear', '清理数据') : ''}${p.enabled ? control('disable', '停用') : ''}${p.installed ? control('uninstall', '卸载') : ''}</div>`);
    }).join('');
  }

  function storePanel() {
    const store = state.pluginStore || { status: 'idle', data: null, error: '' };
    const installed = new Map(Object.values(state.plugins || {}).map((plugin) => [plugin.id, plugin]));
    const source = store.data?.source || '未配置正式商店';
    let body = settingsRow('插件源', `<span class="settings-path">${esc(source)}</span>`, `<div class="app-actions">${btn('刷新索引', 'small', 'data-live-store-refresh')}</div>`);
    if (store.status === 'loading') {
      body += `<div class="settings-empty">${emptyState('正在从 GitHub 读取插件索引…')}</div>`;
    } else if (store.status === 'error') {
      body += `<div class="dialog-notice">${esc(store.error || '插件索引读取失败')}</div><div class="app-actions" style="margin-top:10px">${btn('重试', 'small primary', 'data-live-store-refresh')}</div>`;
    } else if (store.status !== 'ready') {
      body += `<div class="settings-empty">${emptyState('打开本页后才会联网读取索引')}</div>`;
    } else if (store.data?.unavailable) {
      body += `<div class="dialog-notice">${esc(store.data.unavailable)}</div>`;
    } else if (!(store.data?.plugins || []).length) {
      body += `<div class="settings-empty">${emptyState('这个索引里还没有插件')}</div>`;
    } else {
      body += store.data.plugins.map(plugin => {
        const p = window.communityShell?.find(plugin.id);
        const builtin = installed.get(plugin.id);
        const local = p || builtin;
        const official = plugin.publisherId === 'official';
        const version = plugin.installedVersion || (official && builtin?.version);
        const removed = (p && !p.installed) || builtin?.uninstalled || (!version && plugin.removed);
        const update = version && version !== plugin.version;
        const active = p?.enabled ?? (builtin?.status === 'enabled');
        const status = plugin.reason ? '已封禁' : removed ? '已卸载' : update ? '可更新' :
          (version || local) ? (active ? '已安装' : '已停用') : '未安装';
        const action = (name, label) => btn(label, 'small', `data-community-command="${name}" data-plugin-id="${esc(plugin.id)}"`);
        const install = !plugin.reason && store.data.online && (!version || update || removed) && !(official && removed)
          ? action('install', update ? '查看更新' : removed ? '重新安装' : '安装') : '';
        const manage = official && removed && !plugin.reason
          ? btn('恢复预装版', 'small', `data-live-plugin-reinstall="${esc(plugin.id)}"`)
          : '';
        const back = plugin.canRollback && !plugin.reason ? action('rollback', '回退') : '';
        const permissions = [...(plugin.permissions || []), ...(plugin.grants || [])];
        const summary = official ? '官方后台 · 本机可信，具有完整本地访问能力' : '社区 · ' +
          (permissions.slice(0,2).join('、') || '安装前核对权限');
        return settingsRow(esc(plugin.name + ' · v' + plugin.version),
          esc(summary) + '<details><summary>详情</summary>' +
          esc([plugin.id, plugin.publisherId, plugin.summary, plugin.reason, ...permissions].filter(Boolean).join(' · ')) +
          '</details>', '<div class="app-actions community-controls">' + tag(status, '') + install + back + manage + '</div>');
      }).join('');
    }
    if (store.data?.warning) body = '<div class="dialog-notice">' + esc(store.data.warning) + '</div>' + body;
    return settingsSection('发现插件', '仅展示已验证的索引。社区插件独立运行，官方更新只替换后台。', body);
  }

  function renderSettings() {
    const page = $('#page-settings');
    if (!page) return;
    const content = $('.app-content', page);
    if (!content) return;

    const tab = state.settingsTab === 'store' || SETTINGS_TABS.some(([key]) => key === state.settingsTab) ? state.settingsTab : 'general';
    const initial = bridge.initial || {};
    const ui = initial.ui_prefs || {};
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const density = document.querySelector('.client-frame.compact') ? 'compact' : 'comfortable';
    const zoom = Math.round(Number(window.zoomPct?.() || (Number(ui.zoom) || 1) * 100));
    const prefs = state.preferences || { completionToasts: true, nativeNotifications: false, reducedMotion: false };
    const notifyOnComplete = state.plugins?.['action-workbench']?.config?.notifyOnComplete !== false;

    const mail = mailData();
    const settings = mail.settings || {};
    const smtp = mail.smtp || {};
    const syncMinutes = [5, 15, 30, 60, 120].includes(Number(settings.syncMinutes)) ? Number(settings.syncMinutes) : 15;
    const mailReady = !!settings.user && !!settings.auth_set;
    const gate = (id, html) => {
      if (!pluginDisabled(id)) return html;
      const plugin = plugins.find((row) => row.id === id);
      return tag(plugin?.uninstalled ? '插件已卸载' : '插件已停用', '');
    };
    const jobs = (mail.jobs || []).slice(0, 4);
    const lastJob = jobs[0];
    const growth = growthData();
    const growthSettings = growth.settings || { enabled: true, gapDays: 7 };
    const materials = materialsData();
    const roots = materials.roots || [];
    const celebration = celebrationData();
    const boundScenes = ['item', 'full', 'module'].filter((level) => (celebration.selected || {})[level]).length;
    const plugins = Object.values(state.plugins || {});
    const enabledPlugins = plugins.filter((plugin) => plugin.status === 'enabled').length;
    const unread = (state.notifications || []).filter((row) => !row.read).length;
    const mailCount = state.inboxTotal ?? (mail.messages || []).length;
    const factCount = (growth.facts || []).length;
    const logs = (state.logs || []).slice(-50).reverse().map(row => ({ ...row, message: String(row.message || '')
      .replace(/[\w.+-]+@[\w.-]+|1[3-9]\d{9}/g, '[已隐藏]').replace(/(password|token|authorization|授权码)\s*[:=]\s*[^\s,]+/ig, '$1=[已隐藏]') }));

    const jobStates = { running: ['读取中', 'blue'], queued: ['排队', 'blue'], cancelling: ['正在取消', 'amber'], cancelled: ['已取消', ''], failed: ['失败', 'red'], interrupted: ['被中断', 'amber'], done: ['成功', 'green'], completed: ['成功', 'green'] };
    const jobRows = jobs.map((job) => {
      const [label, tone] = jobStates[job.state] || [job.state || '未知', ''];
      return `<div class="list-row"><span class="date-cell">${timeText(job.created_at)}</span><div class="row-main"><div class="row-title"><span>${job.mode === 'history' ? '历史读取' : '增量读取'}</span>${tag(label, tone)}</div><div class="row-meta"><span>扫描 ${job.scanned || 0} 封 · 相关 ${job.relevant || 0} 封 · 待确认 ${job.pending || 0} 封${job.errors ? ` · ${job.errors} 个错误` : ''}</span></div></div>${btn('详情', 'small ghost', `data-live-mail-job="${esc(job.id)}"`)}</div>`;
    }).join('');

    const panels = {
      about: `<button class="btn small ghost" data-version-details>查看版本与运行状态</button><section class="card island-about">
        <div class="island-intro"><img src="../assets/archisles/art/stars.png" alt="">
          <div><span class="archisles-logo" role="img" aria-label="Archisles"></span>
          <p>个人行动工作台 · v${esc(window.workbench.version)}</p></div></div>
        <h3>一个人，也可以拥有许多世界。</h3>
        <p>准备秋招，找实习。用 Archisles 从邮件里提取笔试和面试安排，按公司找资料，跟进每一次投递。</p>
        <button class="btn" data-live-settings-tab="plugins">查看随包插件</button>
      </section>`,
      general: settingsSection('常规与外观', '这些设置立即生效，并保存在本机。',
        settingsRow('列表密度', '舒适适合日常浏览，紧凑适合招聘与邮件的大量记录。', `<div class="segment"><button class="${density === 'comfortable' ? 'active' : ''}" data-density="comfortable">舒适</button><button class="${density === 'compact' ? 'active' : ''}" data-density="compact">紧凑</button></div>`)
        + settingsRow('界面主题', '深色模式覆盖整套工作区，便签仍保留纸张质感；也可点任意页顶部的 ☾ 快速切换。', `<div class="segment"><button class="${theme === 'light' ? 'active' : ''}" data-theme-choice="light">浅色</button><button class="${theme === 'dark' ? 'active' : ''}" data-theme-choice="dark">深色</button></div>`)
        + settingsRow('界面字号', '整体放大页面文字与间距；窗口较小时布局自动收紧。', `<div class="segment"><button class="${zoom === 100 ? 'active' : ''}" data-text-scale="100">标准</button><button class="${zoom === 108 ? 'active' : ''}" data-text-scale="108">较大</button><button class="${zoom === 116 ? 'active' : ''}" data-text-scale="116">特大</button></div>`)
        + settingsRow('减少动态效果', '关闭庆祝粒子、彩带与非必要过渡；只影响动画，不会改变字号、列表密度或页面布局。', `<button class="switch ${prefs.reducedMotion ? 'on' : ''}" data-live-pref="reducedMotion" aria-label="减少动态效果"></button>`))
      + settingsSection('本机概览', '这些数字来自当前快照；点击任一入口可跳到对应设置。',
        `<div class="settings-overview">
          <button class="settings-tile" data-live-settings-tab="plugins"><strong>${enabledPlugins}/${plugins.length || 0}</strong><span>插件运行中</span></button>
          <button class="settings-tile" data-live-settings-tab="mail"><strong>${mailCount}</strong><span>本地邮件索引</span></button>
          ${pluginDisabled('growth-archive') ? `<div class="settings-tile"><strong>${factCount}</strong><span>成长足迹 · 插件停用</span></div>` : `<button class="settings-tile" data-goto="growth"><strong>${factCount}</strong><span>成长足迹</span></button>`}
          <button class="settings-tile" data-live-settings-tab="notify"><strong>${unread}</strong><span>未读通知</span></button>
        </div>
        <div class="setting-row"><div><h4>邮箱与自动读取</h4><p>${mailReady ? `已连接 ${esc(settings.user)} · ${settings.autoSync ? '自动增量已开启' : '自动增量已关闭'}` : '尚未配置邮箱；配置后可自动增量读取招聘邮件。'}</p></div><div class="settings-control"><span class="tag ${mailReady ? 'green' : 'amber'}">${mailReady ? '已配置' : '未配置'}</span>${btn(mailReady ? '查看邮箱设置' : '去配置', 'small', 'data-live-settings-tab="mail"')}</div></div>`),
      mail: pluginDisabled('mail-workflow')
        ? settingsSection('邮箱与读取', '邮件插件当前已停用。', `<div class="dialog-notice">启用后才会连接邮箱、读取应聘邮件并生成提醒；已有邮件与记录不会删除。</div><div class="app-actions" style="margin-top:10px">${btn('启用邮件插件', 'small primary', 'data-live-plugin-enable="mail-workflow"')}</div>`)
        : settingsSection('邮箱与读取', '自动读取默认只读增量；这里是账号、开关与最近读取记录的统一入口。',
          settingsRow('收件账号', mailReady ? `${esc(settings.user)} · ${esc(settings.host || 'imap.qq.com')}:${esc(settings.port || 993)}` : '尚未配置邮箱连接或授权码。', tag(mailReady ? '已配置' : '未配置', mailReady ? 'green' : 'amber'))
          + settingsRow('自动增量', `每 ${syncMinutes} 分钟检查一次；没有新邮件时不写记录、不提醒。`, `<button class="switch ${settings.autoSync ? 'on' : ''}" data-live-mail-autosync aria-label="自动增量读取"></button>`)
          + settingsRow('读取频率', '控制后台自动增量读取的间隔；手动「立即读取」不受影响。', `<select class="control" data-live-mail-frequency>${[5, 15, 30, 60, 120].map((minutes) => `<option value="${minutes}"${minutes === syncMinutes ? ' selected' : ''}>每 ${minutes} 分钟</option>`).join('')}</select>`)
          + settingsRow('读取方式', 'IMAP 只读连接，不在服务器上标记已读、移动或删除。', tag('只读 IMAP', 'green'))
          + settingsRow('读取文件夹', `当前：${esc(settings.folder || 'INBOX')} · 首次历史读取由客户端安排。`, `<div class="app-actions">${btn('邮箱连接', 'small', 'data-live-mail-settings')}${btn('立即读取', 'small primary', 'data-live-mail-read')}</div>`)
          + `<div class="section-title" style="margin:16px 0 6px"><div><h3>最近读取</h3><p>${lastJob ? `最近一次：${timeText(lastJob.created_at)} · ${jobStates[lastJob.state]?.[0] || lastJob.state}` : '还没有读取记录'}</p></div><div class="app-actions">${btn('打开收件箱', 'small ghost', 'data-goto="inbox"')}</div></div>`
          + `<div class="list-card settings-empty">${jobRows || emptyState('还没有读取记录')}</div>`
          + settingsRow('SMTP 投递', smtp.enabled ? `已启用 · 发件到 ${esc(smtp.to || smtp.user || '未填写')}` : '未启用，提醒只保存在本机。', `<div class="app-actions">${tag(smtp.enabled ? '已启用' : '未启用', smtp.enabled ? 'green' : '')}${btn('配置 SMTP', 'small ghost', 'data-live-mail-settings')}</div>`))
      ,
      notify: settingsSection('通知偏好', '应用内提示、通知中心历史与 Windows 横幅分别控制。',
        settingsRow('任务完成提示', `完成事项或子行动时显示简短提示；当前通知中心有 ${(state.notifications || []).filter((row) => !row.read).length} 条未读。`, `<button class="switch ${prefs.completionToasts !== false ? 'on' : ''}" data-live-pref="completionToasts" aria-label="任务完成提示"></button>`)
        + settingsRow('Windows 桌面通知', '只推送新通知，不重播历史；第一次开启时系统会请求权限。', `<div class="app-actions">${btn('测试', 'small ghost', 'data-live-test-notify')}<button class="switch ${prefs.nativeNotifications ? 'on' : ''}" data-live-pref="nativeNotifications" aria-label="Windows 桌面通知"></button></div>`)
        + settingsRow('重点事项完成时提醒', '完成整个 Top Todo 时生成通知；关闭后仍保留页面反馈与庆祝效果。', `<button class="switch ${notifyOnComplete ? 'on' : ''}" data-live-notify-complete aria-label="重点事项完成时提醒"></button>`)
        + settingsRow('通知中心', '已读只变浅，不改变行高；未读圆点始终占位。', tag(`${(state.notifications || []).filter((row) => !row.read).length} 条未读`, 'blue')))
      ,
      business: settingsSection('业务设置', '业务规则放在各自页面；这里提供状态与入口，避免两套配置互相覆盖。',
        settingsRow('成长档案', `自动记录${growthSettings.enabled === false ? '已关闭' : '开启'} · 重新开始阈值 ${growthSettings.gapDays ?? 7} 天 · 已记录 ${(growth.facts || []).length} 个成长时刻。`, `<div class="app-actions">${gate('growth-archive', btn('成长设置', 'small', 'data-live-growth-settings'))}${gate('growth-archive', btn('打开档案', 'small ghost', 'data-goto="growth"'))}</div>`)
        + settingsRow('学习资料', roots.length ? `已关联 ${roots.length} 个本地目录，资料按公司 / 岗位归组。` : '还没有关联本地资料目录。', `<div class="app-actions">${gate('learning-materials', btn('管理目录', 'small', 'data-live-material-roots'))}${gate('learning-materials', btn('打开资料', 'small ghost', 'data-goto="materials"'))}</div>`)
        + settingsRow('庆祝效果', `反馈${celebration.installed === false ? '已关闭' : '已开启'} · 已绑定 ${boundScenes} / 3 个场景 · 共 ${(celebration.effects || []).length} 个效果。`, `<div class="app-actions">${gate('celebration', btn('管理效果', 'small', 'data-goto="effects"'))}</div>`)
        + settingsRow('招聘机会', '批次、行业与地区过滤在招聘页维护，避免在这里重复一份规则。', `<div class="app-actions">${gate('recruitment', btn('打开招聘', 'small ghost', 'data-goto="recruitment"'))}</div>`))
      ,
      data: settingsSection('数据与备份', '新版 JSON 包含内置状态、社区私有数据、界面设置及已连接的业务库快照。请妥善保管，备份不包含运行代码和有效授权。',
        settingsRow('数据目录', `<span class="settings-path">${esc(state.dataDir || '未知')}</span>`, `<div class="app-actions">${btn('打开目录', 'small', 'data-live-open-data')}${btn('导入备份', 'small', 'data-live-restore')}${btn('导出备份', 'small primary', 'data-live-backup')}</div>`)
        + settingsRow('备份范围', '成长事实、庆祝素材与本地效果、邮件记录与配置（授权码加密存储）都会进入备份。', tag('JSON', ''))
        + settingsRow('恢复方式', '旧 JSON 仅恢复内置状态。含业务库的备份只能恢复到客户端默认目录。导入前会保留原文件并在完成后重启，外部资料需单独备份。', tag('会重启', 'amber')))
      ,
      plugins: settingsSection('本地导入', '只导入你信任的插件。文件保留在本机，无需上传。',
        `<div class="local-import-card">
          <div class="local-import-copy">
            <div class="local-import-title">导入本地插件 ${tag('未经商店审核', 'amber')}</div>
            <p>支持包含 manifest.json 的文件夹或 ZIP。导入前只检查文件，不会执行来稿代码；确认权限后才启用。</p>
          </div>
          <div class="local-import-actions">
            ${btn('导入本地插件', 'small primary', 'data-local-import')}
            <div class="local-import-links">
              ${btn('第一次做插件', 'small ghost', 'data-local-guide')}
              ${btn('复制 AI 开发说明', 'small ghost', 'data-local-copy-guide')}
            </div>
          </div>
        </div>`)
      + settingsSection('我的插件', state.ledgerError || '停用会保留代码与数据；卸载会移除运行副本和授权，默认保留数据，之后可从原记录重新导入继续使用。',
        communityRows() +
        (plugins.length ? plugins.filter(plugin => !window.communityShell?.find(plugin.id)?.managed).map((plugin) => {
          const approvals = (plugin.approvals || []).map(({ request }) =>
            `<div class="app-actions">${esc(request)} ${btn('撤销', 'small ghost', `data-live-revoke="${esc(plugin.id)}" data-request="${esc(request)}"`)}</div>`).join('');
          const notice = plugin.verificationError ? '文件校验失败，已阻止加载' : plugin.pendingVersion ? '待启用版本 ' + plugin.pendingVersion : '';
          if (plugin.quarantined) {
            const reason = plugin.invalid ? '契约无效' : plugin.apiVersion === 1 ? '旧版包，未启用' : '社区运行环境尚未开放，未启用';
            return settingsRow(esc(plugin.name), `${esc(notice || reason)} · ${esc(plugin.id)}<br>已授予权限与跨插件授权${approvals || ' · 无'}`,
              plugin.invalid || state.ledgerError ? tag('无法加载', 'red') : btn('删除插件', 'small ghost', `data-live-plugin-uninstall="${esc(plugin.id)}"`));
          }
          const on = plugin.status === 'enabled';
          const uninstalled = !!plugin.uninstalled;
          const pages = (plugin.pages || []).map((page) => page.title).join('、');
          const statusTag = plugin.blocked ? tag('已封禁', 'red') : uninstalled ? tag('已卸载', '') : plugin.status === 'error' ? tag('异常', 'red') : tag(on ? '运行中' : '已停用', on ? 'green' : '');
          return settingsRow(`${esc(plugin.name)}${plugin.version ? ` <span class="filter-count">v${esc(plugin.version)}</span>` : ''}${plugin.origin === 'user' ? ` ${tag('商店', 'blue')}` : ''}`,
            `${plugin.status === 'error' ? `启动失败：${esc(plugin.error || '未知错误')}` : uninstalled ? '入口已关闭；重新安装后按保留的数据恢复' : esc(pages || '无页面')}<br>本机可信插件，撤销不阻断后台。停用可停止后台${plugin.blocked ? '<br>已封禁 · ' + esc(plugin.blocked) : ''}${notice ? '<br>' + esc(notice) : ''}${approvals}`,
            `<div class="app-actions">${statusTag}${uninstalled ? btn('重新安装', 'small primary', `data-live-plugin-reinstall="${esc(plugin.id)}"`) : `<button class="switch ${on ? 'on' : ''}" data-live-plugin-toggle="${esc(plugin.id)}" aria-label="${on ? '停用' : '启用'}${esc(plugin.name)}"></button>${btn('卸载', 'small ghost', `data-live-plugin-uninstall="${esc(plugin.id)}"`)}`}</div>`);
        }).join('') : emptyState('插件快照不可用')))
      ,
      store: '<div class="island-store">' + storePanel() + '</div>',
      logs: settingsSection('运行记录', '只展示本机任务与错误，不包含邮箱授权码或邮件正文。',
        logs.length ? `<div class="list-card">${logs.map((row) => `<div class="list-row"><span class="date-cell">${timeText(row.at)}</span><div class="row-main"><div class="row-title"><span>${esc(row.message)}</span>${tag(row.level === 'error' ? '错误' : row.level === 'warn' ? '提醒' : '信息', row.level === 'error' ? 'red' : row.level === 'warn' ? 'amber' : '')}</div><div class="row-meta"><span>${esc(row.pluginId || '主进程')}</span></div></div></div>`).join('')}</div>` : emptyState('还没有运行记录'))
    };

    const center = tab === 'plugins' || tab === 'store';
    const section = center ? 'plugins' : tab;
    const centerHead = `<div class="plugin-center-head">
      <div class="plugin-switch">${[['plugins','我的插件'],['store','发现']].map(([key,name]) =>
        `<button data-live-settings-tab="${key}" aria-pressed="${tab === key}">${name}</button>`).join('')}</div>
      <div class="app-actions">${btn('我的投稿', 'small primary', 'data-submission-open="mine"')}${btn('开发者 PR 指南', 'small ghost', 'data-submission-open="pr-guide"')}</div>
    </div>`;
    content.innerHTML = `${pageHead('设置', '应用级设置集中管理，业务规则留在各自页面')}
      <div class="settings-layout"><nav class="settings-nav" aria-label="设置分区">${SETTINGS_TABS.map(([key, label]) => `<button class="${section === key ? 'active' : ''}" aria-current="${section === key ? 'page' : 'false'}" data-live-settings-tab="${key}">${label}</button>`).join('')}</nav>
      <div class="settings-body" data-live-settings-panel="true">${center ? centerHead : ''}${panels[tab]}</div></div>`;
    applyPluginVisibility();
  }


  function snippetOf(posting) {
    let text = String(posting.raw_snippet || '').replace(/\s+/g, ' ').trim();
    const company = String(posting.company || '').trim();
    if (company && text.startsWith(company)) text = text.slice(company.length).replace(/^[\s·:：,，-]+/, '');
    return text.slice(0, 120);
  }

  function renderReminders() {
    const page = $('#page-reminders');
    if (!page) return;
    const data = mailData();
    const pluginAudit = data.audit;
    const audit = pluginAudit && ((pluginAudit.tasks || []).length || pluginAudit.summary?.due) ? pluginAudit : (state.audit || pluginAudit);
    if (!audit) return;
    const rules = (data.rules && data.rules.length ? data.rules : state.rules) || [];
    const smtpOn = !!(data.smtp && data.smtp.enabled);
    const summary = audit.summary || {};
    const metrics = $$('.audit-metric', page);
    const values = [summary.due ?? 0, summary.accepted ?? 0, summary.failed ?? 0, summary.unknown ?? 0];
    metrics.forEach((metric, index) => { const strong = $('strong', metric); if (strong) strong.textContent = String(values[index] ?? 0); });

    // 提醒规则是低频配置，任务与投递是审计记录；不再放一套跨三个页签的筛选框。
    const filter = $('.filter-card', page);
    if (filter) filter.remove();
    const headerActions = $('.app-page-head .app-actions', page);
    if (headerActions && pluginEnabled('mail-workflow') && !headerActions.querySelector('[data-audit-pages]')) headerActions.insertAdjacentHTML('afterbegin', btn('完整记录','small ghost','data-audit-pages="tasks"'));
    if (headerActions && !$('[data-live-reminder-tick]', headerActions)) {
      headerActions.insertAdjacentHTML('afterbegin', btn('执行到期提醒', 'small ghost', 'data-live-reminder-tick'));
    }

    const rulesCard = $('[data-view-panel="rules"] .rule-table', page);
    if (rulesCard) {
      const grouped = new Map();
      for (const rule of rules) {
        if (!grouped.has(rule.event_type)) grouped.set(rule.event_type, []);
        grouped.get(rule.event_type).push(rule);
      }
      const types = ['interview', 'written_test', 'assessment', 'offer'];
      rulesCard.innerHTML = types.map((eventType) => {
        const type = typeOf(eventType);
        const list = (grouped.get(eventType) || []).slice().sort((a, b) => b.offset_minutes - a.offset_minutes);
        const offsets = list.length
          ? list.map((rule) => `<button class="tag ${rule.enabled ? type.tone : ''}" data-live-rule-edit="${eventType}" title="编辑 ${esc(offsetLabel(rule.offset_minutes))} · ${esc(ruleChannelLabel(rule.channel))}">${esc(offsetLabel(rule.offset_minutes))}${rule.enabled ? '' : ' · 停用'}</button>`).join('')
          : '<span class="filter-count">还没有规则</span>';
        const enabled = list.some((rule) => rule.enabled);
        const channels = [...new Set(list.map((rule) => rule.channel || 'both'))];
        const channelText = !channels.length ? '未配置'
          : channels.length === 1 ? (channels[0] === 'email' && !smtpOn ? '仅邮件（SMTP 未开启）' : ruleChannelLabel(channels[0]))
            : channels.every((value) => value === 'both') ? (smtpOn ? '桌面 + 邮件' : '仅桌面') : '桌面 / 邮件';
        return `<div class="list-row"><strong>${esc(type.label)}</strong><div class="chips">${offsets}</div><span class="row-meta">${esc(channelText)}</span><button class="switch ${enabled ? 'on' : ''}" data-live-rule-toggle="${eventType}" aria-label="${enabled ? '停用' : '启用'}${esc(type.label)}提醒"></button>${btn('编辑', 'small', `data-live-rule-edit="${eventType}"`)}</div>`;
      }).join('');
    }

    const ensureTabFilter = (panel, key, html) => {
      if (!panel) return;
      let card = $(`[data-tab-filter="${key}"]`, panel);
      if (!card) {
        panel.insertAdjacentHTML('afterbegin', `<div class="filter-card" data-tab-filter="${key}"></div>`);
        card = $(`[data-tab-filter="${key}"]`, panel);
      }
      card.innerHTML = `<div class="filter-row">${html}</div>`;
    };

    const taskKeyword = state.reminderTaskKeyword.trim().toLowerCase();
    const matchTask = (task) => {
      if (state.reminderTaskStatus && task.state !== state.reminderTaskStatus) return false;
      if (state.reminderTaskChannel && task.channel !== state.reminderTaskChannel) return false;
      if (!inRange(task.due_at, state.reminderTaskDateFrom, state.reminderTaskDateTo)) return false;
      return !taskKeyword || [task.company, task.position, task.reason].some((value) => String(value || '').toLowerCase().includes(taskKeyword));
    };
    const tasks = (audit.tasks || []).filter(matchTask).sort((a, b) => (parse(b.due_at) || 0) - (parse(a.due_at) || 0));
    const tasksCard = $('[data-view-panel="tasks"] .list-card', page);
    if (tasksCard) {
      const tasksPanel = tasksCard.closest('[data-view-panel="tasks"]');
      ensureTabFilter(tasksPanel, 'tasks', `
        <div class="search-wrap">${icon('search', 13)}<input class="control search-control" data-live-reminder-task-keyword value="${esc(state.reminderTaskKeyword)}" placeholder="公司 / 岗位 / 原因"></div>
        <select class="control" data-live-reminder-task-status>
          <option value=""${!state.reminderTaskStatus ? ' selected' : ''}>全部状态</option>
          ${[['scheduled', '待执行'], ['accepted', '已接受'], ['failed', '失败'], ['unknown', '待核对'], ['missed', '漏发'], ['skipped', '已跳过']].map(([value, label]) => `<option value="${value}"${state.reminderTaskStatus === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
        <select class="control" data-live-reminder-task-channel>
          <option value=""${!state.reminderTaskChannel ? ' selected' : ''}>全部渠道</option>
          <option value="browser"${state.reminderTaskChannel === 'browser' ? ' selected' : ''}>桌面提醒</option>
          <option value="email"${state.reminderTaskChannel === 'email' ? ' selected' : ''}>邮件</option>
        </select>
        ${btn(dateLabel(state.reminderTaskDateFrom, state.reminderTaskDateTo), 'small ghost', 'data-live-reminder-task-date')}
        <span class="spacer"></span>${btn('清空筛选', 'small ghost', 'data-live-reminder-task-clear')}`);
      tasksCard.classList.add('live-scroll');
      tasksCard.innerHTML = tasks.length ? tasks.map((task) => {
        const due = parse(task.due_at);
        const stateLabel = statusOf(task.state);
        const channel = task.channel === 'email' ? '邮件' : '桌面';
        return `<div class="list-row"><span class="date-cell">${due ? `${monthDay(due)} ${clock(due)}` : ''}</span><div class="row-main"><div class="row-title"><span>${esc(task.company || '')}${task.position ? ` · ${esc(task.position)}` : ''}</span>${tag(stateLabel[0], stateLabel[1])}${task.overdue ? tag('已到期', 'red') : ''}</div><div class="row-meta"><span>${esc(offsetLabel(task.offset_minutes || 0))}</span><span>${esc(channel)}</span><span>${esc(task.reason || '')}</span></div></div><div class="row-actions">${['failed', 'unknown'].includes(task.state) ? btn('重试', 'small primary', `data-live-reminder-retry="${esc(task.id)}"`) : ''}${btn('详情', 'small ghost', `data-live-reminder-task="${esc(task.id)}"`)}</div></div>`;
      }).join('') : emptyState('这个筛选下没有提醒任务');
    }

    const attemptKeyword = state.reminderAttemptKeyword.trim().toLowerCase();
    const matchAttempt = (attempt) => {
      if (state.reminderAttemptStatus && attempt.state !== state.reminderAttemptStatus) return false;
      if (state.reminderAttemptChannel && attempt.channel !== state.reminderAttemptChannel) return false;
      if (!inRange(attempt.started_at, state.reminderAttemptDateFrom, state.reminderAttemptDateTo)) return false;
      return !attemptKeyword || [attempt.company, attempt.error].some((value) => String(value || '').toLowerCase().includes(attemptKeyword));
    };
    const attempts = (audit.attempts || []).filter(matchAttempt).sort((a, b) => (parse(b.started_at) || 0) - (parse(a.started_at) || 0));
    const attemptsCard = $('[data-view-panel="attempts"] .list-card', page);
    if (attemptsCard) {
      const attemptsPanel = attemptsCard.closest('[data-view-panel="attempts"]');
      ensureTabFilter(attemptsPanel, 'attempts', `
        <div class="search-wrap">${icon('search', 13)}<input class="control search-control" data-live-reminder-attempt-keyword value="${esc(state.reminderAttemptKeyword)}" placeholder="公司 / 错误原因"></div>
        <select class="control" data-live-reminder-attempt-status>
          <option value=""${!state.reminderAttemptStatus ? ' selected' : ''}>全部状态</option>
          ${[['accepted', '已接受'], ['failed', '失败'], ['unknown', '待核对']].map(([value, label]) => `<option value="${value}"${state.reminderAttemptStatus === value ? ' selected' : ''}>${label}</option>`).join('')}
        </select>
        <select class="control" data-live-reminder-attempt-channel>
          <option value=""${!state.reminderAttemptChannel ? ' selected' : ''}>全部渠道</option>
          <option value="browser"${state.reminderAttemptChannel === 'browser' ? ' selected' : ''}>桌面提醒</option>
          <option value="email"${state.reminderAttemptChannel === 'email' ? ' selected' : ''}>邮件</option>
        </select>
        ${btn(dateLabel(state.reminderAttemptDateFrom, state.reminderAttemptDateTo), 'small ghost', 'data-live-reminder-attempt-date')}
        <span class="spacer"></span>${btn('清空筛选', 'small ghost', 'data-live-reminder-attempt-clear')}`);
      attemptsCard.classList.add('live-scroll');
      const notice = attemptsPanel && $('.dialog-notice', attemptsPanel);
      if (notice) notice.textContent = '投递尝试记录每一次提醒实际执行的结果：桌面通知是否展示、邮件是否被 SMTP 接受，以及失败或待核对的原因。它回答“这次提醒到底发没发出去”，不改变日程本身。';
      attemptsCard.innerHTML = attempts.length ? attempts.map((attempt) => {
        const started = parse(attempt.started_at);
        const stateLabel = statusOf(attempt.state);
        return `<div class="list-row"><span class="date-cell">${started ? `${monthDay(started)} ${clock(started)}` : ''}</span><div class="row-main"><div class="row-title"><span>${esc(attempt.company || '')} · ${attempt.channel === 'email' ? '邮件' : '桌面'}投递</span>${tag(stateLabel[0], stateLabel[1])}</div><div class="row-meta"><span>${esc(attempt.error || (attempt.state === 'accepted' ? '服务器已接受，送达状态无法确认' : '无错误'))}</span></div></div><div class="row-actions">${btn('详情', 'small ghost', `data-live-reminder-attempt="${esc(attempt.id)}"`)}</div></div>`;
      }).join('') : emptyState('这个筛选下没有投递记录');
    }
  }

  function reminderRulesOf(type) {
    const data = mailData();
    const rules = (data.rules && data.rules.length ? data.rules : state.rules) || [];
    return rules.filter((rule) => rule.event_type === type).slice().sort((a, b) => b.offset_minutes - a.offset_minutes);
  }

  function openRuleEditor(type) {
    const typeInfo = typeOf(type);
    const initial = reminderRulesOf(type).map((rule) => ({ id: rule.id, offset: rule.offset_minutes, enabled: !!rule.enabled, channel: rule.channel || 'both' }));
    let draft = initial.map((rule) => ({ ...rule }));
    if (!draft.length) draft = [{ id: null, offset: 60, enabled: true, channel: 'both' }];
    let added = 0;
    const body = () => `
      <div class="dialog-notice">按安排类型分行；同一类型不能出现相同的提前分钟数。修改一行会整体替换这一行；移除一行后点「保存」才会真正删除。邮件提醒是否启用由 SMTP 设置决定。</div>
      <div class="stack" style="margin-top:10px" data-live-rule-rows>${draft.map((row, index) => `
        <div class="filter-row" data-live-rule-row="${index}">
          <label class="form-field"><span>提前分钟</span><input type="number" min="0" max="10080" data-live-rule-offset value="${row.offset}"></label>
          <label class="form-field"><span>投递渠道</span><select data-live-rule-channel>${ruleChannelOptions(row.channel)}</select></label>
          <label class="form-field"><span>状态</span><select data-live-rule-enabled><option value="true"${row.enabled ? ' selected' : ''}>启用</option><option value="false"${!row.enabled ? ' selected' : ''}>停用</option></select></label>
          <span class="spacer"></span>
          ${btn('移除', 'small ghost', `data-live-rule-remove="${index}"`)}
        </div>`).join('')}</div>
      <div class="app-actions" style="margin-top:10px">
        ${btn('再加一行', 'small ghost', 'data-live-rule-add')}
        <span class="spacer"></span>
        ${btn('保存', 'small primary', 'data-live-rule-save')}
      </div>`;
    const syncDraft = () => {
      const dialog = $('#prototype-dialog');
      if (!dialog) return false;
      draft = $$('[data-live-rule-row]', dialog).map((row) => ({
        id: draft[Number(row.dataset.liveRuleRow)]?.id ?? null,
        offset: Number($('[data-live-rule-offset]', row).value),
        channel: $('[data-live-rule-channel]', row).value || 'both',
        enabled: $('[data-live-rule-enabled]', row).value === 'true'
      }));
      return true;
    };
    const render = () => openDialog({ title: `${typeInfo.label}提醒规则`, desc: '提前 0—10080 分钟 · 可设多条', hideFooter: true, body: body() });
    render();
    if (window.__ruleEditorHandler) document.removeEventListener('click', window.__ruleEditorHandler, true);
    const handler = (event) => {
      const dialog = $('#prototype-dialog');
      if (!dialog || !dialog.open) return;
      if (event.target.closest('[data-live-rule-add]')) {
        event.preventDefault(); syncDraft(); draft.push({ id: null, offset: 30, enabled: true, channel: 'both' }); added += 1; render(); return;
      }
      const remove = event.target.closest('[data-live-rule-remove]');
      if (remove) {
        event.preventDefault(); syncDraft(); draft.splice(Number(remove.dataset.liveRuleRemove), 1); render(); return;
      }
      const save = event.target.closest('[data-live-rule-save]');
      if (!save) return;
      event.preventDefault(); syncDraft();
      if (!draft.length) { toast('至少保留一条规则，或把状态设为停用', true); return; }
      const seen = new Set();
      for (const row of draft) {
        if (!Number.isInteger(row.offset) || row.offset < 0 || row.offset > 10080) { toast('提前量应为 0—10080 的整数分钟', true); return; }
        if (seen.has(row.offset)) { toast(`提前 ${row.offset} 分钟重复了`, true); return; }
        seen.add(row.offset);
      }
      (async () => {
        try {
          await run('mail-workflow', 'reminder.rules', { event_type: type, initial, batch: draft });
          closeDialog();
          toast('提醒规则已保存');
          await refreshPluginViews();
        } catch (error) { toast(error.message, true); }
      })();
    };
    document.addEventListener('click', handler, true);
    window.__ruleEditorHandler = handler;
  }

  function openNewRuleDialog() {
    const types = Object.keys(TYPES);
    openDialog({
      title: '新增提醒规则',
      desc: '选择安排类型、提前量和投递渠道；保存后写入提醒规则。',
      hideFooter: true,
      body: `
        <div class="form-grid" style="margin-top:10px">
          <label class="form-field"><span>安排类型</span><select data-new-rule-type>${optionsOf(types, 'interview', (value) => typeOf(value).label)}</select></label>
          <label class="form-field"><span>提前分钟</span><input type="number" min="0" max="10080" data-new-rule-offset value="30"></label>
          <label class="form-field"><span>投递渠道</span><select data-new-rule-channel>${ruleChannelOptions('both')}</select></label>
          <label class="form-field"><span>状态</span><select data-new-rule-enabled><option value="true" selected>启用</option><option value="false">停用</option></select></label>
        </div>
        <div class="dialog-notice" style="margin-top:10px">同一安排类型不能出现相同的提前分钟数；邮件渠道仍受 SMTP 设置约束。</div>
        <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('保存规则', 'small primary', 'data-new-rule-save')}${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
    const dialog = $('#prototype-dialog');
    const handler = async (event) => {
      if (!event.target.closest('[data-new-rule-save]')) return;
      event.preventDefault();
      event.stopPropagation();
      const type = $('[data-new-rule-type]', dialog).value;
      const offset = Number($('[data-new-rule-offset]', dialog).value);
      const channel = $('[data-new-rule-channel]', dialog).value;
      const enabled = $('[data-new-rule-enabled]', dialog).value === 'true';
      if (!Number.isInteger(offset) || offset < 0 || offset > 10080) { toast('提前量应为 0—10080 的整数分钟', true); return; }
      try {
        await run('mail-workflow', 'reminder.rules', { create: true, event_type: type, offset_minutes: offset, channel, enabled });
        closeDialog();
        toast(`已新增${typeOf(type).label}提醒`);
        await refreshPluginViews();
      } catch (error) { toast(error.message, true); }
    };
    dialog.addEventListener('click', handler, true);
    dialog.addEventListener('close', () => dialog.removeEventListener('click', handler, true), { once: true });
  }

  async function toggleRuleType(type, button) {
    const rules = reminderRulesOf(type);
    const enabling = !rules.some((rule) => rule.enabled);
    // 先切开关再等插件：一次写入整类规则，避免逐条串行造成的明显延迟。
    if (button) { button.classList.toggle('on', enabling); button.setAttribute('aria-busy', 'true'); }
    try {
      if (rules.length) await run('mail-workflow', 'reminder.rules', { event_type: type, enabled: enabling, all: true });
      toast(`${typeOf(type).label}提醒已${enabling ? '启用' : '停用'}`);
      await refreshPluginViews();
    } catch (error) {
      if (button) button.classList.toggle('on', !enabling);
      toast(error.message, true);
    } finally {
      if (button) button.removeAttribute('aria-busy');
    }
  }

  async function executeReminders() {
    try {
      await run('mail-workflow', 'reminder.tick');
      toast('已开始执行到期提醒');
      setTimeout(() => { void refreshPluginViews(); }, 1600);
    } catch (error) { toast(error.message, true); }
  }

  async function retryReminder(id) {
    try { await run('mail-workflow', 'reminder.retry', { id: Number(id) }); toast('已重新排入投递'); await refreshPluginViews(); }
    catch (error) { toast(error.message, true); }
  }

  async function openAuditPages(kind, page = 0, query = '') {
    try {
      const result = await run('mail-workflow','mail.history',{ kind, page, query, limit: 30 });
      const tasks = kind === 'tasks';
      state.auditCache ||= { tasks: new Map(), attempts: new Map() };
      state.auditCache[kind].clear();
      for (const row of result.rows) state.auditCache[kind].set(String(row.id),row);
      openDialog({title: tasks ? '全部提醒任务' : '全部投递尝试',desc: '邮件插件 · 共 ' + result.total + ' 条',body:
        `<div class="app-actions"><input class="control" placeholder="公司名称" value="${esc(query)}" data-audit-query>
        <button class="btn small" data-audit-search>查找</button><button class="btn small" data-audit-pages="${tasks ? 'attempts' : 'tasks'}">${tasks ? '投递尝试' : '提醒任务'}</button></div>
        ${result.rows.map(row=>`<div class="list-row"><div class="row-main">${esc(row.company || '未关联公司')} · ${esc(timeText(row.due_at || row.started_at))} · ${esc(statusOf(row.state)[0])}</div><button class="btn small" data-live-reminder-${tasks?'task':'attempt'}="${esc(row.id)}">详情</button></div>`).join('') || emptyState('没有匹配记录')}
        <div class="app-actions"><button class="btn small" data-audit-prev ${result.page ? '' : 'disabled'}>上一页</button>${result.page+1}/${result.count||1}<button class="btn small" data-audit-next ${result.page+1<result.count?'':'disabled'}>下一页</button></div>` });
      $('[data-audit-prev]').onclick = () => openAuditPages(kind,result.page-1,query);
      $('[data-audit-next]').onclick = () => openAuditPages(kind,result.page+1,query);
      $('[data-audit-search]').onclick = () => openAuditPages(kind,0,$('[data-audit-query]').value.trim());
    } catch (error) { toast(error.message,true); }
  }
  function reminderEventButton(record) {
    const data = mailData();
    const messageId = data.source === 'plugin' && plugin('mail-workflow')?.events?.find(e => String(e.id) === String(record.event_id))?.message_id;
    const event = state.events.find(e => data.source === 'plugin' ? messageId && e.message_id === messageId : String(e.id) === String(record.event_id));
    return btn(event ? '查看对应场次' : '场次不可用', 'small ghost', `data-return-task="${esc(record.task_id || record.id)}" data-notice-event="${esc(event?.id || '')}"`);
  }
  async function openReminderTask(id) {
    let attempts = (mailData().audit || state.audit || {}).attempts || [];
    if (pluginEnabled('mail-workflow') && mailData().source === 'plugin') {
      try {
        const [info, related] = await Promise.all(['tasks','attempts'].map(kind => run('mail-workflow','mail.history',{ kind, taskId:id, limit:100 })));
        state.auditCache ||= { tasks:new Map(), attempts:new Map() };
        if (info.rows.length) state.auditCache.tasks.set(String(id),info.rows[0]);
        attempts = related.rows;
        for (const row of attempts) state.auditCache.attempts.set(String(row.id),row);
      } catch (error) { toast(error.message,true); }
    }
    const task = ((mailData().audit || state.audit || {}).tasks || []).find((row) => String(row.id) === String(id)) || state.auditCache?.tasks.get(String(id));
    if (!task) { toast('任务已变化，请刷新后重试', true); return; }
    const due = parse(task.due_at);
    const stateLabel = statusOf(task.state);
    openDialog({
      title: `${task.company || '提醒任务'}${task.position ? ` · ${task.position}` : ''}`,
      desc: `${due ? `${fullDay(due)} ${clock(due)}` : '时间未知'} · ${task.channel === 'email' ? '邮件' : '桌面'}`,
      hideFooter: true,
      body: `<div class="form-grid">
        ${field('状态', stateLabel[0])}
        ${field('提前量', offsetLabel(task.offset_minutes || 0))}
        ${reminderEventButton(task)}
        ${field('安排版本', task.revision ?? '')}
        ${field('已尝试', task.attempts ?? '')}
        ${attempts.filter(a => String(a.task_id) === String(task.id)).map(a => btn('查看尝试 · ' + a.started_at, 'small ghost', `data-live-reminder-attempt="${esc(a.id)}"`)).join('')}
        ${field('原因', task.reason || '', true)}
        ${task.error ? field('错误', task.error, true) : ''}
      </div>
      <div class="app-actions" style="margin-top:12px">
        ${['failed', 'unknown'].includes(task.state) ? btn('重试投递', 'small primary', `data-live-reminder-retry="${esc(task.id)}"`) : ''}
        <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
      </div>`
    });
  }

  function openReminderAttempt(id) {
    const attempt = ((mailData().audit || state.audit || {}).attempts || []).find((row) => String(row.id) === String(id)) || state.auditCache?.attempts.get(String(id));
    if (!attempt) { toast('投递记录已变化，请刷新后重试', true); return; }
    const started = parse(attempt.started_at);
    const stateLabel = statusOf(attempt.state);
    openDialog({
      title: `${attempt.company || '提醒投递'} · ${attempt.channel === 'email' ? '邮件' : '桌面'}`,
      desc: started ? `${fullDay(started)} ${clock(started)}` : '',
      hideFooter: true,
      body: `<div class="form-grid">
        ${field('结果', stateLabel[0])}
        ${field('服务器响应', attempt.response || attempt.error || '无')}
        ${btn('返回任务 ' + attempt.task_id, 'small ghost', `data-live-reminder-task="${esc(attempt.task_id)}"`)}
        ${reminderEventButton(attempt)}
        ${field('说明', '“已接受”只表示服务器接收请求；SMTP 不能确认最终送达，因此未知结果保留可重试入口。', true)}
      </div>
      <div class="app-actions" style="margin-top:12px"><span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}</div>`
    });
  }

  function openMailJob(id) {
    const job = (mailData().jobs || []).find((row) => String(row.id) === String(id));
    if (!job) { toast('读取记录已变化，请刷新后重试', true); return; }
    const at = parse(job.finished_at || job.started_at);
    openDialog({
      title: '邮件读取详情',
      desc: at ? `${fullDay(at)} ${clock(at)}` : '',
      hideFooter: true,
      body: `<div class="form-grid">
        ${field('状态', job.state || '')}
        ${field('模式', job.mode === 'recent' ? `最近 ${job.limit || 50} 封` : job.mode === '7d' ? '最近 7 天' : '上次成功之后增量')}
        ${field('扫描', job.scanned ?? 0)}
        ${field('相关', job.relevant ?? 0)}
        ${field('待确认', job.pending ?? 0)}
        ${field('重复', job.duplicates ?? 0)}
        ${field('错误', job.errors ?? 0)}
        ${field('实际范围', job.range || job.detail || '')}
        ${field('错误说明', job.error || '无', true)}
      </div>
      <div class="app-actions" style="margin-top:12px">
        ${['running', 'cancelling'].includes(job.state) ? btn('取消这次读取', 'small ghost', `data-live-mail-cancel="${esc(job.id)}"`) : ''}
        <span class="spacer"></span>${btn('关闭', 'small ghost', 'data-live-close')}
      </div>`
    });
  }

  function renderOfflineNotice() {
    if (!state.errors.length) return;
    const page = $('#page-today');
    const content = page && $('.app-content', page);
    if (!content) return;
    const notice = document.createElement('div');
    notice.className = 'dialog-notice';
    notice.style.marginBottom = '12px';
    notice.textContent = `没有读到本地求职数据库，当前仍是原型示例数据。${state.errors[0]}`;
    content.prepend(notice);
  }

  /* ------------------------------ 事件委托 ------------------------------ */

  /* 停用插件的页面不再可进入：设置页的业务入口、今日/成长里的来源链接都是动态生成的，
     只隐藏导航不够。这里在捕获阶段统一拦截所有 data-goto，确保历史数据还在，但入口真的关闭。 */
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-goto]');
    if (!trigger) return;
    const plugin = PAGE_PLUGIN[trigger.dataset.goto];
    if (!plugin || !pluginDisabled(plugin)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    toast('该页面的插件已停用，重新启用后才能进入；历史数据仍保留在本机', true);
  }, true);

  /* 「读取邮箱」「邮箱设置」在原型里是示例表单；这里在捕获阶段拦下，
     改读本地库的真实配置，避免点开看到不存在的账号与“上次成功”时间。 */
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-dialog="readMail"], [data-dialog="mailSettings"]');
    if (!trigger) return;
    event.stopPropagation();
    event.preventDefault();
    void openMailSettingsDialog(trigger.dataset.dialog === 'readMail');
  }, true);

  /* 「新增规则」在原型里是示例弹窗；换成真实的新增规则表单。 */
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-dialog="rule"]');
    if (!trigger) return;
    event.stopPropagation();
    event.preventDefault();
    openNewRuleDialog();
  }, true);

  /* 「添加安排」在原型里是示例表单：捕获阶段换成真实新建，写进客户端库。 */
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[data-dialog="eventEdit"]');
    if (!trigger) return;
    event.stopPropagation();
    event.preventDefault();
    openCreateEventDialog();
  }, true);

  /* 原型里的日期按钮弹的是硬编码区间，「清空筛选」会先弹一句假提示再由本文件重绘。
     这两个都在捕获阶段拦下，改成真实筛选，避免出现「点了没反应」和两套提示。 */
  document.addEventListener('click', (event) => {
    const dateTrigger = event.target.closest('#page-recruitment [data-date], #page-timeline [data-date]');
    if (dateTrigger) {
      event.stopPropagation();
      event.preventDefault();
      const inRecruitment = !!dateTrigger.closest('#page-recruitment');
      openDateRangeDialog(inRecruitment ? 'recruitment' : 'timeline');
      return;
    }
    const clearTrigger = event.target.closest('#page-recruitment [data-clear-filters], #page-timeline [data-clear-filters]');
    if (!clearTrigger) return;
    event.stopPropagation();
    event.preventDefault();
    if (clearTrigger.closest('#page-recruitment')) {
      resetRecruitView();
      void renderRecruitment();
      toast('已清空筛选');
    } else {
      state.eventKeyword = '';
      state.eventType = '';
      state.eventStatus = '';
      state.eventDateFrom = '';
      state.eventDateTo = '';
      renderTimeline();
      toast('已清空筛选');
    }
  }, true);

  /* ------------------------------ 日期范围选择 ------------------------------ */

  const dpState = { scope: '', from: '', to: '', base: null };

  const dpIso = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

  /** 每天有多少条记录：月历上的色块按这个染，有数据的日子一眼能看出来。 */
  function dpDailyCounts(scope) {
    const counts = new Map();
    const bump = (value) => {
      const date = parse(value);
      if (!date) return;
      const key = dpIso(date);
      counts.set(key, (counts.get(key) || 0) + 1);
    };
    if (scope === 'recruitment') {
      // 月历染色直接读服务端 facets.days：整库每天的条数已经在 SQL 里聚合好，不用当前页去猜
      const days = state.recruit.data?.facets?.days || {};
      for (const [key, count] of Object.entries(days)) counts.set(key, Number(count) || 0);
    } else if (scope === 'mail') {
      (mailData().messages || []).forEach((row) => bump(row.received_at));
    } else if (scope === 'materials') {
      (materialsData().materials || []).forEach((row) => bump(row.updated_at));
    } else if (scope === 'reminder') {
      ((mailData().audit || state.audit || {}).tasks || []).forEach((row) => bump(row.due_at));
    } else if (scope === 'growth') {
      (growthData().facts || []).forEach((row) => bump(row.at));
    } else {
      state.events.forEach((event) => bump(event.start_time));
    }
    return counts;
  }

  function dpTone(count) {
    if (!count) return '';
    if (count <= 1) return 'lv1';
    if (count <= 3) return 'lv2';
    if (count <= 6) return 'lv3';
    return 'lv4';
  }

  function dpMonth(year, month, counts) {
    const offset = (new Date(year, month, 1).getDay() + 6) % 7;
    const days = new Date(year, month + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < offset; i += 1) cells.push('<span class="dp-blank"></span>');
    for (let day = 1; day <= days; day += 1) {
      const iso = dpIso(new Date(year, month, day));
      const count = counts.get(iso) || 0;
      const isFrom = iso === dpState.from;
      const isTo = iso === dpState.to;
      const within = !!(dpState.from && dpState.to && iso > dpState.from && iso < dpState.to);
      const cls = ['dp-day', dpTone(count), isFrom ? 'is-from' : '', isTo ? 'is-to' : '', within ? 'in-range' : ''].filter(Boolean).join(' ');
      cells.push(`<button type="button" class="${cls}" data-dp-day="${iso}" aria-label="${year} 年 ${month + 1} 月 ${day} 日${count ? `，${count} 条记录` : ''}">${day}</button>`);
    }
    return `<div class="dp-month"><div class="dp-month-head"><strong>${year} 年 ${month + 1} 月</strong></div>`
      + `<div class="dp-weekdays">${['一', '二', '三', '四', '五', '六', '日'].map((week) => `<span>${week}</span>`).join('')}</div>`
      + `<div class="dp-days">${cells.join('')}</div></div>`;
  }

  function renderDatePicker() {
    const body = $('#dialog-body');
    if (!body || !dpState.base) return;
    const counts = dpDailyCounts(dpState.scope);
    const year = dpState.base.getFullYear();
    const month = dpState.base.getMonth();
    const next = new Date(year, month + 1, 1);
    const presets = [['all', '全部时间'], ['7d', '近 7 天'], ['30d', '近 30 天'], ['month', '本月'], ['year', '今年']];
    const currentPreset = presets.find(([key]) => {
      const [from, to] = presetRange(key);
      return from === dpState.from && to === dpState.to;
    });
    const rangeText = dpState.from || dpState.to
      ? `${dpState.from || '最早'} — ${dpState.to || dpState.from || '最新'}`
      : '不限时间';
    body.innerHTML = `<div class="dp">
      <div class="dp-top">
        <div class="chips dp-presets">${presets.map(([key, label]) => `<button type="button" class="filter-chip${currentPreset && currentPreset[0] === key ? ' active' : ''}" data-dp-preset="${key}" data-live-date-preset="${key}">${label}</button>`).join('')}</div>
        <div class="dp-nav">${btn('‹', 'small ghost', 'data-dp-nav="-1" aria-label="往前两个月"')}${btn('›', 'small ghost', 'data-dp-nav="1" aria-label="往后两个月"')}</div>
      </div>
      <div class="dp-months">${dpMonth(year, month, counts)}${dpMonth(next.getFullYear(), next.getMonth(), counts)}</div>
      <div class="dp-foot"><span class="dp-range">${rangeText}</span><span class="spacer"></span>${btn('取消', 'small ghost', 'data-dp-cancel')}${btn('应用', 'small primary', `data-dp-apply data-live-date-apply="${dpState.scope}"`)}</div>
    </div>`;
  }

  /** 没有选过区间时，月历落在「最近一条记录」那个月：默认就能看到有色的日子，不用先翻月。 */
  function dpAnchorDate(scope) {
    const dates = [];
    const push = (value) => { const date = parse(value); if (date) dates.push(date); };
    if (scope === 'recruitment') {
      const keys = Object.keys(state.recruit.data?.facets?.days || {}).sort();
      const latest = keys.length ? parse(`${keys[keys.length - 1]}T12:00:00`) : null;
      if (latest) dates.push(latest);
    } else if (scope === 'mail') {
      (mailData().messages || []).forEach((row) => push(row.received_at));
    } else if (scope === 'mailPending') {
      (mailData().pending || []).forEach((row) => push(row.received_at));
    } else if (scope === 'materials') {
      (materialsData().materials || []).forEach((row) => push(row.updated_at));
    } else if (scope === 'reminder' || scope === 'reminderTask') {
      ((mailData().audit || state.audit || {}).tasks || []).forEach((row) => push(row.due_at));
    } else if (scope === 'reminderAttempt') {
      ((mailData().audit || state.audit || {}).attempts || []).forEach((row) => push(row.started_at));
    } else if (scope === 'growth') {
      (growthData().facts || []).forEach((row) => push(row.at));
    } else {
      state.events.forEach((event) => push(event.start_time));
    }
    if (!dates.length) return new Date();
    return new Date(Math.max(...dates.map((date) => date.getTime())));
  }

  /** 双月范围选择：预设 chips + 两天一月历，点两端选区间，应用后才写状态。 */
  function openDateRangeDialog(scope) {
    const view = scope === 'recruitment' ? recruitView() : null;
    const current = {
      mail: [state.mailDateFrom, state.mailDateTo],
      mailPending: [state.mailPendingDateFrom, state.mailPendingDateTo],
      materials: [state.materialDateFrom, state.materialDateTo],
      reminder: [state.reminderDateFrom, state.reminderDateTo],
      reminderTask: [state.reminderTaskDateFrom, state.reminderTaskDateTo],
      reminderAttempt: [state.reminderAttemptDateFrom, state.reminderAttemptDateTo],
      growth: [state.growthFrom, state.growthTo],
      recruitment: view ? [view.from, view.to] : ['', ''],
      timeline: [state.eventDateFrom, state.eventDateTo]
    }[scope] || [state.eventDateFrom, state.eventDateTo];
    const titles = { recruitment: recruitIsSma() ? '按发布日期筛选' : '按发布时间筛选', mail: '按接收时间筛选', mailPending: '按接收时间筛选', materials: '按资料更新时间筛选', reminder: '按任务到期时间筛选', reminderTask: '按任务到期时间筛选', reminderAttempt: '按投递时间筛选', growth: '按成长记录时间筛选' };
    dpState.scope = scope;
    dpState.from = current[0];
    dpState.to = current[1];
    // 右栏放「结束月」，左栏放前一个月：默认看到的就是上个月 + 这个月
    const anchor = dpState.to || dpState.from
      ? (parse(`${dpState.to || dpState.from}T00:00:00`) || new Date())
      : dpAnchorDate(scope);
    dpState.base = new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1);
    openDialog({
      title: titles[scope] || '按安排时间筛选',
      desc: '点两天选区间，日期上的色块表示当天有多少条记录。',
      hideFooter: true,
      body: ''
    });
    renderDatePicker();
  }

  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-local-import]')) { event.preventDefault(); openLocalImportChooser({}); return; }
    if (event.target.closest('[data-local-guide]')) { event.preventDefault(); void openLocalGuide(); return; }
    if (event.target.closest('[data-local-copy-guide]')) { event.preventDefault(); void copyLocalGuide(); return; }
    const submissionOpen = event.target.closest('[data-submission-open]');
    if (submissionOpen) {
      event.preventDefault();
      const target = submissionOpen.dataset.submissionOpen;
      if (target === 'submit') void openSubmissionFlow();
      else if (target === 'mine') void openMySubmissionsDialog();
      else if (target === 'pr-guide') void openPrGuideDialog();
      return;
    }
    const localReimport = event.target.closest('[data-local-reimport]');
    if (localReimport) { event.preventDefault(); openLocalImportChooser({ reimportOf: localReimport.dataset.localReimport }); return; }
    const localManage = event.target.closest('[data-local-manage]');
    if (localManage) {
      event.preventDefault();
      void window.communityShell.request({ type: 'details', pluginId: localManage.dataset.localManage })
        .then((plugin) => window.workbenchLiveData.showCommunityDetails(plugin))
        .catch((error) => toast(error.message || '未能读取插件详情', true));
      return;
    }
    // 主题与密度：原型的 setTheme / setDensity 不是全局函数，persist.js 的 hook 接不上，
    // 这里在原型改完 DOM 之后把结果写回主进程，刷新后才是同一个状态。
    if (event.target.closest('[data-density], [data-theme-toggle], [data-theme-choice]')) {
      setTimeout(() => {
        const density = document.querySelector('.client-frame')?.classList.contains('compact') ? 'compact' : 'comfortable';
        const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
        void Promise.resolve(bridge.save('ui_prefs', { theme, density })).catch(() => {});
      }, 0);
    }
    // 后台任务：取消按钮直接调真实插件命令；完成后可跳到对应页面。
    if (event.target.closest('[data-all-tasks]')) {
      document.querySelectorAll('.action-menu').forEach((node) => node.remove());
      openDialog({ title: '全部任务', desc: '当前任务与最近完成记录', body: liveTaskEntries().map(taskEntryMarkup).join('') });
      return;
    }
    const taskCancel = event.target.closest('[data-live-task-cancel]');
    if (taskCancel) {
      event.preventDefault();
      document.querySelectorAll('.action-menu').forEach((node) => node.remove());
      void cancelLiveTask(taskCancel.dataset.liveTaskCancel, taskCancel.dataset.liveTaskId);
      return;
    }
    const taskOpen = event.target.closest('[data-live-task-open]');
    if (taskOpen) {
      event.preventDefault();
      document.querySelectorAll('.action-menu').forEach((node) => node.remove());
      const { entryKind, entryId, pluginId } = taskOpen.dataset;
      if (entryKind !== 'community' && !pluginEnabled(pluginId)) { toast('该插件已停用'); return; }
      if (entryKind === 'mail') { livePage('inbox'); openMailJob(entryId); }
      else if (entryKind === 'group') { livePage('recruitment'); void openRecruitMessagesDialog(entryId); }
      else if (entryKind === 'reminder') livePage('reminders');
      else if (taskOpen.dataset.liveTaskOpen === 'community') {
        const plugin = window.communityShell.find(taskOpen.dataset.pluginId);
        if (plugin) void window.communityShell.open(plugin.id, { pageId: plugin.pages[0].id });
      } else livePage(taskOpen.dataset.liveTaskOpen);
      return;
    }

    // 「保存到每日手账」：写今天的 daily_entries，和每日手账页是同一份数据
    const journalSave = event.target.closest('[data-live-journal-save]');
    if (journalSave) {
      event.preventDefault();
      const card = journalSave.closest('section.card');
      const input = card && $('textarea', card);
      const content = (input ? input.value : '').trim();
      if (!content) { toast('先写一句再保存', true); return; }
      const date = dayKey(new Date());
      void bridge.write('daily.create', { entry_date: date, content }).then(async (result) => {
        if (!result.ok) { toast(result.error || '保存失败', true); return; }
        if (input) input.value = '';
        toast('已存进今天的每日手账');
        // 手账页在同一份 DOM 里，顺手让它重画，切过去就能看到这张便签
        try { await window.workbenchLiveTodos?.reload?.(); } catch { /* 手账模块没就绪时忽略 */ }
      });
      return;
    }
    // 外链一律交给系统浏览器：渲染进程不能发请求，窗口也不允许新开页面
    const importing = event.target.closest('[data-import-source]');
    if (importing) {
      importing.disabled = true;
      const source = importing.dataset.importSource;
      const request = source === 'mail' ? run('mail-workflow', 'mail.import', {}) :
        run('recruitment', 'postings.import', { source: source === 'sma' ? 'sma' : 'wechat' });
      void request.then(async result => {
        if (!result?.cancelled) {
          await refreshPluginViews({ full: true });
          toast('已完成导入，请核对记录');
        }
      }).catch(error => toast(error.message, true)).finally(() => { importing.disabled = false; });
      return;
    }
    if (event.target.closest('[data-group-settings]')) {
      const source = recruitSource();
      openDialog({ title: '管理微信群', desc: '暂停定时同步会保留历史记录', hideFooter: true,
        body: `<div class="form-grid"><label class="form-field">名称<input data-group-name value="${esc(source.name)}"></label>
        <label class="form-field">同步间隔（30m、2h 或 off）<input data-group-interval value="${esc(source.schedule || 'off')}"></label></div>
        <div class="app-actions"><button class="btn" data-group-pause>暂停定时同步</button><button class="btn primary" data-group-save>保存</button></div>` });
      $('[data-group-pause]').onclick = () => { $('[data-group-interval]').value = 'off'; };
      $('[data-group-save]').onclick = async () => {
        const name = $('[data-group-name]').value.trim();
        if (!name) { toast('名称不能为空', true); return; }
        try {
          await run('recruitment', 'sources.update', { id: source.id, name, schedule: $('[data-group-interval]').value.trim() });
          closeDialog();
          await reloadRecruitment();
        } catch (error) { toast(error.message, true); }
      };
      return;
    }
    const batch = event.target.closest('[data-batch-ai]');
    if (batch) {
      if (!batch.dataset.running) void evaluateBatch(batch.dataset.batchAi, batch);
      return;
    }
    const stepChat = event.target.closest('[data-chat-step]');
    if (stepChat && state.recruit.chat) {
      state.recruit.chat.offset = Math.max(0, (state.recruit.chat.offset || 0) + 50 * Number(stepChat.dataset.chatStep));
      void loadRecruitMessages();
      return;
    }
    const origin = event.target.closest('[data-task-source]');
    if (origin) {
      const { taskSource: kind, originId: id } = origin.dataset;
      const page = { event: 'timeline', material: 'materials', sma: 'recruitment', posting: 'recruitment' }[kind];
      if (!page || pluginDisabled(PAGE_PLUGIN[page])) { toast('来源插件已停用', true); return; }
      livePage(page);
      if (kind === 'event') void openEventDialog(id);
      else if (kind === 'material') void openMaterialReader(id);
      else void api('/opportunity?kind=' + kind + '&id=' + encodeURIComponent(id)).then(result => {
        if (!result.ok || !result.data) return toast('原招聘机会已移除', true);
        if (kind === 'sma') openSmaDialog(id, result.data);
        else void openPostingDialog(id, result.data);
      });
      return;
    }
    const jumpTask = event.target.closest('[data-notice-event]');
    if (jumpTask) {
      if (jumpTask.dataset.noticeEvent) {
        const taskId = jumpTask.dataset.returnTask;
        void openEventDialog(jumpTask.dataset.noticeEvent).then(() => {
          if (taskId && $('#dialog-body [data-live-event-status]')) $('#dialog-body').insertAdjacentHTML('afterbegin', btn('返回提醒任务','small ghost',`data-live-reminder-task="${esc(taskId)}"`));
        });
      }
      else toast('场次已移除，投递记录仍保留', true);
      return;
    }
    const prepare = event.target.closest('[data-prepare-task]');
    if (prepare) {
      prepare.disabled = true;
      void bridge.write('todo.create', { name: prepare.dataset.prepareTask, priority: 'P1', source: { kind: prepare.dataset.originKind, id: prepare.dataset.originId } }).then(async result => {
        if (!result.ok) throw new Error(result.error);
        await window.workbenchLiveTodos?.reload();
        prepare.textContent = '已加入 Top Todo';
      }).catch(error => { prepare.disabled = false; toast(error.message, true); });
      return;
    }
    if (event.target.closest('[data-compare-source]')) { compareSources(); return; }
    const urlTrigger = event.target.closest('[data-live-open-url]');
    if (urlTrigger) {
      event.preventDefault();
      const url = urlTrigger.dataset.liveOpenUrl;
      if (typeof bridge.openExternal !== 'function') { toast('当前版本不支持打开外部链接', true); return; }
      const { applyId, applyKind } = urlTrigger.dataset;
      const row = applyId && opportunity(applyId);
      void bridge.openExternal(url).then(() => {
        if (!row) { toast('已在浏览器中打开'); return; }
        closeDialog();
        pendingReturn = { kind: applyKind, row };
        setTimeout(showReturn, 650);
      }).catch(error => toast(error.message || '打开链接失败', true));
      return;
    }
    // 招聘来源或列表读取失败时重试：重读客户端库并重绘，不发任何网络请求
    const refreshTrigger = event.target.closest('[data-live-refresh]');
    if (refreshTrigger) {
      event.preventDefault();
      void load({ full: true }).then(() => {
        renderAll();
        toast(state.errors.length ? `刷新完成，但有 ${state.errors.length} 项读取失败` : '已重新读取本地库', state.errors.length > 0);
      });
      return;
    }
    // 日期弹层：点两端选区间，只有「应用」才写进筛选状态
    const dpDay = event.target.closest('[data-dp-day]');
    if (dpDay) {
      event.preventDefault();
      const day = dpDay.dataset.dpDay;
      if (!dpState.from || (dpState.from && dpState.to)) { dpState.from = day; dpState.to = ''; }
      else if (day < dpState.from) { dpState.to = dpState.from; dpState.from = day; }
      else dpState.to = day;
      renderDatePicker();
      return;
    }
    const dpNav = event.target.closest('[data-dp-nav]');
    if (dpNav) {
      event.preventDefault();
      dpState.base = new Date(dpState.base.getFullYear(), dpState.base.getMonth() + (Number(dpNav.dataset.dpNav) || 0), 1);
      renderDatePicker();
      return;
    }
    const dpPreset = event.target.closest('[data-dp-preset]');
    if (dpPreset) {
      event.preventDefault();
      const [from, to] = presetRange(dpPreset.dataset.dpPreset);
      dpState.from = from;
      dpState.to = to;
      // 预设跨月时把「结束月」放到右栏，选中的区间不会跑到视野外
      const anchor = parse(`${to || from || dayKey(new Date())}T00:00:00`) || new Date();
      dpState.base = new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1);
      renderDatePicker();
      return;
    }
    const dpApply = event.target.closest('[data-dp-apply]');
    if (dpApply) {
      event.preventDefault();
      const from = dpState.from;
      const to = dpState.to || dpState.from;
      if (dpState.scope === 'recruitment') {
        const view = recruitView();
        view.from = from; view.to = to;
        state.recruit.page = 1;
        void renderRecruitment();
      } else if (dpState.scope === 'mail') {
        state.mailDateFrom = from; state.mailDateTo = to; renderInbox();
      } else if (dpState.scope === 'mailPending') {
        state.mailPendingDateFrom = from; state.mailPendingDateTo = to; renderInbox();
      } else if (dpState.scope === 'materials') {
        state.materialDateFrom = from; state.materialDateTo = to; renderMaterials();
      } else if (dpState.scope === 'reminder') {
        state.reminderDateFrom = from; state.reminderDateTo = to; renderReminders();
      } else if (dpState.scope === 'reminderTask') {
        state.reminderTaskDateFrom = from; state.reminderTaskDateTo = to; renderReminders();
      } else if (dpState.scope === 'reminderAttempt') {
        state.reminderAttemptDateFrom = from; state.reminderAttemptDateTo = to; renderReminders();
      } else if (dpState.scope === 'growth') {
        state.growthFrom = from; state.growthTo = to; renderGrowth();
      } else {
        state.eventDateFrom = from; state.eventDateTo = to; renderTimeline();
      }
      closeDialog();
      return;
    }
    const dpCancel = event.target.closest('[data-dp-cancel]');
    if (dpCancel) { event.preventDefault(); closeDialog(); return; }
    // 日程与招聘详情里的写操作：改状态、核对时间、删除、捞回
    const closeTrigger = event.target.closest('[data-live-close]');
    if (closeTrigger) { event.preventDefault(); closeDialog(); return; }
    const actionTrigger = event.target.closest('[data-live-event-act]');
    if (actionTrigger) {
      event.preventDefault();
      const act = actionTrigger.dataset.liveEventAct;
      if (act === 'create-save') {
        const payload = { event_type: 'interview' };
        $$('#dialog-body [data-create]').forEach((node) => { payload[node.dataset.create] = node.value; });
        $$('#dialog-body [data-time-key]').forEach((node) => { payload[node.dataset.timeKey] = node.value ? new Date(node.value).toISOString() : null; });
        void commit('event.create', payload, '安排已添加').then((done) => { if (done) closeDialog(); });
        return;
      }
      const eventId = actionTrigger.dataset.liveEventId;
      const record = state.events.find((row) => String(row.id) === String(eventId));
      if (!record) return;
      if (act === 'time') { openEventTimeDialog(record); return; }
      if (act === 'delete') { confirmDeleteEvent(record); return; }
      if (act === 'verify') {
        void commit('event.verify', { id: record.id, verified: !record.time_verified }, parse(record.start_time) ? (record.time_verified ? '已撤销时间确认' : '已确认日程时间') : (record.time_verified ? '已移回待定列表' : '已收进「暂未定时」，可随时填写时间'))
          .then((done) => { if (done) return parse(record.start_time) ? openEventDialog(record.id) : closeDialog(); });
        return;
      }
      if (act === 'time-save') {
        const payload = { id: record.id };
        $$('#dialog-body [data-time-key]').forEach((input) => {
          payload[input.dataset.timeKey] = input.value ? new Date(input.value).toISOString() : null;
        });
        void commit('event.time', payload, payload.start_time ? '时间已保存，可在时间线和月历查看' : '已保存到「时间待定」下的「暂未定时」').then((done) => { if (done) closeDialog(); });
        return;
      }
      if (act === 'delete-confirm') {
        void commit('event.delete', { id: record.id }, '日程已删除').then((done) => { if (done) closeDialog(); });
      }
      return;
    }
    const recoverTrigger = event.target.closest('[data-live-posting-recover]');
    if (recoverTrigger) {
      event.preventDefault();
      void commit('posting.recover', { id: recoverTrigger.dataset.livePostingRecover }, '已捞回，后续重算不会再过滤')
        .then((done) => { if (done) closeDialog(); });
      return;
    }
    /* ------------------------- 招聘来源：同步、添加微信群、待确认队列 ------------------------- */
    const recruitSync = event.target.closest('[data-live-recruit-sync]');
    if (recruitSync) { event.preventDefault(); void runRecruitSync(recruitSync.dataset.liveRecruitSync); return; }
    const recruitMessages = event.target.closest('[data-live-recruit-messages]');
    if (recruitMessages) { event.preventDefault(); void openRecruitMessagesDialog(recruitMessages.dataset.liveRecruitMessages); return; }
    const recruitMsgType = event.target.closest('[data-recruit-msg-type]');
    if (recruitMsgType) { event.preventDefault(); void toggleRecruitChatType(recruitMsgType.dataset.recruitMsgType); return; }
    if (event.target.closest('[data-recruit-msg-default]')) { event.preventDefault(); void setRecruitChatTypes('default'); return; }
    if (event.target.closest('[data-recruit-msg-all]')) { event.preventDefault(); void setRecruitChatTypes('all'); return; }
    const recruitChatSync = event.target.closest('[data-live-recruit-chat-sync]');
    if (recruitChatSync) {
      event.preventDefault();
      const chat = state.recruit.chat;
      if (chat) void runRecruitSync(chat.sourceId, { refreshChat: true });
      return;
    }
    if (event.target.closest('[data-live-recruit-sma-sync]')) {
      event.preventDefault();
      void run('recruitment', 'sma.sync', {}).then(() => {
        toast('已开始同步校招库，完成后计数会自动更新');
        setTimeout(() => { void reloadRecruitment(); }, 5000);
      }).catch((error) => toast(error.message || '启动校招库同步失败', true));
      return;
    }
    if (event.target.closest('[data-live-recruit-add]')) {
      event.preventDefault();
      state.recruit.adding = null;
      void openRecruitAddDialog();
      return;
    }
    if (event.target.closest('[data-live-recruit-config]')) { event.preventDefault(); void saveRecruitWechatConfig(); return; }
    if (event.target.closest('[data-live-recruit-recheck]')) { event.preventDefault(); void recheckRecruitAdd(); return; }
    const addRoom = event.target.closest('[data-live-recruit-add-room]');
    if (addRoom) {
      event.preventDefault();
      void addRecruitRoom(addRoom.dataset.liveRecruitAddRoom, addRoom.dataset.recruitAddName || '');
      return;
    }
    const recruitPending = event.target.closest('[data-live-recruit-pending]');
    if (recruitPending) { event.preventDefault(); void openCandidateDialog(recruitPending.dataset.liveRecruitPending); return; }
    const candidateConfirm = event.target.closest('[data-live-candidate-confirm]');
    if (candidateConfirm) { event.preventDefault(); void resolveRecruitCandidate(candidateConfirm.dataset.liveCandidateConfirm, 'confirm'); return; }
    const candidateReject = event.target.closest('[data-live-candidate-reject]');
    if (candidateReject) { event.preventDefault(); void resolveRecruitCandidate(candidateReject.dataset.liveCandidateReject, 'reject'); return; }
    /* ------------------------- 邮件 · 提醒 · 资料 · 成长 · 庆祝 ------------------------- */
    const ignoreMessage = event.target.closest('[data-live-mail-ignore]');
    if (ignoreMessage) {
      const id = ignoreMessage.dataset.liveMailIgnore;
      ignoreMessage.disabled = true;
      void readMailMessage(id).then(mail => resolveMessage(mail, { id, pending_only: true, patch: { ignore: true } }))
        .then(() => { if (ignoreMessage.isConnected) closeDialog(); return refreshPluginViews(); })
        .catch(error => { ignoreMessage.disabled = false; toast(error.message, true); });
      return;
    }
    const historyStep = event.target.closest('[data-history-step]');
    if (historyStep) { state.historyPage += Number(historyStep.dataset.historyStep); renderInbox(); return; }
    const mailReviewTrigger = event.target.closest('[data-live-mail-review]');
    if (mailReviewTrigger) { event.preventDefault(); void openMailReviewDialog(mailReviewTrigger.dataset.liveMailReview); return; }
    const mailSettingsTrigger = event.target.closest('[data-live-mail-settings]');
    if (mailSettingsTrigger) { event.preventDefault(); void openMailSettingsDialog(false); return; }
    const mailSettingsSave = event.target.closest('[data-live-mail-settings-save]');
    if (mailSettingsSave) { event.preventDefault(); void saveMailSettings(mailSettingsSave.dataset.liveMailSettingsSave); return; }
    if (event.target.closest('[data-live-smtp-test]')) {
      event.preventDefault();
      const status = $('[data-live-smtp-status]');
      if (status) status.textContent = '正在发送测试邮件…';
      void run('mail-workflow', 'smtp.test').then(() => { if (status) status.textContent = 'SMTP 已接受测试邮件；请到收件箱确认'; })
        .catch((error) => { if (status) status.textContent = error.message; toast(error.message, true); });
      return;
    }
    const mailReadTrigger = event.target.closest('[data-live-mail-read]');
    if (mailReadTrigger) { event.preventDefault(); openMailReadDialog(); return; }
    if (event.target.closest('[data-live-mail-read-start]')) {
      event.preventDefault();
      const dialog = $('#prototype-dialog');
      const mode = $('[data-mail-read-mode]', dialog)?.value || 'incremental';
      const status = $('[data-live-mail-read-status]', dialog);
      if (status) status.textContent = '正在启动…';
      void run('mail-workflow', 'mail.sync', { mode }).then(() => {
        if (status) status.textContent = '读取中，可关闭弹窗，顶栏会显示进度';
        toast('已开始读取邮箱');
        pollMailJob();
      }).catch((error) => { if (status) status.textContent = error.message; toast(error.message, true); });
      return;
    }
    const mailCancel = event.target.closest('[data-live-mail-cancel]');
    if (mailCancel) {
      event.preventDefault();
      void run('mail-workflow', 'mail.cancel', { id: mailCancel.dataset.liveMailCancel }).then(() => { toast('正在取消读取'); setTimeout(() => void refreshPluginViews(), 800); }).catch((error) => toast(error.message, true));
      return;
    }
    const mailJob = event.target.closest('[data-live-mail-job]');
    if (mailJob) { event.preventDefault(); openMailJob(mailJob.dataset.liveMailJob); return; }

    const reminderTick = event.target.closest('[data-live-reminder-tick]');
    if (reminderTick) { event.preventDefault(); void executeReminders(); return; }
    const reminderRuleEdit = event.target.closest('[data-live-rule-edit]');
    if (reminderRuleEdit) { event.preventDefault(); openRuleEditor(reminderRuleEdit.dataset.liveRuleEdit); return; }
    const reminderRuleToggle = event.target.closest('[data-live-rule-toggle]');
    if (reminderRuleToggle) { event.preventDefault(); void toggleRuleType(reminderRuleToggle.dataset.liveRuleToggle, reminderRuleToggle); return; }
    const reminderRetry = event.target.closest('[data-live-reminder-retry]');
    if (reminderRetry) { event.preventDefault(); void retryReminder(reminderRetry.dataset.liveReminderRetry); return; }
    const reminderTask = event.target.closest('[data-live-reminder-task]');
    if (reminderTask) { event.preventDefault(); openReminderTask(reminderTask.dataset.liveReminderTask); return; }
    const reminderAttempt = event.target.closest('[data-live-reminder-attempt]');
    if (reminderAttempt) { event.preventDefault(); openReminderAttempt(reminderAttempt.dataset.liveReminderAttempt); return; }

    const materialTab = event.target.closest('[data-live-material-tab]');
    if (materialTab) { event.preventDefault(); state.materialKind = materialTab.dataset.liveMaterialTab; renderMaterials(); return; }
    const materialRead = event.target.closest('[data-live-material-read]');
    if (materialRead) { event.preventDefault(); void openMaterialReader(materialRead.dataset.liveMaterialRead); return; }
    const materialStudy = event.target.closest('[data-live-material-study]');
    if (materialStudy) { event.preventDefault(); void recordStudy(materialStudy.dataset.liveMaterialStudy); return; }
    const materialMenu = event.target.closest('[data-live-material-menu]');
    if (materialMenu) { event.preventDefault(); openMaterialMenu(materialMenu.dataset.liveMaterialMenu); return; }
    const materialSave = event.target.closest('[data-live-material-save]');
    if (materialSave) { event.preventDefault(); void saveMaterialMenu(materialSave.dataset.liveMaterialSave); return; }
    const materialHistory = event.target.closest('[data-live-material-history]');
    if (materialHistory) { event.preventDefault(); void openMaterialHistory(materialHistory.dataset.liveMaterialHistory); return; }
    const materialOpen = event.target.closest('[data-live-material-open]');
    if (materialOpen) {
      event.preventDefault();
      void run('learning-materials', 'material.open', { id: materialOpen.dataset.liveMaterialOpen }).then(() => toast('已交给系统打开')).catch((error) => toast(error.message, true));
      return;
    }
    const rootsTrigger = event.target.closest('[data-live-material-roots]');
    if (rootsTrigger) { event.preventDefault(); openMaterialRoots(); return; }
    if (event.target.closest('[data-live-root-pick]')) {
      event.preventDefault();
      const input = $('[data-live-root-path]');
      void bridge.pickPath('directory').then((picked) => { if (picked && input) input.value = picked; }).catch((error) => toast(error.message, true));
      return;
    }
    if (event.target.closest('[data-live-root-add]')) {
      event.preventDefault();
      const dialog = $('#prototype-dialog');
      const path = $('[data-live-root-path]', dialog)?.value.trim();
      if (!path) { toast('先选择目录', true); return; }
      const input = {
        path,
        name: $('[data-live-root-name]', dialog)?.value.trim() || undefined,
        kind: $('[data-live-root-kind]', dialog)?.value,
        opener: $('[data-live-root-opener]', dialog)?.value,
        recursive: $('[data-live-root-recursive]', dialog)?.value === 'true',
        pattern: $('[data-live-root-pattern]', dialog)?.value.trim() || ''
      };
      void run('learning-materials', 'root.add', input).then(async (root) => {
        if (root?.cancelled) return;
        await run('learning-materials', 'root.scan', { id: root.id });
        closeDialog(); toast('目录已关联并完成扫描'); await refreshPluginViews();
      }).catch((error) => toast(error.message, true));
      return;
    }
    const rebind = event.target.closest('[data-rebind]');
    if (rebind) {
      if (!confirm('选择新目录，将按原有相对路径重新扫描并保留学习记录。请确认是同一批资料。')) return;
      void run('learning-materials', 'root.update', { id: rebind.dataset.rebind, rebind: true })
        .then(async () => { await refreshPluginViews(); openMaterialRoots(); }).catch(error => toast(error.message, true));
      return;
    }
    const patternEdit = event.target.closest('[data-live-root-pattern-edit]');
    if (patternEdit) { event.preventDefault(); openRootPattern(patternEdit.dataset.liveRootPatternEdit); return; }
    const patternSave = event.target.closest('[data-live-root-pattern-save]');
    if (patternSave) {
      event.preventDefault();
      const dialog = $('#prototype-dialog');
      const pattern = $('[data-live-root-pattern-input]', dialog)?.value.trim() || '';
      void run('learning-materials', 'root.update', { id: patternSave.dataset.liveRootPatternSave, pattern })
        .then(async () => { await refreshPluginViews(); openMaterialRoots(); toast('正则已保存，目录已按新规则重扫'); })
        .catch((error) => toast(error.message, true));
      return;
    }
    const rootScan = event.target.closest('[data-live-root-scan]');
    if (rootScan) {
      event.preventDefault();
      void run('learning-materials', 'root.scan', { id: rootScan.dataset.liveRootScan }).then(() => { toast('扫描完成'); return refreshPluginViews(); }).catch((error) => toast(error.message, true));
      return;
    }
    const rootRemove = event.target.closest('[data-live-root-remove]');
    if (rootRemove) {
      event.preventDefault();
      void confirmDialog('移除这个目录？已有关联与学习记录会保留，但之后不再扫描它。', '移除目录').then((ok) => {
        if (!ok) return undefined;
        return run('learning-materials', 'root.remove', { id: rootRemove.dataset.liveRootRemove }).then(() => { closeDialog(); toast('目录已移除'); return refreshPluginViews(); });
      }).catch((error) => toast(error.message, true));
      return;
    }
    if (event.target.closest('[data-live-company-create]')) { event.preventDefault(); openCompanyCreateFromMatch(); return; }
    if (event.target.closest('[data-live-material-match]')) { event.preventDefault(); void openCompanyMatch(); return; }
    if (event.target.closest('[data-live-company-auto-quick]')) {
      event.preventDefault();
      void run('learning-materials', 'material.company.auto').then((result) => {
        toast(`已自动关联 ${result.linked} 篇${result.unmatched.length ? `；还有 ${result.unmatched.length} 篇没对上公司` : ''}`);
        return refreshPluginViews();
      }).catch((error) => toast(error.message, true));
      return;
    }
    if (event.target.closest('[data-live-company-auto]')) {
      event.preventDefault();
      void run('learning-materials', 'material.company.auto').then((result) => {
        closeDialog();
        toast(`已自动关联 ${result.linked} 篇${result.unmatched.length ? `；还有 ${result.unmatched.length} 篇没对上公司` : ''}`);
        return refreshPluginViews();
      }).catch((error) => toast(error.message, true));
      return;
    }
    const matchText = event.target.closest('[data-live-company-match-text]');
    if (matchText) { event.preventDefault(); openCompanyMatchText(matchText.dataset.liveCompanyMatchText); return; }
    const matchSave = event.target.closest('[data-live-company-match-save]');
    if (matchSave) {
      event.preventDefault();
      const dialog = $('#prototype-dialog');
      const companyId = $('[data-live-company-match-company]', dialog)?.value;
      if (!companyId) { toast('先选择公司', true); return; }
      const text = matchSave.dataset.liveCompanyMatchSave;
      void run('learning-materials', 'material.company.bulk', { text, companyId, createAlias: true }).then((result) => {
        closeDialog();
        toast(`已关联 ${result.linked} 篇，并记下别名「${result.alias?.alias || text}」`);
        return refreshPluginViews();
      }).catch((error) => toast(error.message, true));
      return;
    }
    const skipText = event.target.closest('[data-live-company-skip-text]');
    if (skipText) {
      event.preventDefault();
      const text = skipText.dataset.liveCompanySkipText;
      const ids = (materialsData().materials || []).filter((item) => !item.company && item.companyNameHint === text).map((item) => item.id);
      void Promise.all(ids.map((id) => run('learning-materials', 'material.company.ignore', { id })))
        .then(() => { closeDialog(); toast(`已跳过 ${ids.length} 篇，之后自动关联不再处理`); return refreshPluginViews(); })
        .catch((error) => toast(error.message, true));
      return;
    }
    const confirmLink = event.target.closest('[data-live-company-confirm]');
    if (confirmLink) {
      event.preventDefault();
      const item = materialById(confirmLink.dataset.liveCompanyConfirm);
      if (!item?.company) { toast('这家公司当前不可用', true); return; }
      void run('learning-materials', 'material.company', { id: item.id, companyId: item.company.id })
        .then(async () => { await refreshPluginViews(); openCompanyMatch(); toast('已确认关联'); })
        .catch((error) => toast(error.message, true));
      return;
    }
    if (event.target.closest('[data-live-company-alias-add]')) {
      event.preventDefault();
      const dialog = $('#prototype-dialog');
      const alias = $('[data-live-company-alias-name]', dialog)?.value.trim();
      const companyId = $('[data-live-company-alias-company]', dialog)?.value;
      if (!alias || !companyId) { toast('填写别名并选择公司', true); return; }
      void run('learning-materials', 'company.alias.save', { alias, companyId })
        .then(async () => { await refreshPluginViews(); await openCompanyMatch(); toast('别名已添加'); })
        .catch((error) => toast(error.message, true));
      return;
    }
    const aliasRemove = event.target.closest('[data-live-company-alias-remove]');
    if (aliasRemove) {
      event.preventDefault();
      const payload = { id: aliasRemove.dataset.liveCompanyAliasRemove, alias: aliasRemove.dataset.liveCompanyAliasText || '' };
      void run('learning-materials', 'company.alias.remove', payload)
        .then(async () => { await refreshPluginViews(); await openCompanyMatch(); toast('别名已删除'); })
        .catch((error) => toast(error.message, true));
      return;
    }
    const archive = event.target.closest('[data-company-archive]');
    if (archive) {
      void commit('company.archive', { id: archive.dataset.companyArchive, archived: !state.archivedOnly }, state.archivedOnly ? '已恢复跟进' : '已归档，投递和日程保留');
      return;
    }
    const unlink = event.target.closest('[data-company-unlink]');
    if (unlink) {
      if (window.confirm('只解除这条投递关联？公司、备注和招聘状态将保留。')) {
        void commit('company.unlink', { id: unlink.dataset.companyUnlink, companyId: unlink.dataset.owner }, '已解除关联');
      }
      return;
    }
    const companyMaterials = event.target.closest('[data-live-company-materials]');
    if (companyMaterials) {
      event.preventDefault();
      const companyId = companyMaterials.dataset.liveCompanyMaterials;
      const company = state.companies.find((row) => String(row.id) === String(companyId));
      closeDialog();
      document.querySelector('.app-nav button[data-goto="materials"]')?.click();
      // 切页时会清空筛选，所以进页后再把公司筛选补回去。
      state.materialCompany = company ? company.name : '';
      state.materialKind = '';
      state.materialKeyword = '';
      state.materialPage = 0;
      renderMaterials();
      return;
    }

    const growthRule = event.target.closest('[data-live-growth-rule]');
    if (growthRule) { event.preventDefault(); openGrowthRule(growthRule.dataset.liveGrowthRule); return; }
    if (event.target.closest('[data-live-growth-rules]')) { event.preventDefault(); openAllGrowthRules(); return; }
    const bin = event.target.closest('[data-growth-bin]');
    if (bin) {
      const entries = plugin('growth-archive')?.recycle || [];
      openDialog({ title: '成长回收站', desc: '撤销的成就不会因重算重新出现，可在这里恢复。', body: entries.map(row =>
        `<div class="list-row"><span class="row-main">${row.unlock ? '成就' : '时刻'} · ${esc(row.data.title)}</span><button class="btn small" data-restore-growth="${esc(row.id)}">恢复</button></div>`).join('') || emptyState('回收站为空') });
      return;
    }
    const change = event.target.closest('[data-restore-growth],[data-revoke-growth]');
    if (change) {
      const revoke = change.hasAttribute('data-revoke-growth');
      if (revoke && !confirm('撤销这项成就并移至回收站？来源记录仍保留。')) return;
      void run('growth-archive', 'growth.moment.edit', { id: change.dataset.restoreGrowth || change.dataset.revokeGrowth, revoke, restore: !revoke })
        .then(async () => { closeDialog(); await refreshPluginViews(); toast(revoke ? '已撤销成就' : '已恢复'); }).catch(error => toast(error.message, true));
      return;
    }
    const editing = event.target.closest('[data-edit-moment]');
    if (editing) {
      const moment = growthData().facts.find(item => item.id === editing.dataset.editMoment);
      if (moment) openGrowthMoment(moment);
      return;
    }
    if (event.target.closest('[data-live-growth-moment]')) { event.preventDefault(); openGrowthMoment(); return; }
    if (event.target.closest('[data-live-moment-save]')) { event.preventDefault(); void saveGrowthMoment(); return; }
    if (event.target.closest('[data-live-growth-settings]')) { event.preventDefault(); openGrowthSettings(); return; }
    if (event.target.closest('[data-live-growth-settings-save]')) { event.preventDefault(); void saveGrowthSettings(); return; }
    if (event.target.closest('[data-live-growth-reconcile]')) { event.preventDefault(); void reconcileGrowth(); return; }
    const growthAchievement = event.target.closest('[data-live-growth-achievement]');
    if (growthAchievement) { event.preventDefault(); state.growthAchievement = growthAchievement.dataset.liveGrowthAchievement; renderGrowth(); return; }
    const growthSource = event.target.closest('[data-live-growth-source]');
    if (growthSource) {
      event.preventDefault();
      openGrowthSource(growthSource.dataset.liveGrowthSource);
      return;
    }
    const growthFact = event.target.closest('[data-live-growth-fact]');
    if (growthFact) {
      event.preventDefault();
      openAchievementSource({
        factId: growthFact.dataset.liveGrowthFact,
        kind: growthFact.dataset.liveGrowthKind,
        target: growthFact.dataset.liveGrowthTarget,
        messageId: growthFact.dataset.liveGrowthMessage,
        title: growthFact.dataset.liveGrowthTitle,
        at: growthFact.dataset.liveGrowthAt
      });
      return;
    }

    const diagnostics = event.target.closest('[data-version-details]');
    if (diagnostics) {
      const lines = ['Archisles ' + bridge.version, ...Object.values(state.plugins || {}).map(p => [p.name || p.id, p.version || p.manifest?.version, p.status].filter(Boolean).join(' · '))];
      openDialog({ title:'版本与运行状态', desc:'仅包含客户端和插件信息', body: `<textarea class="control" readonly rows="9" style="width:100%">${esc(lines.join('\n'))}</textarea>` });
      return;
    }
    const moreAudit = event.target.closest('[data-audit-pages]');
    if (moreAudit) { void openAuditPages(moreAudit.dataset.auditPages); return; }
    const settingsTab = event.target.closest('[data-live-settings-tab]');
    if (settingsTab) {
      event.preventDefault();
      state.settingsTab = settingsTab.dataset.liveSettingsTab;
      renderSettings();
      if (state.settingsTab === 'store' && state.pluginStore.status === 'idle') void loadPluginStore();
      if (state.settingsTab === 'plugins') void window.communityShell?.refresh(true).catch(() => {});
      return;
    }

    const prefToggle = event.target.closest('[data-live-pref]');
    if (prefToggle) { event.preventDefault(); void togglePreference(prefToggle.dataset.livePref); return; }

    if (event.target.closest('[data-live-mail-autosync]')) {
      event.preventDefault();
      const mail = mailData();
      if (!mail.settings?.user || !mail.settings?.auth_set) { toast('先配置邮箱连接与授权码，再开启自动增量', true); return; }
      const next = !mail.settings?.autoSync;
      void run('mail-workflow', 'mail.settings', { autoSync: next })
        .then(() => { toast(next ? `已开启自动增量 · 每 ${mail.settings?.syncMinutes || 15} 分钟` : '已关闭自动增量'); return refreshPluginViews(); })
        .catch((error) => toast(error.message, true));
      return;
    }

    if (event.target.closest('[data-live-notify-complete]')) {
      event.preventDefault();
      const current = state.plugins?.['action-workbench']?.config?.notifyOnComplete !== false;
      const next = !current;
      const button = event.target.closest('[data-live-notify-complete]');
      button?.classList.toggle('on', next);
      void bridge.setPluginConfig('action-workbench', { notifyOnComplete: next })
        .then(() => {
          if (state.plugins?.['action-workbench']) state.plugins['action-workbench'].config = { ...(state.plugins['action-workbench'].config || {}), notifyOnComplete: next };
          toast(next ? '完成重点事项时会发送通知' : '已关闭重点事项完成通知');
        })
        .catch((error) => { button?.classList.toggle('on', current); toast(error.message, true); });
      return;
    }

    if (event.target.closest('[data-live-test-notify]')) {
      event.preventDefault();
      void bridge.testNotification()
        .then((result) => {
          const status = result?.status || (result ? 'shown' : 'failed');
          const ok = ['shown', 'unconfirmed'].includes(status);
          const message = status === 'shown' ? '测试通知已显示'
            : status === 'unconfirmed' ? '已提交 Windows，请检查通知中心或勿扰模式'
              : result?.message || '系统未允许通知，请检查 Windows 通知权限';
          toast(message, !ok);
        })
        .catch((error) => toast(error.message, true));
      return;
    }

    if (event.target.closest('[data-live-backup]')) {
      event.preventDefault();
      void bridge.exportBackup()
        .then((done) => { if (done) toast('备份已导出'); })
        .catch((error) => toast(error.message, true));
      return;
    }

    if (event.target.closest('[data-live-restore]')) {
      event.preventDefault();
      void bridge.importBackup()
        .then((result) => {
          if (result?.status === 'imported') toast('备份已导入，正在重启客户端…');
          else if (result?.status !== 'cancelled') toast('未导入备份', true);
        })
        .catch((error) => toast(error.message, true));
      return;
    }

    if (event.target.closest('[data-live-open-data]')) {
      event.preventDefault();
      void bridge.openDataDirectory()
        .then((result) => { if (result) toast(result, true); })
        .catch((error) => toast(error.message, true));
      return;
    }

    if (event.target.closest('[data-live-growth-settings]')) { event.preventDefault(); openGrowthSettings(); return; }
    if (event.target.closest('[data-live-material-roots]')) { event.preventDefault(); openMaterialRoots(); return; }

    if (event.target.closest('[data-live-store-refresh]')) { event.preventDefault(); void loadPluginStore(true); return; }
    const revoke = event.target.closest('[data-live-revoke]');
    if (revoke) {
      event.preventDefault();
      revoke.disabled = true;
      void bridge.revokePluginApproval(revoke.dataset.liveRevoke, revoke.dataset.request)
        .then(() => { toast('已撤销授权'); return refreshPluginViews(); })
        .catch((error) => { revoke.disabled = false; toast(error.message, true); });
      return;
    }

    const pluginToggle = event.target.closest('[data-live-plugin-toggle]');
    if (pluginToggle) {
      event.preventDefault();
      const id = pluginToggle.dataset.livePluginToggle;
      const enabled = state.plugins?.[id]?.status !== 'enabled';
      void setPluginEnabled(id, enabled);
      return;
    }
    const pluginEnable = event.target.closest('[data-live-plugin-enable]');
    if (pluginEnable) { event.preventDefault(); void setPluginEnabled(pluginEnable.dataset.livePluginEnable, true); return; }
    const uninstall = event.target.closest('[data-live-plugin-uninstall]');
    if (uninstall) { event.preventDefault(); void uninstallPlugin(uninstall.dataset.livePluginUninstall); return; }
    const uninstallConfirm = event.target.closest('[data-live-plugin-uninstall-confirm]');
    if (uninstallConfirm) {
      event.preventDefault();
      const id = uninstallConfirm.dataset.livePluginUninstallConfirm;
      const deleteData = $('[data-live-uninstall-data]', $('#prototype-dialog'))?.value === 'true';
      uninstallConfirm.disabled = true;
      void bridge.uninstall(id, deleteData)
        .then(() => { closeDialog(); toast(deleteData ? '插件已卸载，本机插件数据已清除' : '插件已卸载 · 历史数据保留'); return refreshPluginViews(); })
        .catch((error) => { uninstallConfirm.disabled = false; toast(error.message, true); });
      return;
    }
    const reinstall = event.target.closest('[data-live-plugin-reinstall]');
    if (reinstall) { event.preventDefault(); void reinstallPlugin(reinstall.dataset.livePluginReinstall); return; }

    const effectTab = event.target.closest('[data-live-effect-tab]');
    if (effectTab) { event.preventDefault(); state.effectsTab = effectTab.dataset.liveEffectTab; renderEffects(); return; }
    const effectInstalled = event.target.closest('[data-live-effect-installed]');
    if (effectInstalled) { event.preventDefault(); void setCelebrationSettings({ installed: celebrationData().installed === false }, '庆祝反馈已切换'); return; }
    const effectPreview = event.target.closest('[data-live-effect-preview]');
    if (effectPreview) { event.preventDefault(); void previewEffect(effectPreview.dataset.liveEffectPreview, effectPreview.dataset.liveEffectLevel); return; }
    if (event.target.closest('[data-live-effect-create]')) { event.preventDefault(); openEffectEditor(null); return; }
    const effectEdit = event.target.closest('[data-live-effect-edit]');
    if (effectEdit) { event.preventDefault(); openEffectEditor(effectEdit.dataset.liveEffectEdit); return; }
    const effectReplace = event.target.closest('[data-live-effect-replace]');
    if (effectReplace) { event.preventDefault(); void replaceEffectCode(effectReplace.dataset.liveEffectReplace); return; }
    if (event.target.closest('[data-live-effect-save]')) { event.preventDefault(); void saveEffect(state.effectEditingId); return; }
    const effectToggle = event.target.closest('[data-live-effect-toggle]');
    if (effectToggle) { event.preventDefault(); void toggleEffect(effectToggle.dataset.liveEffectToggle); return; }
    const effectDelete = event.target.closest('[data-live-effect-delete]');
    if (effectDelete) { event.preventDefault(); void deleteEffect(effectDelete.dataset.liveEffectDelete); return; }
    if (event.target.closest('[data-live-effect-code-toggle]')) {
      event.preventDefault();
      void setCelebrationSettings({ allow_code_plugins: !celebrationData().allowCode }, '本地代码开关已更新');
      return;
    }
    if (event.target.closest('[data-live-effect-import]')) {
      event.preventDefault();
      if (!celebrationData().allowCode) { toast('先在高级里开启「允许可信本地代码」，再导入 .mjs', true); return; }
      void bridge.pickPath('effect').then((picked) => {
        if (!picked) return undefined;
        return run('celebration', 'effect.import', { path: picked, name: picked.split(/[\\/]/).pop().replace(/\.mjs$/i, '') }).then((effect) => {
          state.effectsTab = 'advanced';
          toast(`本地效果「${effect?.name || picked.split(/[\\/]/).pop()}」已导入`);
          return refreshPluginViews();
        });
      }).catch((error) => toast(error.message, true));
      return;
    }
    if (event.target.closest('[data-live-asset-import]')) {
      event.preventDefault();
      void bridge.pickPath('asset').then((picked) => {
        if (!picked) return undefined;
        return run('celebration', 'asset.import', { path: picked, name: picked.split(/[\\/]/).pop() }).then(() => { toast('图片素材已导入'); return refreshPluginViews(); });
      }).catch((error) => toast(error.message, true));
      return;
    }
    const assetDetach = event.target.closest('[data-live-asset-detach]');
    if (assetDetach) {
      event.preventDefault();
      const id = assetDetach.dataset.liveAssetDetach;
      const asset = assetOf(id);
      const users = effectsUsingAsset(id);
      void confirmDialog(`「${asset?.name || id}」仍被 ${users.length} 个效果使用：${users.map((effect) => effect.name).join('、')}。删除前会把这些效果改回默认贴纸，再移除素材。`, '解除引用并删除').then(async (ok) => {
        if (!ok) return;
        for (const effect of users) await run('celebration', 'effect.update', { id: effect.id, parameterEdits: { asset_id: null } });
        await run('celebration', 'asset.delete', { id });
        toast('已解除引用并删除素材');
        await refreshPluginViews();
      }).catch((error) => toast(error.message, true));
      return;
    }
    const assetDelete = event.target.closest('[data-live-asset-delete]');
    if (assetDelete) {
      event.preventDefault();
      void confirmDialog('删除这张素材？它当前没有被任何效果使用。', '删除').then((ok) => {
        if (!ok) return undefined;
        return run('celebration', 'asset.delete', { id: assetDelete.dataset.liveAssetDelete }).then(() => { toast('素材已删除'); return refreshPluginViews(); });
      }).catch((error) => toast(error.message, true));
      return;
    }

    const mailDate = event.target.closest('[data-live-mail-date]');
    if (mailDate) { event.preventDefault(); openDateRangeDialog(mailDate.dataset.liveMailDate === 'pending' ? 'mailPending' : 'mail'); return; }
    const materialDate = event.target.closest('[data-live-material-date]');
    if (materialDate) { event.preventDefault(); openDateRangeDialog('materials'); return; }
    const reminderDate = event.target.closest('[data-live-reminder-date]');
    if (reminderDate) { event.preventDefault(); openDateRangeDialog('reminder'); return; }
    const reminderTaskDate = event.target.closest('[data-live-reminder-task-date]');
    if (reminderTaskDate) { event.preventDefault(); openDateRangeDialog('reminderTask'); return; }
    const reminderAttemptDate = event.target.closest('[data-live-reminder-attempt-date]');
    if (reminderAttemptDate) { event.preventDefault(); openDateRangeDialog('reminderAttempt'); return; }
    const growthDate = event.target.closest('[data-live-growth-date]');
    if (growthDate) { event.preventDefault(); openDateRangeDialog('growth'); return; }
    const mailClear = event.target.closest('[data-live-mail-clear]');
    if (mailClear) {
      event.preventDefault();
      if (mailClear.dataset.liveMailClear === 'pending') {
        state.mailPendingKeyword = '';
        state.mailPendingDateFrom = ''; state.mailPendingDateTo = '';
      } else {
        state.mailKeyword = ''; state.mailScope = 'all'; state.mailStatus = '';
        state.mailDateFrom = ''; state.mailDateTo = '';
      }
      renderInbox(); toast('已清空筛选');
      return;
    }
    if (event.target.closest('[data-live-material-clear]')) {
      event.preventDefault(); state.materialKeyword = ''; state.materialKind = ''; state.materialLearned = ''; state.materialCompany = ''; state.materialDateFrom = ''; state.materialDateTo = ''; renderMaterials(); toast('已清空筛选'); return;
    }
    if (event.target.closest('[data-live-reminder-clear]')) {
      event.preventDefault(); state.reminderKeyword = ''; state.reminderStatus = ''; state.reminderChannel = ''; state.reminderDateFrom = ''; state.reminderDateTo = ''; renderReminders(); toast('已清空筛选'); return;
    }
    if (event.target.closest('[data-live-reminder-task-clear]')) {
      event.preventDefault(); state.reminderTaskKeyword = ''; state.reminderTaskStatus = ''; state.reminderTaskChannel = ''; state.reminderTaskDateFrom = ''; state.reminderTaskDateTo = ''; renderReminders(); toast('已清空筛选'); return;
    }
    if (event.target.closest('[data-live-reminder-attempt-clear]')) {
      event.preventDefault(); state.reminderAttemptKeyword = ''; state.reminderAttemptStatus = ''; state.reminderAttemptChannel = ''; state.reminderAttemptDateFrom = ''; state.reminderAttemptDateTo = ''; renderReminders(); toast('已清空筛选'); return;
    }
    if (event.target.closest('[data-live-growth-clear]')) {
      event.preventDefault(); state.growthCategory = ''; state.growthFrom = ''; state.growthTo = ''; state.growthAchievement = ''; renderGrowth(); toast('已清空筛选'); return;
    }
    const mailTrigger = event.target.closest('[data-live-mail]');
    if (mailTrigger) { event.preventDefault(); void openMailDialog(mailTrigger.dataset.liveMail); return; }
    const eventTrigger = event.target.closest('[data-live-event]');
    if (eventTrigger) { event.preventDefault(); void openEventDialog(eventTrigger.dataset.liveEvent); return; }
    const postingTrigger = event.target.closest('[data-live-posting]');
    if (postingTrigger) { event.preventDefault(); void openPostingDialog(postingTrigger.dataset.livePosting); return; }
    const smaTrigger = event.target.closest('[data-live-sma]');
    if (smaTrigger) { event.preventDefault(); openSmaDialog(smaTrigger.dataset.liveSma); return; }
    // 公司融合：详情页按钮、建议列表、结果弹窗里的撤销
    const companyMerge = event.target.closest('[data-live-company-merge]');
    if (companyMerge) { event.preventDefault(); openCompanyMergePicker(companyMerge.dataset.liveCompanyMerge); return; }
    const noteEdit = event.target.closest('[data-live-company-note-edit]');
    if (noteEdit) { event.preventDefault(); void editCompanyNote(noteEdit.dataset.liveCompanyNoteEdit); return; }
    const noteSave = event.target.closest('[data-live-company-note-save]');
    if (noteSave) { event.preventDefault(); void saveCompanyNote(noteSave.dataset.liveCompanyNoteSave); return; }
    const noteCancel = event.target.closest('[data-live-company-note-cancel]');
    if (noteCancel) { event.preventDefault(); void renderCompanyDetail(noteCancel.dataset.liveCompanyNoteCancel); return; }
    const aliasChipAdd = event.target.closest('[data-live-company-alias-chip-add]');
    if (aliasChipAdd) { event.preventDefault(); openCompanyAliasAdd(aliasChipAdd.dataset.liveCompanyAliasChipAdd); return; }
    const aliasDel = event.target.closest('[data-live-company-alias-chip-del]');
    if (aliasDel) { event.preventDefault(); void removeCompanyAliasHost(aliasDel.dataset.liveCompanyAliasOf, aliasDel.dataset.liveCompanyAliasChipDel); return; }
    if (event.target.closest('[data-live-company-add]')) { event.preventDefault(); openCompanyCreateDialog(); return; }
    if (event.target.closest('[data-live-company-merge-pick]')) { event.preventDefault(); void openCompanyMergeSuggestions(); return; }
    const mergeGroup = event.target.closest('[data-live-merge-group]');
    if (mergeGroup) { event.preventDefault(); void openCompanyMergeDialog([mergeGroup.dataset.liveMergeGroup], { back: () => { void openCompanyMergeSuggestions(); } }); return; }
    if (event.target.closest('[data-live-merge-done]')) { event.preventDefault(); closeDialog(); return; }
    const mergeUndo = event.target.closest('[data-live-merge-undo]');
    if (mergeUndo) {
      event.preventDefault();
      mergeUndo.disabled = true;
      void bridge.write('company.mergeUndo', { id: mergeUndo.dataset.liveMergeUndo }).then(async (result) => {
        if (!result.ok) { mergeUndo.disabled = false; toast(result.error || '撤销失败', true); return; }
        closeDialog(); toast('已撤销融合'); await refreshPluginViews();
      });
      return;
    }
    const companyTrigger = event.target.closest('[data-live-company]');
    if (companyTrigger) {
      event.preventDefault();
      const tab = $('#page-companies [data-view-group="companyLayout"][data-view="list"]');
      if (tab && !tab.classList.contains('active')) tab.click();
      void renderCompanyDetail(companyTrigger.dataset.liveCompany);
      return;
    }
    // 月历：点日期把当天安排开在弹层里；翻月/回到今天只重画网格
    const calDay = event.target.closest('[data-cal-day]');
    if (calDay) {
      event.preventDefault();
      renderCalendarDay(calDay.dataset.calDay);
      return;
    }
    const calNav = event.target.closest('[data-cal-nav]');
    if (calNav) {
      event.preventDefault();
      const [year, month] = state.calMonth.split('-').map(Number);
      const base = new Date(year, month - 1 + (Number(calNav.dataset.calNav) || 0), 1);
      state.calMonth = `${base.getFullYear()}-${pad(base.getMonth() + 1)}`;
      renderCalendar();
      return;
    }
    if (event.target.closest('[data-cal-today]')) {
      event.preventDefault();
      const now = new Date();
      state.calMonth = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
      renderCalendar();
      renderCalendarDay(dayKey(now));
      return;
    }
    if (event.target.closest('[data-close-day]')) {
      event.preventDefault();
      $('#cal-day-dialog')?.close();
      return;
    }
    // 长列表边界：翻页只重绘列表，并把列表滚回顶部
    const pageTrigger = event.target.closest('[data-live-page]');
    if (pageTrigger) {
      const key = pageTrigger.dataset.livePage;
      const step = Number(pageTrigger.dataset.liveStep) || 0;
      if (key === 'recruitment' || key === 'sma') {
        state.recruit.page = Math.max(1, state.recruit.page + step);
        void renderRecruitment().then(() => { const card = $('#page-recruitment .app-content > .list-card'); if (card) card.scrollTop = 0; });
      } else if (key === 'companies') {
        state.companyPage += step;
        renderCompanies();
        // 卡片区自己滚动，翻页回到顶部；scrollIntoView 会带着整页一起动，翻页条就跟着跳
        const grid = $('#page-companies .company-grid');
        if (grid) grid.scrollTop = 0;
      }
      return;
    }
    // 招聘页签：一个来源一个页签（校招库 + 每个微信群），点哪个切哪个
    const recruitTab = event.target.closest('#page-recruitment [data-recruit-source]');
    if (recruitTab) {
      const next = recruitTab.dataset.recruitSource;
      if (next && next !== state.recruit.sourceId) {
        state.recruit.sourceId = next;
        state.recruit.page = 1;
        state.recruit.data = null;
        void renderRecruitment();
      }
      return;
    }
    // 招聘状态 chips：按状态真的筛一遍（分页由服务端做）
    const chip = event.target.closest('#page-recruitment [data-chips] .filter-chip');
    if (chip) {
      const order = [null, 'pending', 'interested', 'applied', 'ignored'];
      const index = [...chip.parentElement.children].indexOf(chip);
      recruitView().status = order[index] ?? '';
      state.recruit.page = 1;
      void renderRecruitment();
      return;
    }
    // 「清空筛选」与日期按钮已在捕获阶段处理，这里不再重复，避免两套提示
  });

  /* 筛选控件：下拉框按真实数据过滤日程与招聘，搜索框做关键词过滤。 */
  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target.matches('[data-live-mail-frequency]')) {
      const minutes = Number(target.value);
      void run('mail-workflow', 'mail.settings', { syncMinutes: minutes })
        .then(() => { toast(`自动读取已调整为每 ${minutes} 分钟`); return refreshPluginViews(); })
        .catch((error) => toast(error.message, true));
      return;
    }
    if (target.matches('[data-live-effect-select]')) {
      const level = target.dataset.liveEffectSelect;
      void setCelebrationSettings({ [`selected_${level}`]: target.value }, target.value ? '场景绑定已更新' : '这个场景已设为不播放');
      return;
    }
    if (target.matches('[data-live-mail-scope]')) { state.mailScope = target.value; renderInbox(); return; }
    if (target.matches('[data-live-mail-status]')) { state.mailStatus = target.value; renderInbox(); return; }
    if (target.matches('[data-live-material-kind]')) { state.materialKind = target.value; renderMaterials(); return; }
    if (target.matches('[data-live-material-learned]')) { state.materialLearned = target.value; renderMaterials(); return; }
    if (target.matches('[data-live-material-company]')) { state.materialCompany = target.value; renderMaterials(); return; }
    if (target.matches('[data-live-reminder-status]')) { state.reminderStatus = target.value; renderReminders(); return; }
    if (target.matches('[data-live-reminder-channel]')) { state.reminderChannel = target.value; renderReminders(); return; }
    if (target.matches('[data-live-growth-category]')) { state.growthCategory = target.value; renderGrowth(); return; }
    if (!(target instanceof HTMLSelectElement)) return;
    if (target.matches('[data-confirm-stage]')) {
      const id = target.dataset.confirmStage;
      target.disabled = true;
      void commit('event.stage', { id, stage: target.value }, '已更新轮次').then(() => {
        if (target.isConnected) void openEventDialog(id);
      });
      return;
    }
    if (target.matches('[data-live-event-status]')) {
      const id = target.dataset.liveEventStatus;
      const previous = state.events.find((row) => String(row.id) === String(id))?.status;
      void commit('event.status', { id, status: target.value }, `状态已改为「${statusOf(target.value)[0]}」`)
        .then((done) => { if (done) return closeDialog(); if (previous) target.value = previous; return undefined; });
      return;
    }
    if (target.matches('[data-status-kind]')) {
      const { statusKind, statusId } = target.dataset;
      const row = opportunity(statusId);
      if (!row) return;
      const next = target.value;
      target.value = row.status || 'pending';
      if (next === 'applied') openFeedback(statusKind, row);
      else void saveStatus(statusKind, row, next, target);
      return;
    }
    if (target.matches('[data-live-reminder-task-status]')) { state.reminderTaskStatus = target.value; renderReminders(); return; }
    if (target.matches('[data-live-reminder-task-channel]')) { state.reminderTaskChannel = target.value; renderReminders(); return; }
    if (target.matches('[data-live-reminder-attempt-status]')) { state.reminderAttemptStatus = target.value; renderReminders(); return; }
    if (target.matches('[data-live-reminder-attempt-channel]')) { state.reminderAttemptChannel = target.value; renderReminders(); return; }
    if (target.closest('#page-timeline .filter-card')) {
      const selects = $$('#page-timeline .filter-card select');
      state.eventType = selects[0]?.value === 'all' ? '' : (selects[0]?.value || '');
      state.eventStatus = selects[1]?.value === 'all' ? '' : (selects[1]?.value || '');
      renderTimeline();
      return;
    }
    if (target.closest('#page-recruitment .filter-card')) {
      const selects = $$('#page-recruitment .filter-card select');
      const view = recruitView();
      const pick = (node) => (node?.value === 'all' ? '' : (node?.value || ''));
      if (recruitIsSma()) {
        view.batch = pick(selects[0]);
        view.industry = pick(selects[1]);
        view.location = pick(selects[2]);
      } else {
        view.filter = pick(selects[0]);
        view.degree = pick(selects[1]);
        view.link = pick(selects[2]);
      }
      state.recruit.page = 1;
      void renderRecruitment();
    }
  });

  /* 公司搜索：列表与卡片各有一条，分别过滤各自的视图，互不共享关键字。 */
  let searchTimer = null;
  const onFilterInput = (event) => {
    if (event.type === 'input' && event.isComposing) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // 「添加微信群」弹窗里的群名搜索：只过滤弹窗内的列表，不走页面筛选
    if (target.matches('[data-recruit-session-search]')) {
      clearTimeout(searchTimer);
      const value = target.value || '';
      searchTimer = setTimeout(() => {
        if (!state.recruit.adding) return;
        state.recruit.adding.query = value;
        void renderRecruitAddBody();
      }, 120);
      return;
    }
    const isCompany = target.matches('#page-companies .search-control');
    // 卡片视图那条搜索框在 cards 面板里，用它的关键字，不动列表
    const companyInCards = isCompany && !!target.closest('[data-view-panel="cards"]');
    const isTimeline = target.matches('#page-timeline .search-control');
    const isRecruit = target.matches('#page-recruitment .search-control');
    const isMail = target.matches('[data-live-mail-keyword]');
    const isMailPending = target.matches('[data-live-mail-pending-keyword]');
    const isMaterial = target.matches('[data-live-material-keyword]');
    const isReminder = target.matches('[data-live-reminder-keyword]');
    const isReminderTask = target.matches('[data-live-reminder-task-keyword]');
    const isReminderAttempt = target.matches('[data-live-reminder-attempt-keyword]');
    if (!isCompany && !isTimeline && !isRecruit && !isMail && !isMailPending && !isMaterial && !isReminder && !isReminderTask && !isReminderAttempt) return;
    clearTimeout(searchTimer);
    const value = target.value || '';
    // 重画后输入框会被替换，记住它在页面/面板里的身份和光标位置，画完再还原。
    const pageNode = target.closest('.doc-page');
    const panelNode = target.closest('[data-view-panel]');
    const keywordAttr = [...target.attributes].find((attr) => attr.name.startsWith('data-live-') && attr.name.endsWith('keyword'))?.name;
    const focusSelector = `${pageNode ? `#${pageNode.id}` : ''}${panelNode ? ` [data-view-panel="${panelNode.dataset.viewPanel}"]` : ''} ${keywordAttr ? `[${keywordAttr}]` : '.search-control'}`;
    const caretStart = target.selectionStart;
    const caretEnd = target.selectionEnd;
    const restoreFocus = () => {
      const next = document.querySelector(focusSelector);
      if (!next) return;
      next.focus({ preventScroll: true });
      if (Number.isInteger(caretStart) && Number.isInteger(caretEnd)) next.setSelectionRange(caretStart, caretEnd);
    };
    searchTimer = setTimeout(() => {
      if (isCompany) {
        if (companyInCards) state.companyCardKeyword = value;
        else state.companyKeyword = value;
        state.companyPage = 1;
        renderCompanies();
      } else if (isTimeline) {
        state.eventKeyword = value;
        renderTimeline();
      } else if (isMail) {
        state.mailKeyword = value;
        renderInbox();
      } else if (isMailPending) {
        state.mailPendingKeyword = value;
        renderInbox();
      } else if (isMaterial) {
        state.materialKeyword = value;
        renderMaterials();
      } else if (isReminder) {
        state.reminderKeyword = value;
        renderReminders();
      } else if (isReminderTask) {
        state.reminderTaskKeyword = value;
        renderReminders();
      } else if (isReminderAttempt) {
        state.reminderAttemptKeyword = value;
        renderReminders();
      } else {
        recruitView().keyword = value;
        state.recruit.page = 1;
        void renderRecruitment();
      }
      restoreFocus();
      setTimeout(restoreFocus, 60);
    }, 120);
  };
  document.addEventListener('input', onFilterInput);
  document.addEventListener('compositionend', onFilterInput);

  /* 公司融合：把一张公司卡片/列表项拖到另一家上，松手进确认弹窗。 */
  let companyDragId = null;
  function clearCompanyDrag() {
    companyDragId = null;
    document.body.classList.remove('company-dragging');
    $$('.merge-target').forEach((node) => node.classList.remove('merge-target'));
    $$('.merge-source').forEach((node) => node.classList.remove('merge-source'));
  }
  document.addEventListener('dragstart', (event) => {
    const source = event.target.closest?.('[data-live-company-drag]');
    if (!source) return;
    companyDragId = String(source.dataset.liveCompanyDrag);
    source.classList.add('merge-source');
    document.body.classList.add('company-dragging');
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      // Firefox/Safari 必须有数据才算一次有效拖拽
      event.dataTransfer.setData('text/plain', companyDragId);
    }
  });
  document.addEventListener('dragover', (event) => {
    if (!companyDragId) return;
    const zone = event.target.closest?.('[data-live-company-drop]');
    if (!zone) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const active = String(zone.dataset.liveCompanyDrop) !== companyDragId;
    $$('.merge-target').forEach((node) => { if (node !== zone || !active) node.classList.remove('merge-target'); });
    if (active) zone.classList.add('merge-target');
  });
  document.addEventListener('dragleave', (event) => {
    const zone = event.target.closest?.('[data-live-company-drop]');
    if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('merge-target');
  });
  document.addEventListener('drop', (event) => {
    if (!companyDragId) return;
    const zone = event.target.closest?.('[data-live-company-drop]');
    const sourceId = companyDragId;
    clearCompanyDrag();
    if (!zone) return;
    event.preventDefault();
    const targetId = String(zone.dataset.liveCompanyDrop);
    if (!targetId || targetId === sourceId) return;
    void openCompanyMergeDialog([sourceId, targetId], { keep: targetId });
  });
  document.addEventListener('dragend', clearCompanyDrag);

  /* ------------------------------ 启动 ------------------------------ */

  // 插件启停会改变后端提供的能力（例如成长领域推断），宿主刷新后需要重拉数据。
  window.workbenchLiveData = {
    async indexedSearch(q) {
      const records = [];
      const encoded = encodeURIComponent(q);
      const [jobs, mail] = await Promise.all([
        pluginEnabled('recruitment') && api('/opportunity-search?q=' + encoded),
        pluginEnabled('mail-workflow') && api('/inbox-index?plugin=1&q=' + encoded)
      ]);
      for (const row of jobs?.data || []) records.push({ type:row.kind === 'sma' ? '校招库' : '招聘', title:row.company || '招聘信息', meta:row.position || '', page:'recruitment', live:{ kind:'indexed', table:row.kind,id:String(row.id) } });
      for (const row of mail?.data?.rows || []) records.push({ type:'邮件',title:row.subject || '（无主题）',meta:row.sender || '',page:'inbox',live:{kind:'mail',id:String(row.id)} });
      return records;
    },
    // 只重读快照并刷新成长页内容，不重建其他列表：
    // Top Todo 写入后用它刷新成就，避免整页滚动位置被重置。
    refresh: async () => { await load(); renderGrowth(); syncNotificationDot(); },
    reload: async () => {
      await load({ full: true });
      if (!state.events.length && !state.mail && !state.plugins) { renderOfflineNotice(); return; }
      renderAll();
    },
    // 原型页的顶栏、通知与 Ctrl+K 搜索都从这里取真实数据；不再混用固定示例记录。
    shellChanged(settings) {
      if (settings) { renderSettings(); applyPluginVisibility(); }
      syncNotificationDot();
    },
    invalidateStore() { state.pluginStore = { status: 'idle', data: null, error: '' }; },
    refreshStore: () => loadPluginStore(true),
    confirmInstall(item) {
      const action = item.rollback ? '回退' : item.downgrade ? '降级' : item.previous ? '更新' : '安装';
      const rows = item.requests.map(row => '<p>' + esc([row.request, row.description, row.fields?.join(', ')].filter(Boolean).join(' · ')) + '</p>');
      const added = item.requests.map((row, i) => row.added && item.previous ? rows[i] : '').join('');
      const warning = item.publisher === 'official' ? '本机可信后台，可访问本地文件和网络，撤销授权不会阻断其后台。' : '社区插件仅可使用获准的接口和自己的本地存储。';
      return new Promise(resolve => {
        openDialog({ title: action + '“' + item.name + '”？', desc: [item.id, item.publisher, item.previous, item.version].filter(Boolean).join(' · '),
          hideFooter: true, body: '<p>' + warning + '</p>' +
            (item.transferredFrom ? '<p>发布者已变更。原发布者 ' + esc(item.transferredFrom) + ' 的私有数据会隔离，需单独授权。</p>' : '') +
            (added ? '<h4>新增或变更权限</h4>' + added : '') + '<h4>全部申请</h4>' +
            (item.rollback ? '回退将使已有授权失效，保留当前数据。' : rows.join('') || '无额外权限') +
            '<div class="app-actions"><button class="btn" data-close>取消</button><button class="btn primary" data-approve-store>确认' + action + '</button></div>' });
        const modal = $('#prototype-dialog');
        modal.addEventListener('close', () => resolve(false), { once: true });
        $('[data-approve-store]', modal).onclick = () => { resolve(true); modal.close(); };
      });
    },
    confirmCommunityClear: name => confirmDialog('将停用“' + name + '”，并清除其私有数据、配置和日志。通知历史和工作台业务记录保留。此操作无法撤销。', '清理数据'),
    showCommunityDetails(p) {
      const memory = p.memoryKB ? (p.memoryKB / 1024).toFixed(1) + ' MiB' : '未运行';
      const cold = p.coldMs == null ? '尚未启动' : p.coldMs + ' ms';
      const audit = p.audit.map(row => '<p>' + esc(timeText(row.at) + ' · ' + row.request + ' · ' + row.result) + '</p>').join('');
      const logs = p.logs.map(row => '<p>' + esc(timeText(row.at) + ' · ' + row.message) + '</p>').join('');
      if (p.local) {
        localDetailsDialog(p);
        return;
      }
      const permissions = p.managed ? p.approvals.map(row => settingsRow(esc(row.request),
        esc((row.fields || []).join(' / ')), btn('撤销', 'small ghost',
          `data-community-command="revoke" data-plugin-id="${esc(p.id)}" data-request="${esc(row.request)}"`))).join('') :
        esc(p.permissions.join(' · ')) + '<p>随包示例，无跨插件授权。可通过停用停止后台。</p>';
      openDialog({ title: p.name + ' · 详情与审计', desc: p.publisherId + ' · v' + p.version, hideFooter: true,
        body: '<div class="community-details"><h4>后台运行</h4><p>上次冷启动 ' + cold + ' · 工作集 ' + memory +
          ' · 本次会话异常停止 ' + p.crashes + ' 次</p><h4>已授予权限</h4>' + (permissions || '无') +
          '<h4>调用审计</h4>' + (audit || '暂无调用记录') + '<h4>插件日志</h4>' + (logs || '暂无日志') + '</div>' });
    },
    confirmCommunityRemoval(name, plugin) {
      if (plugin?.local) return confirmLocalUninstall(plugin);
      return new Promise((resolve) => {
        openDialog({ title: '卸载' + name + '？', desc: '将停用页面与任务。通知记录保留。', hideFooter: true,
          body: '<label><input type="checkbox" data-clear-private> 同时清除插件私有数据</label><div class="app-actions"><button class="btn" data-close>取消</button><button class="btn primary" data-remove-community>确认卸载</button></div>' });
        const modal = $('#prototype-dialog');
        modal.addEventListener('close', () => resolve(null), { once: true });
        $('[data-remove-community]', modal).onclick = () => { resolve($('[data-clear-private]', modal).checked); modal.close(); };
      });
    },
    searchRecords: () => liveSearchRecords(),
    openSearchResult: (record) => openLiveSearchResult(record),
    taskPanelMarkup: () => taskPanelMarkup(),
    notifications: () => liveNotificationItems(),
    openNotification: (item) => openLiveNotification(item),
    setNotificationRead: (id, read) => setLiveNotificationRead(id, read),
    markAllNotificationsRead: () => markAllNotificationsRead(),
    cancelTask: (pluginId, id) => cancelLiveTask(pluginId, id),
    openEntry: (date, entryId) => window.workbenchLiveTodos?.openEntry?.(date, entryId)
  };

  // 插件重算完成会广播 client:changed；成长档案正开着时只增量重绘成长页，
  // 这样「新增 Top Todo 后成就解锁」不用等下一次进入页面或重启。
  let growthRefreshTimer = null;
  if (typeof bridge.onChange === 'function') {
    bridge.onChange(() => {
      // 刚点了“已读/全部已读”：本地已经更新，不再为这次写入重载全部页面。
      if (Date.now() - notificationWriteAt < 1500) return;
      clearTimeout(growthRefreshTimer);
      growthRefreshTimer = setTimeout(async () => {
        try {
          await window.workbenchLiveData.refresh();
          if ($('#page-growth')?.classList.contains('active')) renderGrowth();
        } catch { /* 快照刷新失败保留当前页面 */ }
      }, 400);
    });
  }

  async function start() {
    await load();
    state.seenUnlocks = new Set((growthData().history || []).map((item) => item.key));
    if (!state.events.length && !state.mail && !state.plugins) { renderOfflineNotice(); return; }
    renderAll();
    document.documentElement.dataset.liveData = state.errors.length ? 'partial' : 'ready';
  }

  void start();
})();

