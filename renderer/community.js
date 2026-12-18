/* global appShell, docPage, go, titles, toast */
(() => {
  'use strict';

  const bridge = window.workbench;
  if (!bridge?.community) return;
  const hostId = 'community';
  titles[hostId] = '插件';
  document.getElementById('document').insertAdjacentHTML('beforeend', docPage(hostId, '', '', '', '',
    appShell(hostId, '<div class="community-body"></div>', '<button class="btn small" data-goto="settings">返回设置</button>')));
  const pane = document.getElementById('page-community');
  const body = pane.querySelector('.community-body');
  let active;
  const { request } = window.communityShell;
  function leave() {
    const old = active;
    active = null;
    if (!old) return;
    clearTimeout(old.timer);
    old.prompt?.close();
    body.replaceChildren();
    if (old.instanceId) void request({ type: 'close', instanceId: old.instanceId }).catch(() => {});
  }

  function fail(view, message) {
    if (view !== active) return;
    leave();
    body.textContent = message + ' ';
    const retry = document.createElement('button');
    retry.className = 'btn small';
    retry.textContent = '重试';
    retry.onclick = () => open(view.plugin, view.page, true, view.recordId);
    const details = document.createElement('button');
    details.className = 'btn small';
    details.dataset.communityCommand = 'details';
    details.dataset.pluginId = view.plugin.id;
    details.textContent = '查看日志';
    const disable = details.cloneNode();
    disable.dataset.communityCommand = 'disable';
    disable.textContent = '停用';
    body.append(retry, details, disable);
  }

  function theme() {
    return { colorScheme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
      zoom: (window.zoomPct?.() || 100) / 100, reducedMotion: document.documentElement.dataset.reducedMotion === 'true' };
  }
  function send(view, message) {
    if (active !== view || !view.frame?.isConnected) return;
    view.frame.contentWindow.postMessage({ v: 1, instanceId: view.instanceId, ...message }, view.messageOrigin === 'null' ? '*' : view.messageOrigin);
  }

  function header(view, update) {
    if ('badge' in update) window.communityShell.setBadge(view.plugin.id, view.page.id, update.badge);
    if ('subtitle' in update) pane.querySelector('.app-page-sub').textContent = update.subtitle;
    if (!update.actions) return;
    const host = pane.querySelector('.app-page-head .app-actions');
    host.querySelectorAll('[data-action-id]').forEach((button) => button.remove());
    for (const action of update.actions) {
      const button = document.createElement('button');
      button.dataset.actionId = action.id;
      button.className = 'btn small ' + (action.kind === 'primary' ? 'primary' : action.kind === 'danger' ? 'danger' : '');
      button.textContent = action.label;
      button.onclick = async () => {
        if (action.kind === 'danger' && !await confirm(view, '确认执行“' + action.label + '”？')) return;
        send(view, { t: 'event', name: 'actions.clicked', data: { id: action.id } });
      };
      host.append(button);
    }
  }

  async function open(plugin, page, retry = false, recordId = null) {
    leave();
    go(hostId);
    document.title = page.title + ' · ' + plugin.name + ' — Archisles';
    const view = { plugin, page, recordId };
    header(view, { actions: [] });
    active = view;
    pane.querySelector('.app-page-title').textContent = page.title;
    pane.querySelector('.breadcrumb').textContent = plugin.name === page.title ? '插件 / ' + page.title : plugin.name + ' / ' + page.title;
    pane.querySelector('.app-page-sub').textContent = plugin.managed ? '社区插件 · v' + plugin.version : '本地示例 · 数据仅保存在这台设备上';
    body.textContent = '正在打开插件…';
    try {
      const init = await request({ type: 'open', pluginId: plugin.id, pageId: page.id, retry });
      if (active !== view) {
        void request({ type: 'close', instanceId: init.instanceId }).catch(() => {});
        return;
      }
      const frame = document.createElement('iframe');
      Object.assign(view, init, { frame });
      view.messageOrigin = 'null';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.title = plugin.name;
      frame.referrerPolicy = 'no-referrer';
      frame.src = init.src;
      view.timer = setTimeout(() => fail(view, '页面加载超时'), 8000);
      body.replaceChildren(frame);
    } catch (error) { fail(view, error.message); }
  }

  function confirm(view, message) {
    if (view.prompt) return false;
    const prompt = document.createElement('dialog');
    prompt.className = 'community-confirm';
    prompt.innerHTML = '<strong></strong><p></p><form method="dialog" class="app-actions"><button class="btn" value="no" autofocus>取消</button><button class="btn primary" value="yes">确认</button></form>';
    prompt.querySelector('strong').textContent = view.plugin.name + ' 请求确认';
    prompt.querySelector('p').textContent = message;
    document.body.append(prompt);
    view.prompt = prompt;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => prompt.close(), 10000);
      prompt.onclose = () => {
        clearTimeout(timeout);
        view.prompt = null;
        prompt.remove();
        resolve(prompt.returnValue === 'yes');
      };
      prompt.showModal();
    });
  }

  window.addEventListener('message', async (event) => {
    const view = active;
    const msg = event.data;
    if (!view?.frame || event.source !== view.frame.contentWindow || !msg) return;
    if (event.origin !== view.messageOrigin) return;
    if (msg.t === 'ready' && msg.nonce === view.nonce && !view.starting) {
      if (msg.v !== 1) return fail(view, '插件协议版本不兼容');
      view.starting = true;
      try {
        await request({ type: 'ready', instanceId: view.instanceId, nonce: msg.nonce });
        clearTimeout(view.timer);
        view.ready = true;
        send(view, { t: 'init', nonce: view.nonce, page: { id: view.page.id, recordId: view.recordId }, locale: 'zh-CN', ...theme() });
      } catch (error) { fail(view, error.message); }
      return;
    }
    if (!view.ready || msg.v !== 1 || msg.t !== 'call' || msg.instanceId !== view.instanceId
      || typeof msg.id !== 'string' || !msg.id || msg.id.length > 80 || typeof msg.method !== 'string') return;
    const { id, method, params = {} } = msg;
    try {
      const packet = { type: 'call', id, instanceId: view.instanceId, method, params };
      const text = JSON.stringify(packet);
      if (new TextEncoder().encode(text).length > 524288) throw Object.assign(new Error('消息超过 512 KiB'), { code: 'PAYLOAD_TOO_LARGE' });
      let data = await request(JSON.parse(text));
      if (active !== view) return;
      if (['ui.describe', 'ui.setActions', 'ui.setBadge'].includes(method)) { header(view, data); data = true; }
      if (method === 'page.navigate') {
        send(view, { t: 'result', id, ok: true, data: true });
        await window.communityShell.open(view.plugin.id, data);
        return;
      }
      if (method === 'ui.toast') { toast(view.plugin.name + ' · ' + data.message); data = true; }
      if (method === 'ui.confirm') data = await confirm(view, data.message);
      send(view, { t: 'result', id, ok: true, data });
    } catch (error) {
      send(view, { t: 'result', id, ok: false, error: { code: error.code || 'BAD_REQUEST', message: error.message } });
    }
  });

  window.addEventListener('workbench:navigate', (event) => { if (event.detail !== hostId) leave(); });
  bridge.onCommunityStopped((id) => { if (active?.plugin.id === id) fail(active, '插件后台已停止'); });
  new MutationObserver(() => {
    if (active?.ready) send(active, { t: 'event', name: 'theme.changed', data: theme() });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-reduced-motion'] });
  window.communityPage = {
    open,
    event(id, name, data) { if (active?.plugin.id === id) send(active, { t: 'event', name, data }); },
    route: () => active && active.plugin.id + '/' + active.page.id,
    disabled(id) {
      if (active?.plugin.id !== id) return;
      header(active, { actions: [] });
      leave();
      body.textContent = '插件已停用，可在插件管理中重新启用。';
    },
  };
})();
