import { h, button, dialogForm, field, pageHeader, empty, pageSlice, pageControls, select } from '../shared/ui.js';
import { captureView, createRefreshQueue, retainView, restoreView } from '../shared/view-state.js';
import { avatarContent, displayProfile, editProfile, openSearch, protoButton, renderToday, routeTitle, showPopover, workbenchRoutes } from './v030/shell-parts.js';
import { icon } from './v030/icons.js';

const api = window.workbench;
const root = document.querySelector('#app');
let state;
let route = null;
let renderVersion = 0;
let routeVersion = 0;
let mountedRouteVersion = -1;
let renderedPage = '';
let renderedNavigation = '';
let renderedNotifications = '';
let composing = false;
let deferredRender = false;
let cleanup = () => {};
let toastTimer;
let notificationDialog;
let notificationPage = 0;
let unreadOnly = false;
let taskContents;
let refreshSearch;
let returningTo = null;
let nativeTestResult = '';
let nativeTestPending = false;
const pluginUiState = new Map();
const returnHistory = [];
const forwardHistory = [];
const backgroundUi = new Map();
let backgroundQueue = Promise.resolve();
const statusLabels = { enabled: '已启用', disabled: '已停用', error: '需要处理' };

function toast(message, error = false) {
  const node = document.querySelector('#toast');
  clearTimeout(toastTimer);
  node.textContent = message;
  node.className = error ? 'toast-error' : '';
  node.hidden = false;
  toastTimer = setTimeout(() => { node.hidden = true; }, 4500);
}
const perform = (fn) => async () => {
  try { await fn(); await refresh(); }
  catch (error) { toast(error.message, true); }
};
function navigate(next, { remember = false, reset = false } = {}) {
  forwardHistory.length = 0;
  if (remember && route && main.isConnected) {
    returnHistory.push(rememberView());
    if (returnHistory.length > 32) returnHistory.shift();
    const targetState = pluginUiState.get(next.pluginId);
    if (targetState && returnHistory.some((entry) => entry.state === targetState)) {
      pluginUiState.set(next.pluginId, structuredClone(targetState));
    }
  } else if (reset || pageKey(route) !== pageKey(next)) returnHistory.length = 0;
  returningTo = null;
  route = next;
  routeVersion++;
  return render();
}
function rememberView() {
  return { route, view: captureView(main, { retainPasswords: false }), state: pluginUiState.get(route.pluginId) };
}
function resumeView(from, to) {
  const previous = from.pop();
  if (!previous) return;
  to.push(rememberView());
  route = previous.route;
  if (previous.state) pluginUiState.set(route.pluginId, previous.state);
  returningTo = previous;
  routeVersion++;
  return render();
}
const goBack = () => resumeView(returnHistory, forwardHistory);
const goForward = () => resumeView(forwardHistory, returnHistory);
function defaultRoute() {
  return { system: state.plugins.some((plugin) => plugin.status === 'enabled') ? 'today' : 'plugins' };
}
const refresh = createRefreshQueue(async () => {
  state = await api.snapshot('renderer');
  const snapshot = state;
  for (const [id, instance] of backgroundUi) {
    if (!snapshot.plugins.some((plugin) => plugin.id === id && plugin.status === 'enabled' && plugin.backgroundUi)) {
      instance.dispose?.();
      backgroundUi.delete(id);
    }
  }
  backgroundQueue = backgroundQueue.then(() => {
    if (snapshot === state) return updateBackgrounds(snapshot);
  }).catch((error) => toast(error.message, true));
  if (!route) route = defaultRoute();
  await render();
  refreshSearch?.();
  const notifications = JSON.stringify(state.notifications);
  if (notificationDialog?.open && renderedNotifications !== notifications) fillNotifications(notificationDialog);
});
async function updateBackgrounds(snapshot) {
  const enabled = snapshot.plugins.filter((plugin) => plugin.status === 'enabled' && plugin.backgroundUi);
  for (const plugin of enabled) {
    try {
      if (snapshot !== state) return;
      if (!backgroundUi.has(plugin.id)) {
        const module = await import(plugin.uiUrl);
        if (snapshot !== state) return;
        if (typeof module.mountBackground !== 'function') continue;
        backgroundUi.set(plugin.id, module.mountBackground({ data: plugin.data, events: snapshot.events, toast, navigate, useShellTaskPanel: true, query: (command, payload) => api.run(plugin.id, command, payload) }));
      }
      await backgroundUi.get(plugin.id)?.update?.({ data: plugin.data, events: snapshot.events });
    } catch (error) { toast(error.message, true); }
  }
}
function notificationContent(notification) {
  const link = notification.target && button('查看对应事项 →', () => {
    const source = state.plugins.find((p) => p.id === notification.pluginId);
    closeNotifications();
    if (source?.status !== 'enabled') { toast('对应插件已停用，可在插件管理中重新启用'); navigate({ system: 'plugins' }); return; }
    navigate({ pluginId: source.id, ...notification.target }, { remember: true });
  }, { className: 'text-link' });
  return h('article', { className: `notification-card ${notification.read ? 'is-read' : 'unread'}`, 'data-view-key': notification.id },
    h('span', { className: 'unread-dot', 'aria-label': notification.read ? null : '未读', 'aria-hidden': notification.read }),
    h('div', { className: 'notification-copy' }, h('div', { className: 'notification-title' }, notification.title),
      h('p', { className: 'notification-body' }, notification.body), h('div', { className: 'tiny muted' }, new Date(notification.at).toLocaleString('zh-CN'))),
    h('div', { className: 'notification-actions' }, link, protoButton(notification.read ? '标为未读' : '标为已读',
      perform(() => api.markRead(notification.id, !notification.read)), 'small ghost', { 'data-focus-key': 'set-notification-read' })));
}
function fillNotifications(dialog) {
  renderedNotifications = JSON.stringify(state.notifications);
  const result = pageSlice(unreadOnly ? state.notifications.filter((row) => !row.read) : state.notifications, notificationPage);
  notificationPage = result.page;
  retainView(dialog, () => dialog.replaceChildren(h('div', { className: 'drawer-header' }, h('h2', {}, '通知中心'), button('关闭', closeNotifications)),
    h('div', { className: 'toolbar-actions' },
      protoButton(unreadOnly ? '显示全部' : '只看未读', () => { unreadOnly = !unreadOnly; notificationPage = 0; fillNotifications(dialog); }, 'small', { 'aria-pressed': unreadOnly, 'data-focus-key': 'notification-filter' }),
      button('全部标为已读', perform(() => api.markRead()), { disabled: !state.notifications.some((n) => !n.read) })),
    pageControls(result, (page) => { notificationPage = page; fillNotifications(dialog); dialog.scrollTop = 0; }, '通知分页'),
    h('div', { className: 'notification-list' }, result.total ? result.rows.map(notificationContent) : empty('还没有通知', '继续推进一件重要的事，完成时会在这里留下一笔。'))));
}
function closeNotifications() {
  if (!notificationDialog) return;
  notificationDialog.close(); notificationDialog.remove(); notificationDialog = null;
  document.querySelector('#notification-button')?.focus();
}
function showNotifications() {
  if (notificationDialog?.isConnected) return;
  notificationDialog = h('dialog', { className: 'notification-drawer', 'aria-label': '通知中心' });
  fillNotifications(notificationDialog);
  notificationDialog.addEventListener('cancel', (event) => { event.preventDefault(); closeNotifications(); });
  const dialog = notificationDialog;
  let startedOutside = false;
  const outside = (event) => {
    const bounds = dialog.getBoundingClientRect();
    return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
  };
  dialog.addEventListener('pointerdown', (event) => { startedOutside = outside(event); });
  dialog.addEventListener('click', (event) => { if (startedOutside && outside(event)) closeNotifications(); startedOutside = false; });
  document.body.append(notificationDialog); notificationDialog.showModal();
}
function renderPlugins(main) {
  main.append(pageHeader('工作台 / 插件管理', '按需要，组成你的工作台', '业务功能可以独立启停。停用时保留记录，重新启用后继续使用。'));
  if (!state.plugins.length) { main.append(empty('核心已就绪，尚未装入业务插件', '配置、通知与数据管理仍然可用。业务插件装入后，它的页面会出现在左侧。')); return; }
  for (const plugin of state.plugins) {
    const enabled = plugin.status === 'enabled';
    const control = button(enabled ? '停用插件' : plugin.status === 'error' ? '重试启用' : '启用插件', perform(async () => {
      await api.setEnabled(plugin.id, !enabled);
      // 启停会改变宿主提供的能力（例如停用成长插件后事项不再有成长标签），刷新快照并重拉页面数据。
      await refresh();
      await Promise.all([window.workbenchLiveData?.reload?.(), window.workbenchLiveTodos?.reload?.()]);
      toast(enabled ? '插件已停用，记录会保留' : '插件已启用');
    }), { disabled: plugin.invalid, 'aria-label': `${enabled ? '停用' : '启用'}${plugin.name}` });
    const card = h('section', { className: 'settings-card plugin-card', 'data-view-key': plugin.id }, h('div', { className: 'settings-heading' },
      h('div', { className: 'plugin-title' }, h('span', { className: 'plugin-symbol', 'aria-hidden': 'true' }, '◇'), h('div', {}, h('h2', {}, plugin.name), h('p', { className: 'tiny muted' }, `版本 ${plugin.version || '未知'} · ${plugin.pages.length} 个页面`))),
      h('div', { className: 'toolbar-actions' }, h('span', { className: `status-tag ${enabled ? 'enabled' : ''}` }, statusLabels[plugin.status]), control)),
      plugin.error && h('p', { className: 'error-banner', role: 'alert' }, plugin.error),
      h('div', { className: 'plugin-pages' }, ...plugin.pages.map((page) => h('span', {}, `${page.icon || '◇'} ${page.title}`))));
    for (const [key, schema] of Object.entries(plugin.configSchema)) {
      card.append(h('label', { className: 'setting-toggle' }, h('input', { type: 'checkbox', checked: !!plugin.config[key], onChange: perform(() => api.setPluginConfig(plugin.id, { [key]: !plugin.config[key] })) }), h('span', {}, schema.label)));
    }
    main.append(card);
  }
  main.append(h('p', { className: 'muted tiny note' }, '当前版本使用随客户端提供的内置插件。'));
}
function renderSettings(main) {
  const section = route.section || 'general';
  main.append(pageHeader('工作台', '设置', null));
  const content = h('div');
  main.append(h('div', { className: 'settings-layout' }, settingsNavigation(section), content));
  main = content;
  if (section === 'general') {
    main.append(h('section', { className: 'card card-pad form-stack' }, h('h2', {}, '常规与外观'),
      field('主题', select('theme', state.preferences.theme || 'light', [['light', '浅色'], ['dark', '深色']], { onChange: (event) => perform(() => api.setPreferences({ theme: event.target.value }))() })),
      field('界面密度', select('density', state.preferences.density || 'comfortable', [['comfortable', '舒适'], ['compact', '紧凑']], { onChange: (event) => perform(() => api.setPreferences({ density: event.target.value }))() })),
      h('label', { className: 'setting-toggle' }, h('input', { type: 'checkbox', checked: !!state.preferences.reducedMotion,
        onChange: (event) => perform(() => api.setPreferences({ reducedMotion: event.target.checked }))() }), '减少动态效果'),
      protoButton('编辑头像与昵称', () => editProfile(displayProfile(state.preferences), async (profile) => { await api.setPreferences({ profile }); await refresh(); }))));
    return;
  }
  if (section === 'notifications') {
  main.append(h('section', { className: 'settings-card' }, h('h2', {}, '通知偏好'),
    h('label', { className: 'setting-toggle' }, h('input', { type: 'checkbox', checked: state.preferences.completionToasts !== false,
      onChange: perform(() => api.setPreferences({ completionToasts: state.preferences.completionToasts === false })) }), h('span', {}, '显示任务完成提示')),
    h('p', { className: 'muted tiny' }, '控制任务完成后的应用内短提示，不影响通知中心的历史记录。'),
    h('label', { className: 'setting-toggle' }, h('input', { type: 'checkbox', checked: state.preferences.nativeNotifications,
      onChange: perform(async () => {
        const enabled = !state.preferences.nativeNotifications;
        await api.setPreferences({ nativeNotifications: enabled });
        nativeTestResult = enabled ? 'Windows 通知已开启，可以发送一条测试通知。' : 'Windows 桌面通知已关闭。';
      }) }), h('span', {}, '同时显示 Windows 桌面通知')),
    h('p', { className: 'muted tiny' }, '控制插件新通知的 Windows 横幅，不重播历史记录，与应用内短提示分别设置。开启时会注册本应用的开始菜单通知入口。'),
    button(nativeTestPending ? '正在检测通知…' : '发送测试通知', async () => {
      nativeTestPending = true; nativeTestResult = ''; render();
      try { nativeTestResult = (await api.testNotification()).message; }
      catch (error) { nativeTestResult = error.message; }
      finally { nativeTestPending = false; render(); }
    }, { disabled: !state.preferences.nativeNotifications || nativeTestPending }),
    nativeTestResult && h('p', { className: 'muted tiny', 'aria-live': 'polite', 'data-testid': 'native-notification-result' }, nativeTestResult)));
    return;
  }
  main.append(h('section', { className: 'settings-card' }, h('h2', {}, '数据与备份'),
    h('p', { className: 'muted' }, '备份包含全部插件的业务记录、素材与工作台配置。关联的原始资料文件需要另行备份。'),
    h('div', { className: 'toolbar-actions' }, button('导出数据备份', perform(async () => { if (await api.exportBackup()) toast('备份已导出'); })), button('打开数据文件夹', perform(() => api.openDataDirectory()))),
    h('details', { className: 'storage-details' }, h('summary', {}, '查看数据位置'), h('p', { className: 'path-text' }, state.dataDir), h('p', { className: 'muted tiny' }, '每次保存保留上一份有效状态。恢复导出备份的方法见操作手册。'))));
  main.append(h('details', { className: 'settings-card diagnostics' }, h('summary', {}, '运行记录'), h('div', { className: 'log-list' }, ...state.logs.slice(-20).reverse().map((log) => h('p', { className: `tiny ${log.level === 'error' ? 'danger-text' : 'muted'}` }, `${new Date(log.at).toLocaleTimeString('zh-CN')} · ${log.message}`)))));
}
function settingsNavigation(selected) {
  const mail = state.plugins.find((plugin) => plugin.id === 'mail-workflow' && plugin.status === 'enabled');
  const choices = [
    ['general', '常规与外观', { system: 'settings', section: 'general' }],
    ...(mail ? [['mail', '邮箱读取', { pluginId: 'mail-workflow', pageId: 'mail-settings' }]] : []),
    ['notifications', '通知', { system: 'settings', section: 'notifications' }],
    ['backup', '数据与备份', { system: 'settings', section: 'backup' }],
    ['plugins', '插件管理', { system: 'plugins' }],
  ];
  return h('nav', { className: 'settings-nav', 'aria-label': '设置分类' }, choices.map(([key, label, target]) =>
    button(label, () => navigate(target), { className: key === selected ? 'active' : '', 'aria-current': key === selected ? 'page' : undefined })));
}
const nav = h('nav', { className: 'app-nav', 'aria-label': '工作台导航', tabindex: '0' });
const notificationDot = h('span', { className: 'dot', hidden: true });
const notificationButton = button([icon('bell', 14), notificationDot], showNotifications, { id: 'notification-button', className: 'top-icon', 'aria-label': '通知中心', title: '通知中心' });
const main = h('main', { className: 'main-content app-content', id: 'main-content', tabindex: '0' });
main.addEventListener('compositionstart', () => { composing = true; });
main.addEventListener('compositionend', () => {
  composing = false;
  if (deferredRender) { deferredRender = false; void render(); }
});
const settingsButton = protoButton([icon('settings', 13), '设置'], () => navigate({ system: 'settings' }, { reset: true }), 'ghost shell-settings', { 'data-route': 'settings' });
const sidebar = h('aside', { className: 'app-sidebar' },
  h('div', { className: 'app-brand' }, h('span', { className: 'brand-icon' }, icon('grid')),
    h('div', {}, h('div', { className: 'brand-name' }, '行动工作台'), h('div', { className: 'brand-caption' }, '本地、清晰、可持续'))), nav, settingsButton,
  h('div', { className: 'local-state' }, h('span', { className: 'local-dot' }), '所有记录已保存在本机'));
