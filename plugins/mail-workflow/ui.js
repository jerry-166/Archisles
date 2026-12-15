import { h, button, input, select, field, pageHeader, empty, dialogForm, guarded, localDateTime, localDate, pathField } from '../../shared/ui.js';
import { retainView } from '../../shared/view-state.js';
import { isRunning, jobDetails, jobStateLabel, mailSettings, reminderSettings, mailHistorySettings } from './settings-ui.js';
import { inboxView, companyView, timelineView, calendarView } from './views.js';

const typeLabels = [['interview', '面试'], ['written_test', '笔试'], ['assessment', '测评'], ['offer', '录用通知']];
const statusLabels = [['pending', '待处理'], ['processed', '已处理'], ['completed', '已完成'], ['declined', '取消 / 放弃'], ['expired', '已过期']];
const format = (value) => value ? new Date(value).toLocaleString('zh-CN') : '时间待定';
const bool = (value) => value === 'true';
const candidateInfo = (candidate = {}) => h('div', { className: 'tiny muted' },
  candidate.assessment_title && h('p', {}, candidate.assessment_title),
  h('p', {}, `${typeLabels.find(([key]) => key === candidate.event_type)?.[1] || '应聘通知'} · ${candidate.position || candidate.positions?.join(' / ') || '岗位待确认'}`),
  (candidate.date_window_start || candidate.starts_on) && h('p', {}, `可能日期：${candidate.date_window_start || candidate.starts_on} — ${candidate.date_window_end || candidate.starts_on}，具体时刻待通知`),
  candidate.condition_text && h('p', {}, `参与条件：${candidate.condition_text}`),
  candidate.response_due_at && h('p', {}, `回复截止：${format(candidate.response_due_at)}`),
  candidate.raw_span && h('p', { className: 'pre-wrap' }, candidate.raw_span));
