import { bindFieldValidation, button, dialogForm, empty, field, guarded, h, input, pageControls, select } from '../../shared/ui.js';
import { retainView } from '../../shared/view-state.js';

export const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN') : '时间待定';
export const channels = [['browser', '桌面提醒'], ['email', '邮件']];
const jobStates = [['running', '读取中'], ['cancelling', '取消中'], ['completed', '已完成'], ['cancelled', '已取消'], ['partial', '部分完成'], ['interrupted', '读取中断'], ['failed', '读取失败']];
const auditStates = [['scheduled', '待执行'], ['sending', '处理中'], ['accepted', '已接受'], ['failed', '失败'], ['unknown', '待核对'], ['missed', '漏发'], ['cancelled', '已取消'], ['skipped', '已跳过']];
const messageStates = [['pending', '待确认'], ['resolved', '已归档'], ['ignored', '已忽略'], ['self_sent_filtered', '本人发件'], ['system_outbound', '系统发送']];
export const labelOf = (list, value) => list.find(([key]) => key === value)?.[1] || value;
export const jobStateLabel = (job) => labelOf(jobStates, job.state);
export const isRunning = (job) => ['running', 'cancelling'].includes(job.state);

const activeForm = (key) => document.querySelector(`main form[data-view-key="${CSS.escape(key)}"]`);

function submitForm(context, { key, children, caption, save }) {
  const pending = context.uiState.mailFormsPending ||= new Set();
  const failures = context.uiState.mailFormFailures ||= new Map();
  const error = h('p', { className: 'form-error', 'data-form-error': true, role: 'alert', tabindex: '-1' }, failures.get(key));
  const submit = h('button', { type: 'submit', className: 'primary', disabled: pending.has(key) }, caption);
  const form = h('form', { className: 'settings-card form-stack', 'data-view-key': key, onSubmit: async (event) => {
    event.preventDefault();
    if (pending.has(key) || !form.reportValidity()) return;
    pending.add(key);
    submit.disabled = true;
    failures.delete(key);
    error.textContent = '';
    try { await save(Object.fromEntries(new FormData(form)), form); }
    catch (exception) {
      failures.set(key, exception.message);
      const currentError = activeForm(key)?.querySelector('[data-form-error]');
      if (currentError) {
        currentError.textContent = exception.message;
        if (context.isCurrent()) currentError.focus();
      } else context.toast(exception.message, true);
    } finally {
      pending.delete(key);
      const currentSubmit = activeForm(key)?.querySelector('button[type="submit"]');
      if (currentSubmit) currentSubmit.disabled = false;
    }
  } }, children, error, h('div', { className: 'toolbar-actions' }, submit));
  bindFieldValidation(form);
  form.addEventListener('input', () => { if (failures.delete(key)) error.textContent = ''; });
  return form;
}