const breadcrumb = h('span', { className: 'breadcrumb' });
const searchButton = button([icon('search', 13), h('span', {}, '搜索公司、事项、手账、资料…'), h('kbd', {}, 'Ctrl K')], launchSearch,
  { className: 'global-search-trigger', 'aria-label': '打开全局搜索' });
const toggleTheme = button('☾', perform(() => api.setPreferences({ theme: state.preferences.theme === 'dark' ? 'light' : 'dark' })),
  { className: 'top-icon', title: '切换深色模式', 'aria-label': '切换深色模式' });
const taskDot = h('span', { className: 'task-dot', hidden: true });
const taskButton = button([icon('sync', 14), taskDot], () => {
  const host = h('div');
  showPopover(taskButton, host, 'top-popover');
  taskContents = host;
  renderTasks();
}, { className: 'top-icon', title: '后台任务', 'aria-label': '后台任务' });
const avatar = button('我', () => {
  const profile = displayProfile(state.preferences);
  const close = showPopover(avatar, [
    h('div', { className: 'profile-head' }, h('span', { className: 'avatar' }, avatarContent(profile)), h('div', {}, h('strong', {}, profile.nickname), h('p', { className: 'muted tiny' }, '本地工作区'))),
    protoButton('编辑头像与昵称', () => {
      close();
      editProfile(profile, async (profile) => { await api.setPreferences({ profile }); await refresh(); });
    }, 'ghost'),
    protoButton('设置', () => { close(); return navigate({ system: 'settings' }); }, 'ghost'),
  ], 'top-popover profile-popover');
}, { className: 'avatar', 'aria-label': '个人与工作区菜单' });
const toolbar = h('header', { className: 'app-topbar' }, breadcrumb, h('div', { className: 'global-search' }, searchButton),
  toggleTheme, taskButton, notificationButton, avatar);