export function mount(root, context) {
  const { data, run, query, uiState, pageId } = context;
  const act = (fn) => guarded(context, fn);
  const account = data.settings.user || 'local-import@offline.invalid';
  const source = act(async (id) => {
    const intent = uiState.sourceIntent = (uiState.sourceIntent || 0) + 1;
    const message = await query('mail.message', { id });
    if (!context.isCurrent() || intent !== uiState.sourceIntent) return;
    dialogForm({ title: message.subject || '邮件原文', variant: 'reading', content: h('div', { className: 'form-stack' }, h('p', { className: 'muted tiny' }, `${message.sender} · ${format(message.received_at)}`), h('pre', { className: 'pre-wrap' }, message.body),
      h('details', {}, h('summary', {}, '这封邮件中的安排'), ...(message.candidate.records || [message.candidate]).map((candidate, index) => h('section', { className: 'settings-card' }, h('strong', {}, `安排 ${index + 1}`), candidateInfo(candidate))), ...((message.envelope.attachments || []).map((attachment) => h('p', { className: 'tiny muted' }, `附件：${attachment.filename}`))))) });
  });
  const resolve = (row, candidate, closeDetails) => dialogForm({ title: '核对邮件安排', description: '确认归属和时间。客户端会保留原文和你的选择。', variant: 'reading',
    content: h('div', { className: 'form-stack' }, h('p', {}, row.subject), h('p', { className: 'muted tiny' }, row.reason || ''), candidateInfo(candidate), field('公司名称', input('company', candidate?.company || '', { required: true, maxlength: 200 })), field('岗位名称（选填）', input('position', candidate?.position || '', { maxlength: 300 })),
      field('安排类型', select('event_type', candidate?.event_type || 'interview', typeLabels)), field('开始时间（可空）', input('starts_at', candidate?.starts_at ? localDateTime(candidate.starts_at) : '', { type: 'datetime-local' })), field('结束或完成截止（可空）', input('ends_at', candidate?.ends_at ? localDateTime(candidate.ends_at) : '', { type: 'datetime-local' })), field('关联已有安排（可不选）', select('target_event_id', '', [['', '由系统核对关系'], ...data.events.map((event) => [String(event.id), `${event.company} · ${event.position || '岗位未知'} · ${format(event.start_time)}`])])),
      field('作为明确的新安排', select('new_event', 'false', [['false', '按现有关系匹配'], ['true', '确认是独立新安排']]))),
    onSave: (values) => run('mail.resolve', { id: row.id, pending_only: true, patch: { ...values, record_key: candidate?.record_key, starts_at: values.starts_at ? new Date(values.starts_at).toISOString() : null, ends_at: values.ends_at ? new Date(values.ends_at).toISOString() : null, target_event_id: values.target_event_id ? Number(values.target_event_id) : undefined, new_event: bool(values.new_event) } }),
    onSaved: closeDetails, submitLabel: '确认归档',
  });
  const ignoreCandidate = (row, candidate, closeDetails) => dialogForm({
    title: '忽略这项邮件安排',
    description: '将这项从待确认列表移出，原文仍可在全部邮件中查看。',
    onSave: () => run('mail.resolve', { id: row.id, pending_only: true, patch: { record_key: candidate?.record_key, ignore: true } }),
    onSaved: closeDetails, submitLabel: '确认忽略',
  });
  const candidateDetails = (row) => {
    const candidates = row.pending_candidates || row.candidate?.records || [row.candidate];
    const close = dialogForm({ title: '待核对的邮件安排', variant: 'reading',
      content: h('div', { className: 'form-stack' }, h('p', {}, row.subject), button('查看原文', () => source(row.id)),
        candidates.map((candidate, index) => h('article', { className: 'settings-card' },
          h('h3', {}, `安排 ${index + 1}`), candidateInfo(candidate),
          h('div', { className: 'toolbar-actions' },
            button(`核对${candidate?.record_key ? `第 ${index + 1} 项` : '归档'}`, () => resolve(row, candidate, close)),
            button('忽略这项', () => ignoreCandidate(row, candidate, close)))))),
    });
  };
  const round = (event) => {
    const interview = data.interviews.find((i) => i.event_id === event.id);
    dialogForm({ title: `${event.company} · 确认面试轮次`, content: h('div', { className: 'form-stack' }, field('第几面（留空为未知）', input('ordinal', interview?.effective_ordinal ?? '', { type: 'number', min: 1, max: 50 })), field('面试类型', select('kind', interview?.effective_kind || 'unknown', [['unknown', '未知'], ['technical', '技术面'], ['business', '业务面'], ['hr', 'HR 面']])), field('编号范围', select('ordinal_scope', interview?.ordinal_scope || 'process', [['process', '整个应聘流程'], ['kind', '当前面试类型内']]))), onSave: (values) => run('mail.round', { id: event.id, ...values, ordinal: values.ordinal ? Number(values.ordinal) : null }) });
  };
  const editTime = (event) => dialogForm({ title: `${event.company} · 核对日程时间`, content: h('div', { className: 'form-stack' }, ...[['check_in_at', '签到时间'], ['check_in_closes_at', '签到截止'], ['start_time', '开始时间'], ['end_time', '结束 / 完成截止']].map(([key, label]) => field(label, input(key, event[key] ? localDateTime(event[key]) : '', { type: 'datetime-local' }))), event.shared_session_id && field('修改范围', select('scope', 'event', [['event', '仅本公司流程'], ['session', '整个共享笔试安排']]))), onSave: (values) => run('event.time', { id: event.id, scope: values.scope || 'event', ...Object.fromEntries(['start_time', 'end_time', 'check_in_at', 'check_in_closes_at'].map((key) => [key, values[key] ? new Date(values[key]).toISOString() : null])) }) });
  const removeEvent = (event) => dialogForm({ title: '删除求职日程', description: `删除后保留邮件原文与已授予的成长历史，重读不会恢复此项。${event.shared_session_id ? `整场共享安排关联 ${event.shared_members.length} 条公司/岗位记录。` : ''}`, content: event.shared_session_id ? field('删除范围', select('scope', 'event', [['event', '仅当前一条公司 / 岗位记录'], ['session', `整场共享安排（${event.shared_members.length} 条）`]])) : null, onSave: (values) => run('event.delete', { id: event.id, scope: values.scope || 'event' }), submitLabel: '确认删除', danger: true });
  function eventCard(event) {
    const interview = data.interviews.find((i) => i.event_id === event.id);
    const linked = interview?.sources || [];
    return h('article', { className: 'settings-card', 'data-record-id': String(event.id) }, h('h2', {}, `${event.company} · ${typeLabels.find(([key]) => key === event.event_type)?.[1] || event.event_type}`), h('p', {}, event.position || '岗位待确认'), h('p', { className: 'muted tiny' }, `开始：${format(event.start_time)} · 结束 / 截止：${format(event.end_time)}${event.check_in_at ? ` · 签到：${format(event.check_in_at)}` : ''}`), event.response_due_at && h('p', { className: 'tiny muted' }, `回复截止：${format(event.response_due_at)}`),
      event.shared_session_id && h('p', { className: 'warning-banner' }, `共享笔试：${event.shared_members.map((m) => `${m.company} · ${m.position || '岗位未注明'}`).join(' / ')}，请按修改范围选择是否同步整场。`), interview && h('p', { className: 'tiny muted' }, `轮次：${interview.effective_ordinal ? `第 ${interview.effective_ordinal} 面` : '未知'} · ${interview.effective_kind || 'unknown'}${interview.round_confirmed ? ' · 人工已确认' : ' · 尚未人工确认'}`),
      h('div', { className: 'toolbar-actions' }, select('status', event.status, statusLabels, { 'aria-label': `${event.company}事件状态`, onChange: act((e) => run('event.status', { id: event.id, status: e.target.value, scope: 'event' })) }), button('核对时间', () => editTime(event)), button(event.time_verified ? '撤销时间确认' : '时间识别正确', act(() => run('event.verify', { id: event.id, verified: !event.time_verified }))), event.event_type === 'interview' && button('确认轮次', () => round(event)), event.shared_session_id && button('完成整场共享笔试', act(() => run('event.status', { id: event.id, status: 'completed', scope: 'session' }))), event.source_url && button('打开安排链接', act(() => run('mail.open', { id: event.id })))),
      event.preparation_actions?.length > 0 && h('details', {}, h('summary', {}, '参与前准备'), ...event.preparation_actions.map((action) => h('p', { className: 'tiny muted' }, `${action.title || { reserve_site: '预约考点', print_ticket: '打印准考证' }[action.kind] || '准备事项'}${action.opens_at ? ` · 开放：${format(action.opens_at)}` : ''}${action.due_at ? ` · 截止：${format(action.due_at)}` : ''}`))),
      linked.length > 0 && h('div', { className: 'mail-contained toolbar-actions', tabindex: '0' }, ...linked.map((m) => button(`原文：${m.subject}`, () => source(m.id), { className: 'text-link' }))), button('删除此日程', () => removeEvent(event), { className: 'subtle danger-text' }));
  }
  const importMail = () => dialogForm({ title: '导入邮件或结构化 JSON', description: '支持邮件 JSON 数组、已提取事件 JSON 和单封 EML。', content: h('div', { className: 'form-stack' }, field('所属邮箱账号', input('account', account, { type: 'email', required: true })), pathField(context, '文件完整路径', 'mail'), field('EML 的实际接收时间', input('received_at', localDateTime(), { type: 'datetime-local', required: true }))), onSave: (values) => run('mail.import', { ...values, received_at: new Date(values.received_at).toISOString() }), submitLabel: '导入' });
  const readMail = () => {
    if (!data.settings.user || !data.settings.auth_set) {
      if (pageId === 'mail-settings') {
        const field = root.querySelector('input[name="user"]');
        field?.focus();
        context.toast('请先保存 IMAP 收信账号与授权码。');
        return;
      }
      return dialogForm({ title: '先配置 IMAP', description: '保存邮箱地址及授权码后可以读取。', submitLabel: '前往配置',
        onSave: () => context.navigate({ pluginId: 'mail-workflow', pageId: 'mail-settings' }),
      });
    }
    const count = input('count', 50, { type: 'number', required: true, min: 1, max: 1000000 });
    const since = input('since', localDate(), { type: 'date', required: true, max: localDate() });
    const countField = h('div', {}, field('封数', count));
    const sinceField = h('div', {}, field('起始日期', since));
    const syncFields = (mode) => {
      countField.hidden = count.disabled = mode !== 'count';
      sinceField.hidden = since.disabled = mode !== 'since';
    };
    const modes = [['count', '最近 N 封'], ['since', '从某日开始']];
    if (data.cursors.some((row) => row.account === data.settings.user)) modes.push(['incremental', '成功边界后的增量']);
    const mode = select('mode', 'count', modes, { onChange: (event) => syncFields(event.target.value) });
    syncFields(mode.value);
    return dialogForm({ title: '只读读取邮件', description: '按接收时间选择范围，保留邮箱已读状态。过期日程不会补发提醒。',
      content: h('div', { className: 'form-stack' }, field('读取方式', mode), countField, sinceField),
      onSave: (values) => run('mail.sync', { mode: values.mode, ...(values.count && { count: Number(values.count) }), ...(values.since && { since: new Date(`${values.since}T00:00:00`).toISOString() }) }),
      submitLabel: '开始读取',
    });
  };
  const manageCompany = (company, statuses) => dialogForm({ title: company.name,
    content: h('div', { className: 'form-stack' },
      field('状态', select('status', company.status, statuses)),
      field('备注（选填）', h('textarea', { name: 'notes', rows: 4, maxlength: 5000 }, company.notes || ''))),
    onSave: (values) => run('mail.company', { id: company.id, ...values }),
  });
  const manageAlias = (company) => dialogForm({ title: '确认别名',
    description: '公司别名用于识别同一公司。岗位别名和标准岗位名只在当前公司内使用。',
    content: h('div', { className: 'form-stack' },
      field('公司别名（选填）', input('alias')),
      field('岗位别名（选填）', input('position')),
      field('标准岗位名（填写岗位别名时必填）', input('canonical_position'))),
    onSave: (values) => run('mail.alias', { company_id: company.id, ...values }),
  });
  const names = { companies: '公司档案', inbox: '收件箱', timeline: '求职日程', calendar: '求职日历', reminders: '提醒与投递', 'mail-settings': '邮箱读取' };
  const runningJob = data.jobs.find(isRunning);
  root.append(pageHeader('邮件应聘流程', names[pageId], null,
    h('div', { className: 'toolbar-actions' },
      ['mail-settings', 'inbox'].includes(pageId) && button('导入 JSON / EML', importMail, { className: 'subtle', title: '适用于旧邮件、备份及离线样本' }),
      ['mail-settings', 'inbox'].includes(pageId) && button('读取邮箱', readMail, { className: 'primary', disabled: !!runningJob }))));
  if (pageId === 'mail-settings') {
    root.append(mailSettings(context));
  } else if (pageId === 'reminders') {
    root.append(mailHistorySettings(context, () => reminderSettings(context, typeLabels)));
  } else {
    if (['timeline', 'calendar'].includes(pageId)) root.append(h('div', { className: 'tabs schedule-switch', role: 'group', 'aria-label': '求职日程视图' },
      [['timeline', '时间线'], ['calendar', '月历']].map(([key, label]) => button(label, () => context.navigate({ pluginId: 'mail-workflow', pageId: key }),
        { className: `tab ${pageId === key ? 'active' : ''}`, 'aria-pressed': pageId === key }))));
    const views = { companies: companyView, inbox: inboxView, timeline: timelineView, calendar: calendarView };
    const content = views[pageId](context, { source, manageCompany, manageAlias, candidateDetails, eventCard, typeLabels, statusLabels });
    for (const node of [content].flat(Infinity).filter(Boolean)) root.append(node);
  }
  if (context.recordId && context.locate) queueMicrotask(() => [...root.querySelectorAll('[data-record-id]')]
    .find((node) => node.dataset.recordId === context.recordId)?.scrollIntoView({ block: 'center' }));
  return () => {};
}