function connectionForm(context, smtp) {
  const { data, run, uiState } = context;
  const key = smtp ? 'smtp' : 'imap';
  const settings = smtp ? data.smtp : data.settings;
  const draft = { 'data-draft': true };
  const account = input('user', settings.user, { ...draft, type: 'email', required: true, maxlength: 500 });
  const password = input('pass', '', { ...draft, type: 'password', required: !settings.auth_set, autocomplete: 'new-password', maxlength: 4096 });
  const passwordHelp = h('p', { className: 'muted tiny' }, settings.auth_set
    ? '授权码已保存。留空沿用，填写新的授权码可替换。'
    : '首次设置需要邮箱服务提供的授权码，由当前系统加密保存。');
  const feedback = h('p', { className: 'tiny muted', role: 'status' }, uiState.mailConnectionFeedback?.[key] || '');
  const title = smtp ? 'SMTP 发信' : 'IMAP 收信';
  const formKey = `mail-connection-${key}`;
  return submitForm(context, {
    key: formKey, caption: smtp ? '保存 SMTP' : '保存 IMAP',
    children: [
      h('h3', {}, title), h('p', { className: 'muted tiny' }, smtp ? '把到期提醒发往收件邮箱。' : '只读收取邮件，整理求职安排。'),
      h('p', { className: 'muted tiny' }, settings.auth_set && settings.user ? `已配置 · ${settings.user}` : '尚未完成配置'),
      h('div', { className: 'mail-form-pair' },
        field(`${title}服务器`, input('host', settings.host, { ...draft, required: true, maxlength: 500 })),
        field(`${title}端口`, input('port', settings.port, { ...draft, type: 'number', min: 1, max: 65535, required: true }))),
      field(`${title}账号`, account),
      field(`${title}授权码`, password), passwordHelp,
      smtp ? [
        field('收件邮箱', input('to', settings.to, { ...draft, type: 'email', required: true, maxlength: 500 })),
        field('允许自动发送提醒', select('enabled', String(settings.enabled), [['false', '关闭，仅手动测试'], ['true', '开启']], draft)),
      ] : [
        field('邮件文件夹', input('folder', settings.folder, { ...draft, required: true, maxlength: 500 })),
        field('过滤本人发件', select('excludeSelf', String(settings.excludeSelf), [['true', '过滤'], ['false', '保留']], draft)),
        field('自动增量', select('autoSync', String(settings.autoSync), [['false', '关闭'], ['true', '开启（先完成首次历史读取）']], draft)),
        field('读取频率', select('syncMinutes', String(settings.syncMinutes || 15), [['5', '每 5 分钟'], ['15', '每 15 分钟'], ['30', '每 30 分钟'], ['60', '每 60 分钟'], ['120', '每 120 分钟']], draft)),
      ],
      feedback,
    ],
    save: async (values) => {
      const booleanKeys = smtp ? ['enabled'] : ['excludeSelf', 'autoSync'];
      for (const name of booleanKeys) values[name] = values[name] === 'true';
      if (!smtp) values.syncMinutes = Number(values.syncMinutes || 15);
      await run(smtp ? 'smtp.settings' : 'mail.settings', { ...values, port: Number(values.port) }, () => {
        const currentPassword = activeForm(formKey)?.elements.namedItem('pass');
        for (const field of new Set([password, currentPassword])) {
          if (field?.value === values.pass) field.value = '';
        }
        (uiState.mailConnectionFeedback ||= {})[key] = `${title}设置已保存`;
        feedback.textContent = uiState.mailConnectionFeedback[key];
      });
    },
  });
}

export function mailSettings(context) {
  const { data, run } = context;
  const test = data.emailTest;
  const testRecipient = data.smtp.to;
  const testReady = data.smtp.auth_set && data.smtp.user && testRecipient;
  const sendTest = guarded(context, () => {
    if (context.uiState.mailFormsPending?.has('mail-connection-smtp')) throw new Error('请等待 SMTP 配置保存完成');
    return run('smtp.test', {});
  });
  return h('section', { className: 'settings-card mail-connection' }, h('h2', {}, '邮箱配置'),
    h('div', { className: 'mail-form-grid' }, connectionForm(context, false), connectionForm(context, true)),
    h('div', { className: 'toolbar-actions' }, button('发送 SMTP 测试邮件', sendTest, {
      disabled: data.delivery_busy || !testReady,
      'aria-describedby': 'smtp-test-recipient',
    }), h('p', { id: 'smtp-test-recipient', className: 'tiny muted' }, testReady
      ? `测试邮件将发往已保存的收件邮箱 ${testRecipient}。修改地址后，请先保存 SMTP。` : '请先保存 SMTP 配置与收件邮箱。'),
    h('p', { className: 'tiny muted', role: 'status' }, test.state === 'sending' ? '正在发送测试邮件' : test.message)));
}

function ruleForm(context, type, rule) {
  const typeLabel = type[1];
  const draft = { 'data-draft': true };
  return submitForm(context, {
    key: `reminder-rule:${rule ? rule.id : type[0]}`,
    caption: rule ? '保存提醒规则' : '新增提醒规则',
    children: h('div', { className: 'mail-form-pair' },
      field(`${typeLabel}提前分钟数`, input('offset_minutes', rule?.offset_minutes ?? '', { ...draft, type: 'number', min: 0, max: 10080, step: 1, required: true })),
      field(`${typeLabel}规则状态`, select('enabled', String(rule ? !!rule.enabled : true), [['true', '启用'], ['false', '停用']], draft))),
    save: (values, form) => context.run('reminder.rules', { id: rule?.id, event_type: type[0], offset_minutes: Number(values.offset_minutes), enabled: values.enabled === 'true', create: !rule }, () => {
      if (!rule) form.reset();
      context.toast(rule ? '提醒规则已保存' : '已新增提醒规则');
    }),
  });
}