const logbookBar = h('nav', { className: 'logbook-bar', 'aria-label': '日志本跳转轨迹', hidden: true });
const workspace = h('section', { className: 'app-workspace' }, toolbar, logbookBar, main);

function launchSearch() {
  if (!state || document.querySelector('#search-results')) return;
  refreshSearch = openSearch({ getSnapshot: () => state, open: (target) => navigate(target, { remember: true }),
    searchMail: (query) => api.run('mail-workflow', 'mail.history', { kind: 'messages', query, limit: 8 }) });
}
function backgroundTasks() {
  const entries = [];
  const mail = state.plugins.find((item) => item.id === 'mail-workflow' && item.status === 'enabled');
  for (const job of mail?.data.jobs || []) entries.push({ id: job.id, pluginId: 'mail-workflow', kind: 'mail', label: '邮箱读取', job, at: job.started_at || job.finished_at });
  const recruitment = state.plugins.find((item) => item.id === 'recruitment' && item.status === 'enabled');
  if (recruitment?.data.job) entries.push({ id: recruitment.data.job.id, pluginId: 'recruitment', kind: 'sma', label: '校招库同步', job: recruitment.data.job, at: recruitment.data.job.started_at || recruitment.data.job.finished_at });
  return entries.sort((left, right) => {
    const running = (item) => ['running', 'cancelling'].includes(item.job.state) ? 1 : 0;
    return running(right) - running(left) || String(right.at || '').localeCompare(String(left.at || ''));
  });
}
const taskRunning = (task) => ['running', 'cancelling'].includes(task.job.state);
function renderTasks() {
  if (!taskContents?.isConnected) return;
  const labels = { running: '进行中', cancelling: '取消中', completed: '已完成', cancelled: '已取消', partial: '部分完成', failed: '失败', interrupted: '已中断', unchanged: '已是最新' };
  const tasks = backgroundTasks();
  const running = tasks.filter(taskRunning).length;
  const taskEntry = (task) => {
    const { job } = task;
    const cancel = taskRunning(task)
      ? protoButton('取消任务', perform(() => api.run(task.pluginId, task.kind === 'mail' ? 'mail.cancel' : 'sma.cancel', { id: job.id })), 'small', { disabled: job.state === 'cancelling' })
      : protoButton(task.kind === 'mail' ? '前往收件箱' : '前往招聘机会', () => {
        taskContents.closest('[popover]')?.hidePopover();
        return navigate(task.kind === 'mail' ? { pluginId: 'mail-workflow', pageId: 'inbox' } : { pluginId: 'recruitment', pageId: 'opportunities' });
      }, 'small');
    const detail = task.kind === 'mail'
      ? `已读取 ${job.scanned ?? 0} 封 · 待确认 ${job.pending ?? 0} · 错误 ${job.errors ?? 0}`
      : `已同步 ${job.files_done ?? 0} 个文件 · ${job.rows ?? 0} 条记录`;
    return h('div', { className: 'card-pad', 'data-task-id': task.id },
      h('strong', {}, `${task.label} · ${labels[job.state] || job.state}`),
      h('p', { className: 'muted tiny', role: 'status' }, detail),
      job.error ? h('p', { className: 'form-error' }, job.error) : '',
      task.kind === 'mail' && job.oldest ? h('p', { className: 'muted tiny' }, `${new Date(job.oldest).toLocaleString('zh-CN')} 至 ${new Date(job.newest).toLocaleString('zh-CN')}`) : '',
      h('div', { className: 'toolbar-actions' }, cancel));
  };
  retainView(taskContents, () => taskContents.replaceChildren(
    h('div', { className: 'task-panel-head' }, h('strong', {}, '后台任务'), h('span', {}, running ? `${running} 项运行中 · 可继续浏览` : '当前没有运行中的任务')),
    ...(tasks.length ? tasks.slice(0, 4).map(taskEntry) : [h('p', { className: 'card-pad muted tiny' }, '读取邮箱或同步校招库时，任务会留在这里。')])));
}