export function mountBackground({ data, navigate, query, toast, useShellTaskPanel }) {
  if (useShellTaskPanel) return { update() {}, dispose() {} };
  const panel = h('aside', { id: 'mail-task', className: 'settings-card mail-task', 'aria-label': '邮箱读取任务', hidden: true });
  const previousJob = data.jobs[0];
  let dismissed = previousJob && !isRunning(previousJob) && previousJob.state !== 'interrupted' ? previousJob.id : undefined;
  let expanded = false;
  let previousKey;
  const render = () => {
    const job = data.jobs.find(isRunning) || data.jobs[0];
    panel.hidden = !job || job.id === dismissed;
    if (panel.hidden) { panel.replaceChildren(); return; }
    const key = `${job.id}:${job.state}:${job.scanned}:${job.pending}:${job.errors}:${expanded}`;
    if (key === previousKey) return;
    previousKey = key;
    const cancel = guarded({ toast }, () => query('mail.cancel', { id: job.id }));
    const detail = button(expanded ? '收起读取详情' : '查看读取详情', () => { expanded = !expanded; render(); }, { 'aria-expanded': expanded });
    const showResult = () => {
      const close = dialogForm({
        title: '本次邮箱读取结果',
        variant: 'reading',
        content: h('div', { className: 'form-stack' },
          h('strong', {}, jobStateLabel(job)), jobDetails(job),
          button('前往邮件与待确认', () => {
            close();
            dismissed = job.id;
            render();
            return navigate({ pluginId: 'mail-workflow', pageId: 'inbox' });
          })),
      });
    };
    retainView(panel, () => panel.replaceChildren(h('strong', {}, '邮箱读取'),
      h('p', { className: 'muted tiny', role: 'status' }, `${jobStateLabel(job)} · 已读取 ${job.scanned} 封 · 待确认 ${job.pending} 封`),
      ...(expanded ? jobDetails(job).filter(Boolean) : []),
      h('div', { className: 'toolbar-actions' }, detail, isRunning(job)
        ? button(job.state === 'cancelling' ? '正在取消' : '取消读取', cancel, { disabled: job.state === 'cancelling' })
        : [
          button('查看本次读取结果', showResult),
          button('关闭任务提示', () => { dismissed = job.id; render(); }),
        ])));
  };
  document.body.append(panel);
  render();
  return { update(next) { data = next.data; render(); }, dispose() { panel.remove(); } };
}
