/*
 * 落盘层：把原型里「只放内存」的状态接到主进程存储。
 *
 * 覆盖原型《定稿契约与实施切片》第二节列出的五项本地状态：
 *   ui_prefs          主题与密度
 *   profile           头像与昵称
 *   notification_read 通知已读
 *   todo_order        事项顺序（含标题、子行动与完成状态）
 *   journal           手账便签与当前日期
 *
 * 做法是「先还原、再监听」：启动时同步读出主进程快照并回填，随后用 MutationObserver
 * 观察两个动态区域，任何改动防抖后整体写回。这样不需要改写原型的任何渲染逻辑。
 */
(function () {
  const bridge = window.workbench;
  if (!bridge) return;

  const initial = bridge.initial || {};
  const prefs = {
    theme: initial.ui_prefs && initial.ui_prefs.theme,
    density: initial.ui_prefs && initial.ui_prefs.density,
    zoom: initial.ui_prefs && initial.ui_prefs.zoom
  };
  let ready = false;
  let restoring = false;
  let timer = null;

  const todoRegion = () => document.querySelector('#page-todos .app-content');
  const journalWall = () => document.querySelector('#page-daily .journal-grid');

  // 主进程已提供写入桥（workbench.write）时，任务与手账以本地数据库为准：
  // 不再还原、也不再保存这两个区域的 HTML 快照，避免和真实数据互相覆盖。
  const dbBacked = typeof bridge.write === 'function';

  function save(key, value) {
    if (!ready) return Promise.resolve(false);
    return Promise.resolve(bridge.save(key, value)).then(() => true).catch(error => {
      console.error('[persist] 写入失败', key, error);
      // 头像等写入失败要让用户知道，不能只在控制台报错、界面却显示成功。
      if (typeof window.toast === 'function') window.toast(`本地保存失败：${error.message || error}`, true);
      return false;
    });
  }

  function applyDensity(mode) {
    document.querySelectorAll('.client-frame').forEach(frame => {
      frame.classList.toggle('compact', mode === 'compact');
    });
    document.querySelectorAll('[data-density]').forEach(button => {
      button.classList.toggle('active', button.dataset.density === mode);
    });
    document.querySelectorAll('[data-density-select]').forEach(select => {
      select.value = mode;
    });
  }

  /* ---------- 还原 ---------- */

  function restorePrefs() {
    const prefs = initial.ui_prefs;
    if (!prefs) return;
    if (prefs.theme === 'dark' || prefs.theme === 'light') setTheme(prefs.theme, false);
    if (prefs.density === 'compact' || prefs.density === 'comfortable') applyDensity(prefs.density);
    // 主进程已经按 ui_prefs.zoom 调过缩放，这里只把设置页的选中态补齐
    const zoom = Number(prefs.zoom);
    if (Number.isFinite(zoom) && zoom > 0) {
      document.querySelectorAll('[data-text-scale]').forEach(button => {
        button.classList.toggle('active', Number(button.dataset.textScale) === Math.round(zoom * 100));
      });
    }
  }

  function restoreProfile() {
    const profile = initial.profile;
    if (!profile || typeof profile !== 'object') return;
    if (typeof profile.nickname === 'string' && profile.nickname) profileState.nickname = profile.nickname;
    if (typeof profile.avatarText === 'string' && profile.avatarText) profileState.avatarText = profile.avatarText;
    profileState.avatarImage = typeof profile.avatarImage === 'string' ? profile.avatarImage : '';
    applyProfile();
  }

  function restoreNotifications() {
    const record = initial.notification_read;
    if (!record || !Array.isArray(record.ids)) return;
    notificationItems.forEach(item => {
      if (record.ids.includes(item.id)) item.read = true;
    });
    updateNotificationIndicators();
  }

  function restoreTodos() {
    const snapshot = initial.todo_order;
    const region = todoRegion();
    if (dbBacked || !snapshot || typeof snapshot.html !== 'string' || !region) return;
    region.innerHTML = snapshot.html;
    region.querySelectorAll('.stack[data-priority-group] > .card').forEach(prepareTodoCard);
    let max = todoSequence;
    region.querySelectorAll('[data-todo-id]').forEach(card => {
      const n = Number(String(card.dataset.todoId).replace('todo-', ''));
      if (Number.isFinite(n) && n > max) max = n;
    });
    todoSequence = max;
  }

  function restoreJournal() {
    const snapshot = initial.journal;
    const wall = journalWall();
    if (dbBacked || !snapshot || typeof snapshot.current !== 'string' || !wall) return;
    Object.keys(journalWalls).forEach(key => delete journalWalls[key]);
    Object.assign(journalWalls, snapshot.walls || {});
    if (Number.isFinite(Number(snapshot.day))) journalDay = Number(snapshot.day);
    wall.innerHTML = snapshot.current;
    document.querySelectorAll('#page-daily [data-heat-day]').forEach(button => {
      button.classList.toggle('selected', Number(button.dataset.heatDay) === journalDay);
    });
    updateJournalMeta();
  }

  /* ---------- 写回 ---------- */

  function busy() {
    if (restoring || !ready) return true;
    if (todoDrag) return true;
    return Boolean(document.querySelector('.inline-edit, .note-edit'));
  }

  function flush() {
    timer = null;
    if (busy()) {
      schedule();
      return;
    }
    if (dbBacked) return;
    const region = todoRegion();
    if (region) save('todo_order', { html: region.innerHTML });
    const wall = journalWall();
    if (wall) {
      const walls = {};
      Object.keys(journalWalls).forEach(key => {
        walls[key] = journalWalls[key];
      });
      save('journal', { day: journalDay, walls, current: wall.innerHTML });
    }
  }

  function schedule() {
    if (restoring || !ready) return;
    clearTimeout(timer);
    timer = setTimeout(flush, 220);
  }

  function watch(node) {
    if (!node) return;
    new MutationObserver(schedule).observe(node, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    });
  }

  function hook(name, after) {
    const original = window[name];
    if (typeof original !== 'function') return;
    window[name] = function (...args) {
      const result = original.apply(this, args);
      after(...args);
      return result;
    };
  }

  restoring = true;
  restorePrefs();
  restoreProfile();
  restoreNotifications();
  restoreTodos();
  restoreJournal();
  restoring = false;
  ready = true;

  if (!dbBacked) {
    watch(todoRegion());
    watch(journalWall());
  }

  hook('setTheme', mode => {
    prefs.theme = mode;
    save('ui_prefs', { ...prefs });
  });
  hook('setDensity', mode => {
    prefs.density = mode;
    save('ui_prefs', { ...prefs });
  });
  hook('setZoomLevel', pct => {
    prefs.zoom = Math.round(Number(pct) || 100) / 100;
    save('ui_prefs', { ...prefs });
  });
  // 头像与昵称由编辑弹窗显式调用并等待结果：只有真正写入磁盘才提示保存成功。
  window.persistProfile = () => save('profile', {
    nickname: profileState.nickname,
    avatarText: profileState.avatarText,
    avatarImage: profileState.avatarImage
  });
  hook('toggleNotification', () => save('notification_read', {
    ids: notificationItems.filter(item => item.read).map(item => item.id)
  }));

  window.addEventListener('pagehide', () => {
    if (timer) {
      clearTimeout(timer);
      flush();
    }
  });
})();