function showLogbook() {
  const close = dialogForm({ title: '日志本', description: '回到来源或继续前进', content: h('div', { className: 'form-stack' },
    h('p', {}, `当前位置 · ${routeTitle(route)}`), h('p', { className: 'muted' }, returnHistory.map((item) => routeTitle(item.route)).join(' → ') || '还没有来源跳转。'),
    h('div', { className: 'toolbar-actions' }, protoButton('上一步', () => { close(); goBack(); }, '', { disabled: !returnHistory.length }),
      protoButton('下一步', () => { close(); goForward(); }, '', { disabled: !forwardHistory.length }))) });
}
const pageKey = (target) => target?.system || `${target?.pluginId}/${target?.pageId}`;
function renderNavigation(active) {
  const signature = JSON.stringify(active.map(({ id, name, pages }) => [id, name, pages]));
  if (signature !== renderedNavigation) {
    renderedNavigation = signature;
    retainView(nav, () => {
      nav.replaceChildren();
      const makeLink = (target, text, symbol) => button([icon(symbol, 13), h('span', {}, text), target.pageId === 'inbox' && h('span', { className: 'nav-badge', id: 'inbox-counter', hidden: true })],
        () => navigate(target, { reset: true }), { 'data-route': pageKey(target) });
      for (const [group, pages] of workbenchRoutes) {
        const visible = pages.filter(([pageId, , , pluginId]) => pluginId === undefined || active.some((plugin) => pluginId === plugin.id && plugin.pages.some(({ id }) => id === pageId)));
        if (!visible.length) continue;
        nav.append(h('div', { className: 'app-nav-group' }, group));
        for (const [pageId, symbol, title, pluginId] of visible) {
          nav.append(makeLink(pluginId ? { pluginId, pageId } : { system: pageId }, title, symbol));
        }
      }
      const builtins = new Set(workbenchRoutes.flatMap(([, pages]) => pages.map((page) => page[3])));
      for (const plugin of active.filter((plugin) => !builtins.has(plugin.id))) {
        nav.append(h('div', { className: 'app-nav-group' }, plugin.name));
        for (const page of plugin.pages) nav.append(makeLink({ pluginId: plugin.id, pageId: page.id }, page.title, 'grid'));
      }
    });
  }
  for (const node of nav.querySelectorAll('[data-route]')) {
    const selected = node.dataset.route === (route.pageId === 'calendar' ? 'mail-workflow/timeline' : pageKey(route));
    node.classList.toggle('active', selected);
    if (selected) node.setAttribute('aria-current', 'page'); else node.removeAttribute('aria-current');
  }
  const unread = state.notifications.filter((n) => !n.read).length;
  notificationDot.hidden = !unread;
  notificationButton.setAttribute('aria-label', unread ? `通知中心 · ${unread} 条未读` : '通知中心');
  const mail = active.find((plugin) => plugin.id === 'mail-workflow');
  const pending = mail?.data.pending.length || 0;
  const counter = nav.querySelector('#inbox-counter');
  if (counter) { counter.hidden = !pending; counter.textContent = pending; }
  const runningTasks = backgroundTasks().filter(taskRunning).length;
  taskDot.hidden = !runningTasks;
  taskButton.setAttribute('aria-label', runningTasks ? `后台任务 · ${runningTasks} 项正在运行` : '后台任务 · 无运行中任务');
  renderTasks();
  const profile = displayProfile(state.preferences);
  if (avatar.dataset.profile !== JSON.stringify(profile)) {
    avatar.dataset.profile = JSON.stringify(profile);
    avatar.replaceChildren(avatarContent(profile));
  }
  document.documentElement.dataset.theme = state.preferences.theme || 'light';
  document.documentElement.dataset.density = state.preferences.density || 'comfortable';
  document.documentElement.dataset.reducedMotion = String(!!state.preferences.reducedMotion);
  const title = routeTitle(route);
  if (breadcrumb.textContent !== title) breadcrumb.textContent = title;
  logbookBar.hidden = !returnHistory.length && !forwardHistory.length;
  retainView(logbookBar, () => logbookBar.replaceChildren(
    protoButton([icon('book', 12), '日志本'], showLogbook, 'small ghost'),
    protoButton('上一步', goBack, 'small', { disabled: !returnHistory.length }),
    protoButton('下一步', goForward, 'small', { disabled: !forwardHistory.length }),
    h('span', { className: 'logbook-current' }, title)));
}
async function render({ force = false } = {}) {
  if (!state || !route) return;
  const active = state.plugins.filter((plugin) => plugin.status === 'enabled');
  const plugin = active.find((p) => p.id === route.pluginId && p.pages.some((page) => page.id === route.pageId));
  const unavailableSource = route.pluginId && !plugin;
  if (unavailableSource) { route = { system: 'plugins' }; routeVersion++; }
  const current = route;
  const routeToken = routeVersion;
  const navigation = mountedRouteVersion !== routeToken;
  const restoring = navigation ? returningTo : null;
  if (navigation) { composing = false; deferredRender = false; }
  else if (composing) { deferredRender = true; return; }
  const isCurrent = () => routeVersion === routeToken;
  if (!main.isConnected) root.replaceChildren(h('a', { href: '#main-content', className: 'skip-link', onClick: (event) => { event.preventDefault(); main.focus(); } }, '跳到主要内容'), sidebar, workspace);
  renderNavigation(active);
  const library = ['companies', 'todos'].includes(current.pageId) ? active.find(({ id }) => id === 'learning-materials')?.data.materials : null;
  const signature = JSON.stringify([pageKey(current), current.section, state.recoveryNotice, plugin
    ? [plugin.data, state.preferences, library?.map(({ id, title, company, missing }) => [id, title, company, missing])]
    : current.system === 'settings' ? [state.preferences, state.logs, nativeTestResult, nativeTestPending, state.dataDir]
      : current.system === 'today' ? state.plugins.filter((entry) => ['action-workbench', 'mail-workflow'].includes(entry.id)).map((entry) => entry.data)
      : state.plugins.map(({ data, ...manifest }) => manifest)]);
  if (!navigation && !force && signature === renderedPage) return;
  const version = ++renderVersion;
  const draft = document.createElement('div');
  if (state.recoveryNotice) draft.append(h('p', { className: 'warning-banner', role: 'alert' }, state.recoveryNotice));
  if (returnHistory.length) draft.append(button('返回上一页', goBack, { className: 'source-return text-link' }));
  if (unavailableSource) draft.append(h('p', { className: 'warning-banner', role: 'status' }, '对应来源页面暂时不可用，请返回或在插件管理中查看。'));
  let nextCleanup;
  if (current.system === 'plugins') {
    const content = h('div');
    draft.append(h('div', { className: 'settings-layout' }, settingsNavigation('plugins'), content));
    renderPlugins(content);
  }
  else if (current.system === 'settings') renderSettings(draft);
  else if (current.system === 'today') renderToday(draft, state, { navigate, run: async (id, command, payload, onCommit) =>
    perform(async () => { await api.run(id, command, payload); onCommit?.(); toast('已保存'); })() });
  else {
    try {
      const module = await import(plugin.uiUrl);
      if (version !== renderVersion) return;
      if (!pluginUiState.has(plugin.id)) pluginUiState.set(plugin.id, {});
      const content = current.pageId === 'mail-settings' ? h('div') : draft;
      if (content !== draft) draft.append(h('div', { className: 'settings-layout' }, settingsNavigation('mail'), content));
      nextCleanup = module.mount(content, {
        data: plugin.data, pageId: current.pageId, recordId: current.recordId, search: current.search, locate: navigation && !restoring, uiState: pluginUiState.get(plugin.id),
        returnRecordId: restoring?.view.recordId,
        preferences: state.preferences, showLogbook,
        pluginData: (id) => state.plugins.find((entry) => entry.id === id && entry.status === 'enabled')?.data,
        runPlugin: async (id, command, payload) => {
          const result = await api.run(id, command, payload);
          try { await refresh(); }
          catch (error) { toast(`操作已完成，页面刷新失败：${error.message}`, true); }
          return result;
        },
        setPreference: (patch) => perform(() => api.setPreferences(patch))(),
        toast, isCurrent, refresh: (options) => isCurrent() && render({ ...options, force: true }), navigate,
        pathForFile: (file) => api.pathForFile(file),
        pickPath: (kind, defaultPath) => api.pickPath(kind, defaultPath),
        query: (command, payload) => api.run(plugin.id, command, payload),
        run: async (command, payload, onCommit) => {
          const result = await api.run(plugin.id, command, payload);
          try {
            if (onCommit) {
              onCommit(result, isCurrent());
              if (route.pluginId === plugin.id) renderedPage = '';
            }
          } catch (error) { toast(`操作已完成，界面状态更新失败：${error.message}`, true); }
          try { await refresh(); }
          catch (error) { toast(`操作已完成，页面刷新失败：${error.message}`, true); }
          return result;
        },
      }) || (() => {});
    } catch (error) { draft.append(empty('这个页面暂时无法打开', error.message, button('前往插件管理', () => navigate({ system: 'plugins' })))); }
  }
  if (version !== renderVersion) { nextCleanup?.(); return; }
  cleanup();
  cleanup = nextCleanup || (() => {});
  renderedPage = signature;
  mountedRouteVersion = routeToken;
  if (navigation) {
    main.replaceChildren(draft);
    returningTo = null;
    if (!restoring) main.scrollTop = 0;
    if (!restoring || !restoreView(main, restoring.view, { anchorFocus: true })) {
      main.querySelector('h1')?.focus({ preventScroll: true });
    }
    if (!restoring && current.recordId) requestAnimationFrame(() => {
      if (!isCurrent()) return;
      const anchor = [...main.querySelectorAll('[data-record-id], [data-entry-id]')]
        .find((node) => (node.dataset.recordId || node.dataset.entryId) === current.recordId);
      if (anchor) {
        anchor.classList.add('jump-highlight');
        anchor.scrollIntoView({ block: 'nearest' });
        setTimeout(() => anchor.classList.remove('jump-highlight'), 2000);
      }
    });
  } else retainView(main, () => main.replaceChildren(draft));
}
api.onChange(() => { refresh().catch((error) => toast(error.message, true)); });
window.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); launchSearch(); }
  if (event.altKey && event.key === 'ArrowLeft' && returnHistory.length && !document.querySelector('dialog[open]')) { event.preventDefault(); goBack(); }
  if (event.altKey && event.key === 'ArrowRight' && forwardHistory.length && !document.querySelector('dialog[open]')) { event.preventDefault(); goForward(); }
});
window.addEventListener('beforeunload', () => { cleanup(); clearTimeout(toastTimer); for (const instance of backgroundUi.values()) instance.dispose?.(); });
refresh().catch((error) => {
  root.replaceChildren(empty('工作台暂时无法打开', error.message, button('重试', () => location.reload())));
});
