import { lstat, readdir, readFile, appendFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createStateStore } from '../shared/state-store.js';
import { companyProvider } from './plugin-exports.js';
import { openPluginLedger } from './plugin-ledger.js';
import { verifiedRelease } from './store-catalog.js';
import { verifyBlocks } from './plugin-trust.js';
import { verifyInstalled } from './plugin-store.js';
import { validateManifest, validId, officialIds } from './contract.js';
import { validatePreferencePatch } from './preferences.js';

export async function createHost({ dataDir, pluginsDir, userPluginsDir = null, pluginIds = null, services = {}, onNotification = () => {} }) {
  const store = await createStateStore(dataDir);
  const entries = [];
  let ledger;
  let ledgerError = '';
  let blocks = [];
  const reason = entry => blocks.find(row => row.id === entry.id && (!row.sha256 || row.sha256 === entry.release?.sha256))?.reason;
  const roots = [{ dir: pluginsDir, origin: 'builtin' }];
  if (userPluginsDir && path.resolve(userPluginsDir) !== path.resolve(pluginsDir)) roots.push({ dir: userPluginsDir, origin: 'user' });
  const listeners = new Set();
  const subscriptions = new Map();
  const timers = new Set();
  const logs = [];
  const events = [];
  const pendingEvents = new Set();
  let eventSequence = 0;
  let queue = Promise.resolve();
  let closed = false;
  let logQueue = Promise.resolve();
  function log(level, message, pluginId = null) {
    const row = { at: new Date().toISOString(), level, message: String(message), pluginId };
    logs.push(row);
    if (logs.length > 100) logs.shift();
    logQueue = logQueue.then(() => appendFile(path.join(dataDir, 'client.log'), JSON.stringify(row) + '\n', 'utf8')).catch(() => {});
  }
  function changed() { for (const fn of listeners) { try { fn(); } catch (e) { log('error', e.message); } } }
  function serial(fn) {
    if (closed) return Promise.reject(new Error('客户端已关闭'));
    const work = queue.then(fn);
    queue = work.catch(() => {});
    return work;
  }
  function emit(type, payload) {
    events.push({ sequence: ++eventSequence, type, payload: structuredClone(payload), at: new Date().toISOString() });
    if (events.length > 100) events.shift();
    for (const fn of subscriptions.get(type) || []) {
      try {
        const work = Promise.resolve(fn(structuredClone(payload))).catch((e) => log('error', e.message));
        pendingEvents.add(work); work.finally(() => pendingEvents.delete(work));
      }
      catch (e) { log('error', e.message); }
    }
  }
  async function settleEvents() {
    for (let cycle = 0; pendingEvents.size && cycle < 20; cycle++) await Promise.all([...pendingEvents]);
  }
  async function deactivate(entry) {
    entry.stopping = true;
    await Promise.allSettled([...(entry.inFlight || [])]);
    try { await entry.instance?.stop?.(); } catch (e) { log('error', e.message, entry.id); }
    entry.active = false;
    for (const cleanup of entry.resources || []) { try { cleanup(); } catch (e) { log('error', e.message, entry.id); } }
    entry.resources = [];
    try { await entry.instance?.dispose?.(); } catch (e) { log('error', e.message, entry.id); }
    entry.instance = null;
    entry.status = 'disabled';
  }
  async function activate(entry) {
    if (reason(entry)) throw new Error('已封禁，' + reason(entry));
    if (entry.origin !== 'builtin') throw new Error('此版本不启用用户目录插件');
    entry.resources = [];
    entry.active = true;
    entry.stopping = false;
    entry.epoch = randomUUID();
    entry.inFlight = new Set();
    const epoch = entry.epoch;
    const owner = entry;
    const ctx = {
      services,
      invalidate: () => { if (owner.active) changed(); },
      collect(topic) {
        return entries.filter((entry) => entry.active && typeof entry.instance?.providers?.[topic] === 'function')
          .flatMap((entry) => {
            try { return structuredClone(entry.instance.providers[topic]()); }
            catch (error) { log('error', error.message, entry.id); return []; }
          });
      },
      read: () => structuredClone(store.peek().plugins[owner.id]?.data),
      // 只读引用：任务面板只要计数，不需要为一份一万四千条的库再复制一次。
      peek: () => store.peek().plugins[owner.id]?.data,
      config: () => structuredClone(store.peek().plugins[owner.id]?.config || {}),
      async initialize(defaults) {
        if (store.peek().plugins[owner.id]?.data !== undefined) return;
        await store.transaction((s) => { s.plugins[owner.id].data = structuredClone(defaults); });
      },
      async mutate(mutator) {
        if (!owner.active || epoch !== entry.epoch) throw new Error('插件未启用');
        const events = [], notifications = [];
        const result = await store.transaction((s) => {
          if (!owner.active || epoch !== entry.epoch) throw new Error('插件未启用');
          return mutator(s.plugins[owner.id].data, {
          emit: (type, payload) => events.push({ type, payload: structuredClone(payload) }),
          notify: (title, body, target) => {
            // 同一条业务事实在短时间内被重复重算时，不重复占用通知历史与系统横幅。
            const now = Date.now();
            const duplicate = (s.notifications || []).find((row) => row.pluginId === owner.id
              && row.title === String(title)
              && row.body === String(body || '')
              && row.target?.pageId === target?.pageId
              && row.target?.recordId === target?.recordId
              && Math.abs(now - Date.parse(row.at)) < 10 * 60 * 1000);
            if (duplicate) return;
            const row = { id: randomUUID(), at: new Date().toISOString(), pluginId: owner.id, title, body, target, read: false };
            s.notifications.unshift(row);
            s.notifications = s.notifications.slice(0, 500);
            notifications.push(row);
          },
          });
        });
        for (const event of events) emit(event.type, event.payload);
        for (const notification of notifications) {
          const preferences = store.peek().preferences;
          if (!preferences.nativeNotifications) continue;
          try { Promise.resolve(onNotification(notification, preferences)).catch((e) => log('error', e.message)); } catch (e) { log('error', e.message); }
        }
        changed();
        return result;
      },
      on(type, handler) {
        if (!subscriptions.has(type)) subscriptions.set(type, new Set());
        const wrapped = (payload) => owner.active && handler(payload);
        subscriptions.get(type).add(wrapped);
        const cleanup = () => subscriptions.get(type)?.delete(wrapped);
        owner.resources.push(cleanup);
        return cleanup;
      },
      every(ms, handler) {
        if (!Number.isFinite(ms) || ms < 1000) throw new Error('定时周期不能低于 1 秒');
        const timer = setInterval(() => {
          if (!owner.active) return;
          try { Promise.resolve(handler()).catch((e) => log('error', e.message, owner.id)); }
          catch (e) { log('error', e.message, owner.id); }
        }, ms);
        timer.unref?.(); timers.add(timer);
        const cleanup = () => { clearInterval(timer); timers.delete(timer); };
        owner.resources.push(cleanup);
        return cleanup;
      },
      log: (message) => log('info', message, owner.id),
    };
    try {
      if (entry.release) {
        verifiedRelease(ledger, entry.release);
        await verifyInstalled(entry.directory, entry.release);
      }
      const module = await import(pathToFileURL(path.join(entry.directory, entry.manifest.runtime)).href);
      if (typeof module.createPlugin !== 'function') throw new Error('插件缺少 createPlugin 入口');
      entry.instance = await module.createPlugin(ctx);
      if (typeof entry.instance?.snapshot !== 'function' || entry.manifest.commands.some((c) => typeof entry.instance?.commands?.[c] !== 'function')) throw new Error('插件运行时与命令声明不一致');
      await entry.instance.snapshot();
      entry.status = 'enabled'; entry.error = null;
      log('info', '插件已启用', entry.id);
    } catch (error) {
      await deactivate(entry); entry.status = 'error'; entry.error = error.message;
      log('error', error.message, entry.id);
    }
  }
  function disableLedger() {
    ledger?.close();
    ledger = null;
    ledgerError = '插件授权账本不可用，已暂停用户插件管理。内置插件仍可使用，请先保留原数据库。';
    log('error', ledgerError);
  }
  async function discoverEntries() {
    const found = [];
    for (const root of roots) {
      const folders = await readdir(root.dir, { withFileTypes: true }).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
      for (const folder of folders.filter((f) => f.isDirectory() && !f.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
        const directory = path.join(root.dir, folder.name);
        try {
          if (root.origin === 'user' && (!validId(folder.name) || officialIds.includes(folder.name))) {
            log('warn', '未加载保留或无效的用户插件目录', folder.name);
            continue;
          }
          const manifest = validateManifest(JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')), directory);
          if (root.origin === 'user' && manifest.id !== folder.name) throw new Error('插件 ID 与目录不同');
          if (pluginIds && !pluginIds.includes(manifest.id)) continue;
          if (found.some((entry) => entry.id === manifest.id)) {
            // 用户目录里的插件与内置插件同 ID 时以内置为准，避免下载包顶掉核心能力。
            if (root.origin === 'user') { log('warn', '插件 ID 与内置插件重复，已跳过', manifest.id); continue; }
            throw new Error('插件 ID 重复');
          }
          found.push({ id: manifest.id, manifest, directory, origin: root.origin, removable: root.origin === 'user', status: 'disabled', error: null, resources: [] });
        } catch (error) {
          found.push({ id: `invalid-${root.origin}-${folder.name}`, directory, origin: root.origin, manifest: { name: folder.name, pages: [], commands: [], config: {} }, status: 'error', error: error.message, invalid: true });
        }
      }
    }
    // 社区包由隔离容器加载，主进程只会导入经过官方签名与本机登记双重校验的后台。
    let installed = [];
    try { installed = ledger?.installed() || []; }
    catch { disableLedger(); }
    for (const item of installed) {
      const existing = found.find((e) => e.id === item.id);
      if (item.publisherId !== 'official') {
        try { verifiedRelease(ledger, item); await verifyInstalled(path.join(userPluginsDir, '.versions', item.id, item.treeHash), item); continue; }
        catch { /* 未通过复验的条目保留在隔离列表 */ }
      }
      const directory = path.join(userPluginsDir, '.versions', item.id, item.treeHash);
      const entry = existing || { id: item.id, directory, origin: 'user', removable: true, managed: true,
        manifest: { name: item.id, pages: [], commands: [], config: {} }, status: 'disabled', resources: [] };
      if (!existing) found.push(entry);
      try {
        const manifest = await verifyInstalled(directory, item);
        verifiedRelease(ledger, item);
        if (existing?.origin !== 'builtin' || item.publisherId !== 'official') throw new Error('不是可启用的官方后台');
        verifyCompatibility(entry, manifest);
        if (!ledger.cached('blocked') || blocks.some(row => row.id === item.id && row.sha256 === item.sha256)) {
          throw new Error('无法确认该版本可用，继续使用预装版本');
        }
        entry.baseline = { directory: entry.directory, manifest: entry.manifest };
        Object.assign(entry, { directory, manifest, release: item });
      } catch (error) {
        entry.verificationError = error.message;
      }
    }
    return found;
  }

  function verifyCompatibility(entry, manifest) {
    const base = entry.baseline?.manifest || entry.manifest;
    if (base.commands.some(name => !manifest.commands.includes(name)) ||
        base.pages.some(page => !manifest.pages.some(next => next.id === page.id)) ||
        (base.dataVersion ?? 1) !== (manifest.dataVersion ?? 1)) throw new Error('后台与当前界面或数据版本不兼容');
  }
  function restoreBaseline(entry) {
    if (!entry.baseline) return;
    Object.assign(entry, entry.baseline);
    delete entry.baseline;
    delete entry.release;
  }

  async function ensurePluginState(entry) {
    let settings = store.read().plugins[entry.id];
    if (!settings) {
      await store.transaction((s) => {
        s.plugins[entry.id] = { enabled: true, config: Object.fromEntries(Object.entries(entry.manifest.config).map(([key, item]) => [key, item.default])) };
      });
      settings = store.read().plugins[entry.id];
    }
    return settings;
  }

  async function activateDiscovered(list) {
    for (const entry of list.filter((row) => !row.invalid && row.origin === 'builtin')) {
      const settings = await ensurePluginState(entry);
      if (settings?.enabled && !settings.uninstalled && !reason(entry)) {
        await activate(entry);
        if (!entry.active && entry.release) {
          entry.verificationError = entry.error;
          restoreBaseline(entry);
          await activate(entry);
        }
      }
    }
    for (const entry of list.filter((row) => row.active)) {
      try { await entry.instance.ready?.(); } catch (error) { log('error', error.message, entry.id); }
    }
  }

  try {
    if (userPluginsDir) {
      try {
        ledger = openPluginLedger(dataDir);
        const cached = ledger.cached('blocked');
        if (cached) blocks = verifyBlocks(cached).blocked;
      }
      catch { disableLedger(); }
    }
    entries.push(...await discoverEntries());
    await activateDiscovered(entries);
    await settleEvents();
  } catch (error) { ledger?.close(); await store.close(); throw error; }
  const find = (id) => {
    const entry = entries.find((e) => e.id === id && !e.invalid);
    if (!entry) throw new Error('插件不存在或契约无效');
    return entry;
  };
  return {
    async checkOfficial(item, directory, manifest) {
      const entry = find(item.id);
      if (entry.origin !== 'builtin' || item.publisherId !== 'official') throw new Error('未登记官方身份');
      verifyCompatibility(entry, manifest);
      await verifyInstalled(directory, item);
      const module = await import(pathToFileURL(path.join(directory, manifest.runtime)).href);
      const state = store.read().plugins[item.id];
      const probe = await module.createPlugin({ services: {}, collect: () => [], invalidate() {}, log() {}, on() {}, every() {},
        config: () => structuredClone(state.config), read: () => structuredClone(state.data), peek: () => state.data,
        initialize(defaults) { state.data ??= structuredClone(defaults); },
        mutate(fn) { return fn(state.data, { emit() {}, notify() {} }); } });
      try {
        if (manifest.commands.some(c => typeof probe.commands?.[c] !== 'function')) throw new Error('后台命令不完整');
        await probe.snapshot();
      } finally { await probe.stop?.(); await probe.dispose?.(); }
    },
    applyBlocks(next) {
      return serial(async () => {
        blocks = next;
        for (const entry of entries.filter(e => e.origin === 'builtin')) {
          if (!reason(entry)) continue;
          if (entry.active) await deactivate(entry);
          restoreBaseline(entry);
          await store.transaction(s => { s.plugins[entry.id].enabled = false; });
        }
        changed();
      });
    },
    get pluginLedger() { return ledger; },
    companyProvider() { return companyProvider(entries.find(e => e.id === 'mail-workflow' && !e.stopping)); },
    revokeApproval(id, request) {
      return serial(() => {
        find(id);
        if (typeof request !== 'string' || !ledger?.revoke(id, request)) throw new Error('授权已失效');
        changed();
      });
    },
    resetApprovals: () => serial(() => {
      if (ledgerError) throw new Error(ledgerError);
      ledger?.revokeAll();
    }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot({ view } = {}) {
      return serial(async () => {
        await settleEvents();
        const state = store.peek();
        const plugins = [];
        for (const entry of entries) {
          let data = null;
          if (entry.status === 'enabled') {
            try {
              // shell：渲染层只需要壳层会用到的那一小份数据。校招库这类上万行的业务表
              // 由页面按需分页读取，不能跟着每次快照跨进程传一遍。
              data = view === 'shell' && typeof entry.instance.shellSnapshot === 'function'
                ? await entry.instance.shellSnapshot()
                : view === 'renderer' && typeof entry.instance.rendererSnapshot === 'function'
                  ? await entry.instance.rendererSnapshot() : await entry.instance.snapshot();
            }
            catch (error) { log('error', error.message, entry.id); await deactivate(entry); entry.status = 'error'; entry.error = error.message; }
          }
          plugins.push({ id: entry.id, name: entry.manifest.name, version: entry.manifest.version || '',
            status: entry.status, error: entry.error, invalid: !!entry.invalid, pages: entry.manifest.pages,
            origin: entry.origin, removable: !!entry.removable,
            uninstalled: !!state.plugins[entry.id]?.uninstalled,
            apiVersion: entry.manifest.apiVersion, quarantined: entry.origin === 'user',
            blocked: reason(entry), approvals: ledger?.list(entry.id) || [], verificationError: entry.verificationError, pendingVersion: entry.pendingVersion,
            configSchema: entry.manifest.config, config: entry.origin === 'user' ? {} : state.plugins[entry.id]?.config || {},
            backgroundUi: !!entry.manifest.backgroundUi,
            uiUrl: entry.invalid || entry.origin === 'user' || !entry.manifest.ui ? null : pathToFileURL(path.join(entry.directory, entry.manifest.ui)).href, data });
        }
        return { plugins, events: [...events], preferences: { completionToasts: true, ...state.preferences }, notifications: [...state.notifications], logs: [...logs], recoveryNotice: store.recoveryNotice, ledgerError, dataDir };
      });
    },
    async invoke(id, command, payload = {}) {
      if (closed) throw new Error('客户端已关闭');
      const entry = find(id);
      if (entry.status !== 'enabled' || entry.stopping || !entry.active) throw new Error('插件未启用');
      if (!entry.manifest.commands.includes(command)) throw new Error('命令未登记');
      // 不占用生命周期队列。各插件的落盘仍由 store.transaction 串行提交。
      const current = entry.instance;
      const running = Promise.resolve().then(() => current.commands[command](structuredClone(payload)));
      entry.inFlight.add(running);
      try {
        const result = await running;
        await settleEvents();
        return result;
      } catch (error) { log('error', command + ': ' + error.message, id); throw error; }
      finally { entry.inFlight.delete(running); }
    },
    setEnabled(id, enabled) {
      return serial(async () => {
        if (typeof enabled !== 'boolean') throw new Error('插件开关无效');
        const entry = find(id);
        if (entry.origin !== 'builtin') throw new Error('此版本不启用用户目录插件');
        if (enabled && reason(entry)) throw new Error('已封禁，' + reason(entry));
        if (store.peek().plugins[id]?.uninstalled) throw new Error('请先重新安装插件');
        await store.transaction((s) => { s.plugins[id].enabled = enabled; });
        if (!enabled) await deactivate(entry);
        else if (entry.status !== 'enabled') await activate(entry);
        emit('plugins.changed', { id, enabled });
        for (const current of entries.filter((item) => item.active)) await current.instance.ready?.();
        await settleEvents();
        changed();
      });
    },
    uninstall(id, { deleteData = false } = {}) {
      return serial(async () => {
        if (typeof deleteData !== 'boolean') throw new Error('卸载选项无效');
        const entry = find(id);
        if (ledgerError && entry.origin === 'user') throw new Error(ledgerError);
        await deactivate(entry);
        await store.transaction((s) => {
          const plugin = s.plugins[id] ??= { config: {} };
          plugin.enabled = false;
          plugin.uninstalled = true;
          // 插件代码随客户端安装包提供，不在运行时删除；这里移除的是本机状态与可选业务配置。
          if (deleteData) {
            plugin.config = Object.fromEntries(Object.entries(entry.manifest.config).map(([key, item]) => [key, item.default]));
            delete plugin.data;
          }
        });
        const managed = ledger?.current(id);
        if (managed && userPluginsDir && validId(id)) {
          const versions = path.join(userPluginsDir, '.versions');
          const parent = await lstat(versions).catch((error) => { if (error.code !== 'ENOENT') throw error; });
          if (parent?.isSymbolicLink()) throw new Error('插件版本目录异常，已停止删除');
          if (parent) await rm(path.join(versions, id), { recursive: true, force: true });
        }
        ledger?.uninstall(id);
        restoreBaseline(entry);
        delete entry.pendingVersion;
        delete entry.verificationError;
        if (entry.removable) {
          // 商店插件是真正安装进来的代码；卸载必须删除目录，才能释放空间并在商店里显示为未安装。
          try { if (!entry.managed) await rm(entry.directory, { recursive: true, force: true }); }
          catch (error) { log('error', `删除插件目录失败：${error.message}`, id); throw new Error(`插件状态已关闭，但代码目录删除失败：${error.message}`); }
          const index = entries.indexOf(entry);
          if (index >= 0) entries.splice(index, 1);
        }
        log('warn', deleteData ? '插件已卸载，并清除了本机插件状态' : '插件已卸载，历史数据保留', id);
        emit('plugins.changed', { id, enabled: false, uninstalled: true });
        changed();
      });
    },
    reinstall(id) {
      return serial(async () => {
        const entry = entries.find((row) => row.id === id && !row.invalid);
        if (!entry) throw new Error('插件代码已不在本机，请从插件商店重新安装');
        if (entry.origin !== 'builtin') throw new Error('此版本不启用用户目录插件');
        if (entry.status !== 'enabled') await activate(entry);
        if (!entry.active) throw new Error(entry.error || '重装失败');
        await store.transaction((s) => {
          const plugin = s.plugins[id];
          plugin.enabled = true;
          plugin.uninstalled = false;
          if (!plugin.config) plugin.config = Object.fromEntries(Object.entries(entry.manifest.config).map(([key, item]) => [key, item.default]));
        });
        log('info', '插件已重新安装并启用', id);
        emit('plugins.changed', { id, enabled: true, uninstalled: false });
        changed();
      });
    },
    reloadPlugins() {
      return serial(async () => {
        for (const entry of [...entries]) await deactivate(entry);
        entries.length = 0;
        entries.push(...await discoverEntries());
        await activateDiscovered(entries);
        emit('plugins.changed', { reload: true });
        await settleEvents();
        changed();
      });
    },
    setPluginConfig(id, patch) {
      return serial(async () => {
        const entry = find(id);
        if (entry.origin !== 'builtin') throw new Error('此版本不配置用户目录插件');
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.entries(patch).some(([key, value]) => !Object.hasOwn(entry.manifest.config, key) || typeof value !== 'boolean')) throw new Error('插件配置无效');
        await store.transaction((s) => { Object.assign(s.plugins[id].config, patch); });
        changed();
      });
    },
    setPreferences(patch) {
      return serial(async () => {
        validatePreferencePatch(patch);
        await store.transaction((s) => { Object.assign(s.preferences, patch); }); changed();
      });
    },
    markNotificationsRead(id, read = true) {
      return serial(async () => {
        if (id !== undefined && (typeof id !== 'string' || typeof read !== 'boolean')) throw new Error('通知状态无效');
        await store.transaction((s) => {
          if (id === undefined) for (const notification of s.notifications) notification.read = true;
          else {
            const notification = s.notifications.find((row) => row.id === id);
            if (!notification) throw new Error('通知已不存在');
            notification.read = read;
          }
        });
        changed();
      });
    },
    diagnostics: () => ({ timers: timers.size, subscriptions: [...subscriptions.values()].reduce((n, set) => n + set.size, 0) }),
    recordLog(level, message) { log(level, message); changed(); },
    exportState: () => serial(() => store.read()),
    async close() {
      if (closed) return;
      closed = true;
      await queue;
      for (const entry of entries) await deactivate(entry);
      await settleEvents();
      listeners.clear(); subscriptions.clear();
      log('info', '客户端正常关闭');
      await logQueue;
      ledger?.close();
      await store.close();
    },
  };
}
