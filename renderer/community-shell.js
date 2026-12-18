/* global appShell, docPage, go, titles, toast, icon, renderGlobalSearch, openGlobalSearch */
(() => {
  'use strict';
  const bridge = window.workbench;
  const request = async (message) => {
    const result = await bridge.community(message);
    if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    return result.data;
  };
  let plugins = [];
  let revision = 0;
  const badges = new Map();
  const find = (id) => plugins.find((p) => p.id === id);
  const views = () => window.workbenchLiveData;
  const key = (id, pageId) => id + '/' + pageId;
  const ordered = (plugin, placement) => plugin.pages.filter((p) => p.placement === placement)
    .sort((a, b) => (a.order ?? 1000) - (b.order ?? 1000) || a.id.localeCompare(b.id));

  titles.start = '开始';
  document.querySelector('#document').insertAdjacentHTML('beforeend', docPage('start', '', '', '', '',
    appShell('start', '<div class="island-intro"><img src="../assets/archisles/art/stars.png" alt=""><h2>一个人，也可以拥有许多世界。</h2></div><div class="start-body"></div>', '<button class="btn small" data-goto="settings" data-settings-target="plugins">插件中心</button>', '选择已启用的插件，或在设置中恢复行动工作台。')));

  function navigation() {
    for (const nav of document.querySelectorAll('.app-nav')) {
      nav.querySelectorAll('[data-community-group], [data-community-open]').forEach((node) => node.remove());
      for (const plugin of plugins.filter((p) => p.enabled)) {
        const pages = ordered(plugin, 'nav');
        if (!pages.length) continue;
        const title = document.createElement('div');
        title.className = 'app-nav-group';
        title.dataset.communityGroup = plugin.id;
        title.textContent = plugin.name;
        nav.append(title);
        for (const item of pages) {
          const button = document.createElement('button');
          const route = key(plugin.id, item.id);
          button.dataset.communityOpen = route;
          button.classList.toggle('active', !!nav.closest('#page-community') && route === window.communityPage?.route());
          button.innerHTML = icon('grid', 13) + '<span></span>';
          button.querySelector('span').textContent = item.title;
          if (badges.get(route)) {
            const badge = document.createElement('span');
            badge.className = 'nav-badge';
            badge.textContent = badges.get(route);
            button.append(badge);
          }
          nav.append(button);
        }
      }
    }
  }

  function startPage(show, records) {
    const body = document.querySelector('.start-body');
    if (!body) return;
    for (const nav of document.querySelectorAll('.app-nav')) {
      let button = nav.querySelector('[data-goto="start"]');
      if (!button) {
        button = document.createElement('button');
        button.dataset.goto = 'start';
        button.innerHTML = icon('home', 13) + '<span>开始</span>';
        nav.querySelector('[data-goto=today]')?.before(button);
      }
      button.hidden = !show;
      button.classList.toggle('active', !!nav.closest('#page-start'));
      if (show) nav.querySelector('.app-nav-group').hidden = false;
    }
    if (!show) {
      if (document.querySelector('#page-start.active')) go('today');
      return;
    }
    body.replaceChildren();
    const heading = document.createElement('h3');
    heading.textContent = '可用页面';
    body.append(heading);
    for (const source of document.querySelectorAll('#page-start .app-nav button:not([hidden])')) {
      if (source.dataset.goto === 'start') continue;
      const btn = document.createElement('button');
      btn.className = 'btn small';
      btn.textContent = source.querySelector('span')?.textContent || source.textContent;
      btn.onclick = () => source.click();
      body.append(btn);
    }
    if (body.children.length < 2) {
      const empty = document.createElement('p');
      empty.textContent = '尚无可用页面，打开插件中心即可恢复。';
      body.append(empty);
    }
    const manage = document.createElement('button');
    manage.className = 'btn small primary';
    manage.dataset.goto = 'settings';
    manage.dataset.settingsTarget = 'plugins';
    manage.textContent = '插件中心';
    body.append(manage);
    if (records.length) {
      const recent = document.createElement('h3');
      recent.textContent = '最近通知';
      body.append(recent);
      for (const record of records.slice(0, 3)) {
        const p = document.createElement('p');
        p.textContent = record.title;
        body.append(p);
      }
    }
  }

  async function refresh(settings = false) {
    const token = ++revision;
    refresh.redraw ||= settings;
    const list = await request({ type: 'list' });
    if (token !== revision) return;
    plugins = list;
    settings = refresh.redraw;
    refresh.redraw = false;
    if (settings) {
      navigation();
      const input = document.querySelector('dialog[open] [data-global-search-input]');
      if (input) renderGlobalSearch(input.value);
    }
    views()?.shellChanged(settings);
  }

  async function configure(pluginId, action, value, clear, keyName) {
    const updated = await request({ type: 'configure', pluginId, action, value, clear, key: keyName });
    if (action === 'config') window.communityPage?.event(pluginId, 'config.changed', updated.config);
    if (action === 'revoke') window.communityPage?.event(pluginId, 'grant.revoked', { request: value });
    if (!updated.enabled) {
      for (const item of updated.pages) badges.delete(key(pluginId, item.id));
      window.communityPage?.disabled(pluginId);
    }
    await refresh(true);
    return updated;
  }

  async function open(id, target) {
    const plugin = find(id);
    const page = plugin?.pages.find((p) => p.id === target?.pageId);
    if (!plugin?.enabled || !page) { toast(plugin?.enabled ? '该页面已不可用' : '插件已停用'); return; }
    record(key(id, page.id));
    await window.communityPage.open(plugin, page, false, target.recordId);
    navigation();
  }

  const api = {
    request, find, open, configure, refresh, startPage,
    list: () => plugins,
    jobs: () => plugins.filter((p) => p.enabled).flatMap((p) => p.jobs.map((job) => ({
      id: job.id, pluginId: p.id, label: p.name + ' · ' + job.label, kind: 'community', job, at: job.at,
    }))),
    notifications: () => plugins.flatMap((plugin) => plugin.notifications),
    setBadge(pluginId, pageId, badge) { badges.set(key(pluginId, pageId), badge); navigation(); },
    async markRead(id) {
      for (const p of plugins) {
        if (id && !p.notifications.some((n) => n.id === id)) continue;
        await request({ type: 'markRead', pluginId: p.id, id });
      }
      await refresh();
    },
    cancelSearch() { void request({ type: 'cancelSearch' }).catch(() => {}); },
    async search(query, emit, timeout) {
      await Promise.all(plugins.filter((p) => p.enabled && p.search).map(async (p) => {
        try {
          const items = await request({ type: 'search', pluginId: p.id, query, timeout });
          if (!find(p.id)?.enabled || !find(p.id).search) return;
          emit(items.map(({ target, title, subtitle }) => ({ type: p.name, title, meta: subtitle, page: 'community',
            live: { kind: 'community', pluginId: p.id, target } })));
        } catch { /* 超时或已停用来源不影响其余结果 */ }
      }));
    },
  };
  window.communityShell = api;
  document.addEventListener('click', async (event) => {
    const trigger = event.target.closest('[data-community-open], [data-community-command], [data-community-demo]');
    if (!trigger) return;
    try {
      if (trigger.dataset.communityOpen) {
        const [id, pageId] = trigger.dataset.communityOpen.split('/');
        await open(id, { pageId });
      } else if (trigger.hasAttribute('data-community-demo')) {
        const plugin = await configure('focus-counter', 'enable');
        await open(plugin.id, { pageId: plugin.pages[0].id });
      } else {
        const { communityCommand: action, pluginId } = trigger.dataset;
        if (action === 'install' || action === 'rollback') {
          trigger.disabled = true;
          try {
            const result = await bridge.installFromStore(pluginId, action === 'rollback');
            await refresh(true);
            await views().refreshStore();
            toast(result.restart ? '已验证官方后台，重启后生效' : result.rollback ? '已回退，授权已失效' : '插件安装成功');
          } finally { trigger.disabled = false; }
        } else if (action === 'details') {
          views().showCommunityDetails(await request({ type: 'details', pluginId }));
        } else if (action === 'config') {
          const keyName = trigger.dataset.key;
          await configure(pluginId, action, !find(pluginId).config[keyName], false, keyName);
        } else if (action === 'revoke') {
          await configure(pluginId, action, trigger.dataset.request);
          views().showCommunityDetails(await request({ type: 'details', pluginId }));
        } else if (action === 'clear') {
          if (await views().confirmCommunityClear(find(pluginId).name)) await configure(pluginId, action);
        } else if (action === 'uninstall') {
          const plugin = find(pluginId);
          const choice = await views().confirmCommunityRemoval(plugin?.name || pluginId, plugin);
          if (choice === null) return;
          const updated = await configure(pluginId, action, false, choice);
          views().invalidateStore();
          if (plugin?.local) toast(choice ? `已卸载「${plugin.name}」并清除数据` : `已卸载「${plugin.name}」，数据已保留，可重新导入继续使用`);
        } else await configure(pluginId, action, !find(pluginId)?.search);
      }
    } catch (error) { toast(error.message); }
  });
  const trail = [];
  const saved = [];
  const focused = new WeakMap();
  const controlSelector = 'input,button,textarea,select,a,[tabindex]';
  document.addEventListener('focusin', ({ target }) => {
    const page = target.closest('.doc-page');
    if (page && !target.closest('.app-nav,.app-topbar,[data-goto]')) focused.set(page, target);
  });
  function capture() {
    const id = trail[pos];
    const page = document.getElementById('page-' + id);
    if (!page?.classList.contains('active')) return;
    const focus = focused.get(page);
    const scroll = [...page.querySelectorAll('*')].flatMap(node => {
      if (!node.scrollTop && !node.scrollLeft || !node.classList.length) return [];
      const selector = '.' + [...node.classList].map(CSS.escape).join('.');
      return [[selector, [...page.querySelectorAll(selector)].indexOf(node), node.scrollLeft, node.scrollTop]];
    });
    const fields = [...page.querySelectorAll(controlSelector)];
    const index = fields.indexOf(focus);
    saved[pos] = { scroll, index, tag: focus?.tagName, top: window.scrollY,
      selection: focus?.selectionStart, filters: window.routeState?.save(id),
      journal: id === 'daily' ? window.workbenchLiveTodos?.selected() : null };
  }
  async function restore(id, snapshot) {
    if (!snapshot) return;
    const page = document.getElementById('page-' + id);
    if (!page) return;
    await window.routeState?.restore(id, snapshot.filters);
    if (snapshot.journal) window.workbenchLiveTodos?.restore(snapshot.journal);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!page.classList.contains('active')) return;
    const field = page.querySelectorAll(controlSelector)[snapshot.index];
    if (field && field.tagName === snapshot.tag && !field.closest('[hidden]')) {
      field.focus({ preventScroll:true });
      if (snapshot.selection != null && field.selectionStart != null) field.setSelectionRange(snapshot.selection, snapshot.selection);
    }
    for (const [selector,n,x,y] of snapshot.scroll) page.querySelectorAll(selector)[n]?.scrollTo(x,y);
    window.scrollTo(0, snapshot.top);
  }
  let pos = -1;
  let restoring = false;
  function nextIndex(step) {
    for (let i = pos + step; trail[i]; i += step) {
      const [id, page] = trail[i].split('/');
      if (page) {
        if (find(id)?.enabled) return i;
        continue;
      }
      const target = id === 'calendar' ? 'timeline' : id;
      const nav = [...document.querySelectorAll('.doc-page.active [data-goto]')].find(el => el.dataset.goto === target);
      if (document.getElementById('page-' + id) && !nav?.hidden) return i;
    }
    return -1;
  }

  function paintHistory() {
    const header = document.querySelector('.doc-page.active .app-topbar');
    if (!header) return;
    let controls = header.querySelector('.host-history');
    if (!controls) {
      controls = document.createElement('nav');
      controls.className = 'host-history';
      controls.setAttribute('aria-label', '访问历史');
      header.prepend(controls);
      for (const step of [-1, 1]) {
        const button = document.createElement('button');
        button.className = 'top-icon';
        button.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12H4m7-7-7 7 7 7"/></svg>';
        if (step > 0) button.firstChild.style.transform = 'rotate(180deg)';
        button.setAttribute('aria-label', step < 0 ? '后退' : '前进');
        button.onclick = () => void travel(step);
        controls.append(button);
      }
    }
    [...controls.children].forEach((button, n) => {
      const route = trail[nextIndex(n ? 1 : -1)];
      button.disabled = restoring || !route;
      button.title = button.getAttribute('aria-label') + (route ? ' · ' + (titles[route] || route) : '');
    });
  }

  async function travel(step) {
    const idx = nextIndex(step);
    if (idx < 0 || restoring || document.querySelector('dialog[open]')) return;
    const [id, pageId] = trail[idx].split('/');
    capture();
    restoring = true;
    try {
      if (pageId) await open(id, { pageId });
      else go(id);
      pos = idx;
      if (!pageId) await restore(id, saved[pos]);
    } finally {
      restoring = false;
      paintHistory();
    }
  }

  function record(route) {
    queueMicrotask(paintHistory);
    if (restoring || route === trail[pos]) return;
    capture();
    saved.splice(pos + 1);
    trail.splice(++pos, Infinity, route);
    if (trail.length > 100) { trail.shift(); saved.shift(); pos--; }
  }
  record(document.querySelector('.doc-page.active')?.id.slice(5) || 'today');
  window.addEventListener('workbench:navigate', ({ detail }) => { if (detail !== 'community') record(detail); });
  bridge.onCommunityShortcut(async (key) => {
    if (key === 'k') { openGlobalSearch(); return; }
    if (key === ',') { go('settings'); return; }
    if (/^[1-9]$/.test(key)) {
      const buttons = [...document.querySelectorAll('.doc-page.active .app-nav button')].filter(b => !b.hidden && b.getClientRects().length);
      buttons[Number(key) - 1]?.click();
      return;
    }
    if (key === 'arrowleft' || key === 'arrowright') await travel(key === 'arrowleft' ? -1 : 1);
  });
  bridge.onCommunityInvalidated(id => {
    window.communityPage?.disabled(id);
    void refresh(true);
  });
  bridge.onStoreApproval(async message => {
    let allow = false;
    try { allow = await views().confirmInstall(message); }
    finally { void bridge.approveInstall(message.token, allow).catch(error => toast(error.message)); }
  });
  bridge.onCommunityChanged(() => { void refresh().catch(() => {}); });
  void refresh(true).catch(() => toast('插件中心数据暂时不可用'));
})();