export function reminderSettings(context, types) {
  const { data, run } = context;
  const check = data.reminderCheck;
  let result = '';
  if (check.state === 'running') result = '正在处理到期提醒';
  if (check.state === 'failed') result = '执行结果保存失败，请查看提醒审计。';
  if (check.state === 'completed') result = check.accepted || check.failed || check.skipped
    ? `执行完毕 · 已接受 ${check.accepted} · 失败 ${check.failed} · 跳过 ${check.skipped}`
    : '本次无到期提醒';
  return h('section', { className: 'settings-card' }, h('h2', {}, '提醒规则'),
    h('p', { className: 'muted tiny' }, '按安排类型填写提前分钟数，0 表示在安排开始时提醒。'),
    types.map((type) => h('section', { className: 'mail-rule-group' }, h('h3', {}, type[1]),
      data.rules.filter((rule) => rule.event_type === type[0]).map((rule) => ruleForm(context, type, rule)),
      h('details', { 'data-view-key': `add-rule:${type[0]}` }, h('summary', {}, `为${type[1]}添加时间`), ruleForm(context, type)))),
    h('div', { className: 'toolbar-actions' }, button('执行到期提醒', guarded(context, () => run('reminder.tick', {})), { disabled: data.delivery_busy }),
      h('p', { className: 'tiny muted', role: 'status' }, result || '会处理已到期的桌面提醒与已启用的 SMTP 提醒。')));
}

const dayBoundary = (date, end = false) => {
  if (!date) return undefined;
  const value = new Date(`${date}T00:00:00`);
  if (end) value.setDate(value.getDate() + 1);
  return value.toISOString();
};

export function historyList(context, kind, { label, states, channel = false, renderRow, keyword }) {
  const state = (context.uiState.mailHistory ||= {})[kind] ||= { page: 0 };
  const list = h('div', { className: 'form-stack', 'data-view-key': `history:${kind}` });
  let request = 0;
  const paint = (result) => {
    const summary = h('p', { className: 'tiny muted', role: 'status', tabindex: '-1', 'data-focus-key': 'history-result' }, `共 ${result.total} 条`);
    list.replaceChildren(summary,
      ...(result.rows.length ? result.rows.map(renderRow) : [empty('没有匹配的记录', state.query || state.state || state.channel || state.from || state.to ? '调整筛选条件后再试。' : '新记录会显示在这里。')]),
      ...[pageControls(result, (page) => load(page, true), `${label}分页`)].filter(Boolean));
    return summary;
  };
  const load = async (page = state.page, locate = false) => {
    const current = ++request;
    list.setAttribute('aria-busy', 'true');
    try {
      const result = await context.query('mail.history', { kind, page, query: state.query, state: state.state, channel: state.channel, from: dayBoundary(state.from), to: dayBoundary(state.to, true) });
      if (!list.isConnected || current !== request || !context.isCurrent()) return;
      state.page = result.page;
      if (!locate && state.result && JSON.stringify(state.result) === JSON.stringify(result)) return;
      state.result = result;
      if (locate) {
        const summary = paint(result);
        summary.focus({ preventScroll: true });
        summary.scrollIntoView({ block: 'nearest' });
      } else retainView(list, () => paint(result));
    } catch (error) {
      if (list.isConnected && current === request && context.isCurrent()) {
        list.replaceChildren(empty('历史暂时无法加载', error.message, button('重试', () => load(page, true))));
      }
    } finally { if (current === request) list.removeAttribute('aria-busy'); }
  };
  const inputFilter = (key, type, label) => input(key, state[key] || '', { type, 'aria-label': label, 'data-draft': true, maxlength: type === 'search' ? 200 : undefined });
  const filters = h('form', { className: 'toolbar-actions', 'data-view-key': `filter:${kind}`, onSubmit: (event) => {
    event.preventDefault();
    Object.assign(state, Object.fromEntries(new FormData(event.currentTarget)), { page: 0 });
    load(0, true);
  } },
  keyword && inputFilter('query', 'search', keyword),
  select('state', state.state || '', [['', '全部状态'], ...states], { 'aria-label': `${label}状态`, 'data-draft': true }),
  channel && select('channel', state.channel || '', [['', '全部渠道'], ...channels], { 'aria-label': `${label}渠道`, 'data-draft': true }),
  field('起始日期', inputFilter('from', 'date', `${label}起始日期`)),
  field('结束日期', inputFilter('to', 'date', `${label}结束日期`)),
  h('button', { type: 'submit' }, '筛选'));
  if (state.result) paint(state.result);
  queueMicrotask(() => { if (list.isConnected) load(); });
  return h('section', { className: 'settings-card' }, h('h2', {}, label), filters, list);
}

export function allMail(context, source) {
  return historyList(context, 'messages', {
    label: '全部邮件', states: messageStates, keyword: '搜索邮件主题或发件人',
    renderRow: (row) => h('article', { className: 'settings-card', 'data-view-key': `message:${row.id}` },
      h('h3', {}, row.subject || '无主题'),
      h('p', { className: 'tiny muted' }, `${row.sender || '发件人未知'} · ${formatTime(row.received_at)} · ${labelOf(messageStates, row.state)}`),
      button('查看原文', () => source(row.id))),
  });
}

export function jobDetails(job) {
  return [
    h('p', { className: 'tiny muted' }, `扫描 ${job.scanned} · 相关 ${job.relevant} · 重复 ${job.duplicates} · 面试 ${job.interviews} · 待确认 ${job.pending} · 错误 ${job.errors}`),
    h('p', { className: 'tiny muted' }, job.oldest ? `实际覆盖：${formatTime(job.oldest)} — ${formatTime(job.newest)}` : '暂无已扫描的邮件'),
    job.error && h('p', { role: 'alert' }, job.error),
  ];
}

export function readHistory(context) {
  return historyList(context, 'jobs', { label: '读取记录', states: jobStates,
    renderRow: (row) => h('article', { className: 'list-row', 'data-view-key': row.id },
      h('div', { className: 'row-main' }, h('strong', {}, jobStateLabel(row)), h('p', { className: 'tiny muted' }, formatTime(row.created_at)), jobDetails(row))) });
}
export function mailHistorySettings(context, rules) {
  const historyTabs = [['rules', '提醒规则'], ['tasks', '提醒任务'], ['attempts', '投递尝试']];
  const selected = context.uiState.mailHistoryTab || 'rules';
  const retry = (row) => guarded(context, async () => {
    await context.run('reminder.retry', { id: row.id });
    context.toast('已登记重试，可执行到期提醒或等待定时处理。');
  });
  const audit = context.data.audit.summary;
  const definitions = {
    tasks: { states: auditStates, channel: true, keyword: '搜索提醒公司', renderRow: (row) => h('article', { className: 'settings-card', 'data-view-key': row.id },
      h('h3', {}, row.company || '历史安排'),
      h('p', { className: 'tiny muted' }, `${formatTime(row.due_at)} · ${labelOf(channels, row.channel)} · ${labelOf(auditStates, row.state)} · 提前 ${row.offset_minutes} 分钟`),
      row.reason && h('p', { className: 'tiny muted' }, row.reason),
      !row.superseded_by && ['failed', 'unknown'].includes(row.state) && button('核对后重试', () => {
        if (row.state === 'failed') return retry(row)();
        return dialogForm({
          title: '重试结果待核对的提醒',
          description: '请先核对先前是否收到这条提醒。若未收到，可确认登记重试。重新投递将使用当前提醒渠道。',
          submitLabel: '确认登记重试',
          onSave: async () => {
            await context.run('reminder.retry', { id: row.id });
            context.toast('已登记重试，可执行到期提醒或等待定时处理。');
          },
        });
      })) },
    attempts: { states: auditStates.filter(([key]) => ['sending', 'accepted', 'failed', 'unknown'].includes(key)), channel: true, keyword: '搜索投递公司', renderRow: (row) => h('article', { className: 'settings-card', 'data-view-key': row.id },
      h('h3', {}, row.company || '历史安排'),
      h('p', { className: 'tiny muted' }, `${formatTime(row.started_at)} · ${labelOf(channels, row.channel)} · ${labelOf(auditStates, row.state)}`),
      row.error && h('p', { className: 'tiny muted' }, row.error)) },
  };
  return h('section', { className: 'settings-card' }, h('h2', {}, '读取与提醒审计'),
    h('p', { className: 'tiny muted' }, `应执行 ${audit.due} · 接受 ${audit.accepted} · 失败 ${audit.failed} · 待核对 ${audit.unknown} · 漏发 ${audit.missed}`),
    h('p', { className: 'tiny muted' }, 'SMTP 接受表示邮件服务已接收。结果待核对时，请先查看邮箱再决定是否重试。'),
    h('div', { className: 'tabs', role: 'group', 'aria-label': '邮件审计分类' }, historyTabs.map(([key, label]) =>
      button(label, () => { context.uiState.mailHistoryTab = key; context.refresh(); }, { 'aria-pressed': key === selected, className: `tab ${key === selected ? 'active' : ''}` }))),
    selected === 'rules' ? rules() : historyList(context, selected, { label: historyTabs.find(([key]) => key === selected)[1], ...definitions[selected] }));
}
