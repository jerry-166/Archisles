import { lstat, rm } from 'node:fs/promises';
import { verifyInstalled } from '../core/plugin-store.js';
import { verifiedRelease } from '../core/store-catalog.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openCommunityStorage, checkMessage, fault } from '../core/community-storage.js';
import { createExportGateway } from '../core/plugin-exports.js';
import { createShellState, headerChange, providerItems, targetFor } from '../core/community-shell.js';
import { readCommunityBundle, resourceResponse } from '../core/community-resources.js';

const denied = () => fault('FORBIDDEN', '当前插件没有此权限');
const expired = () => fault('TIMEOUT', '插件请求已超时');
const stopped = () => fault('PLUGIN_CRASHED', '插件后台已停止');
const storageMethods = new Set(['storage.get', 'storage.set', 'storage.remove', 'storage.list']);
const exportsMethods = new Set(['data.read', 'command.invoke']);
const runtimeMethods = new Set([...exportsMethods, 'grants.list', 'storage.read', 'storage.mutate', 'log.write', 'notify.push', 'task.report']);
const failure = (error) => ({ ok: false, error: error?.code && /^[A-Z_]+$/.test(error.code) && !error.code.startsWith('ERR_')
  ? { code: error.code, message: error.message } : { code: 'BAD_REQUEST', message: '请求未完成' } });

function deadline(promise, ms = 10000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(expired()), ms);
  })]).finally(() => clearTimeout(timer));
}

async function respond(request, work) {
  try {
    checkMessage(request);
    const result = { ok: true, data: await deadline(Promise.resolve().then(work)) };
    checkMessage(result);
    return result;
  } catch (error) { return failure(error); }
}

function restrictSession(ses) {
  ses.setPermissionRequestHandler((_sender, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}

// 仅登记随包示例和通过签名索引、封禁清单、文件复验的社区版本。
export function createCommunity({ electron, host, root, dataDir, window, isMainDocument, pluginsDir, catalog }) {
  const { BrowserWindow, ipcMain, session } = electron;
  const bundled = readCommunityBundle(path.join(root, 'samples', 'focus-counter'), 'workbench-demo');
  const registry = new Map([[bundled.id, bundled]]);
  const ledger = host.pluginLedger;
  const provider = (id) => {
    if (id === 'mail-workflow') return host.companyProvider();
    const bundle = registry.get(id);
    if (!bundle?.item || !bundle.options?.enabled) return null;
    return { ...bundle.item, enabled: true, epoch: bundle.epoch, manifest: bundle.manifest,
      query: (command, payload, chain) => dispatch(bundle, command, payload, null, 10000, null, chain) };
  };
  const gateway = ledger && createExportGateway({ ledger, lookup: provider });
  const identity = (bundle) => ({ ...bundle.item, id: bundle.id, manifest: bundle.manifest,
    get enabled() { return registry.get(bundle.id) === bundle && bundle.options.enabled; } });
  const approvals = bundle => bundle.item ? ledger.list(bundle.id) : [];
  function allowed(bundle, method) {
    if (bundle.trial || !bundle.options.enabled || !bundle.manifest.permissions.includes(method)) return false;
    return !bundle.item ? bundle === bundled : ledger.authorize(identity(bundle), method, null, false);
  }
  function cross(bundle, method, params, chain) {
    if (!gateway) throw denied();
    return gateway(identity(bundle), method, params, chain);
  }
  async function checked(bundle, method, fn) {
    try { return await fn(); }
    catch (error) {
      if (error.code === 'FORBIDDEN' && !exportsMethods.has(method)) {
        const label = runtimeMethods.has(method) || bundle.manifest.permissions.includes(method) ? method : 'rpc';
        ledger?.audit(bundle.id, label, 'FORBIDDEN');
      }
      throw error;
    }
  }
  const runtimes = new Map();
  const bySender = new Map();
  const crashes = new Map();
  const pending = new Map();
  const requests = new Set();
  const main = window.webContents;
  const shared = main.session;
  let store;
  let page;
  let closed = false;
  const storage = () => store ??= openCommunityStorage(dataDir);
  const current = (instanceId) => {
    if (closed || !page || page.instanceId !== instanceId) throw denied();
    return page;
  };
  function feature(bundle) {
    if (!bundle.shell) {
      bundle.options = storage().options(bundle);
      bundle.epoch = randomUUID();
      bundle.options.config = Object.fromEntries(Object.entries(bundle.manifest.config)
        .map(([key, item]) => [key, bundle.options.config?.[key] ?? item.default]));
      bundle.shell = createShellState(bundle, {
        changed() {
          const entry = runtimes.get(bundle.id);
          if (entry) idle(entry);
          if (!closed && !main.isDestroyed()) main.send('community:changed', bundle.id);
        },
        notify: (item) => storage().notify(bundle, item),
        cancel: (command, payload) => dispatch(bundle, command, payload),
        stop() { const entry = runtimes.get(bundle.id); if (entry) retire(entry, true); },
      });
    }
    return bundle.shell;
  }
  const describe = (bundle) => {
    const { id, name, pages, permissions, version } = bundle.manifest;
    const shell = feature(bundle);
    return { id, name, pages, permissions, version, blocked: bundle.blocked, ...bundle.options, configSchema: bundle.manifest.config,
      approvals: approvals(bundle), managed: !!bundle.item, jobs: bundle.options.enabled ? shell.jobs() : [],
      notifications: storage().notifications(bundle), usage: storage().usage(bundle) };
  };

  let generation = 0;
  main.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing || input.shift || input.meta) return;
    const key = input.key.toLowerCase();
    const shortcut = input.control && !input.alt && /^[k,1-9]$/.test(key)
      || input.alt && !input.control && ['arrowleft', 'arrowright'].includes(key);
    if (!shortcut) return;
    event.preventDefault();
    main.send('community:shortcut', key);
  });
  restrictSession(shared);
  shared.protocol.handle('plugin', (request) => resourceResponse(page?.bundle, 'page', request));
  main.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) return;
    if (!page || page.navigated || event.url !== page.src) event.preventDefault();
    else page.navigated = true;
  });
  function allowFrameRequest(details) {
    if (!page || !details.url.startsWith(page.bundle.origin + '/')) return false;
    if (details.resourceType === 'subFrame') return details.url === page.src;
    return ['script', 'stylesheet', 'image', 'font'].includes(details.resourceType);
  }

  function retire(entry, crashed = false) {
    if (runtimes.get(entry.bundle.slot ?? entry.bundle.id) !== entry) return;
    runtimes.delete(entry.bundle.slot ?? entry.bundle.id);
    entry.bundle.shell?.interrupt();
    bySender.delete(entry.contents);
    clearTimeout(entry.idle);
    entry.reject(stopped());
    for (const item of pending.values()) if (item.entry === entry) item.reject(stopped());
    if (!entry.win.isDestroyed()) entry.win.destroy();
    entry.ses.protocol.unhandle('plugin');
    if (crashed && !entry.bundle.slot) {
      crashes.set(entry.bundle.id, (crashes.get(entry.bundle.id) || 0) + 1);
      if (!main.isDestroyed()) main.send('community:stopped', entry.bundle.id);
    }
  }

  function idle(entry) {
    clearTimeout(entry.idle);
    if (entry.bundle.shell?.busy() || page?.bundle === entry.bundle || [...pending.values()].some((p) => p.entry === entry)) return;
    entry.idle = setTimeout(() => retire(entry), 60000);
  }

  async function runtime(bundle) {
    if (closed || !bundle.options?.enabled) throw denied();
    const existing = runtimes.get(bundle.slot ?? bundle.id);
    if (existing) { clearTimeout(existing.idle); return existing.ready; }
    if ((crashes.get(bundle.id) || 0) >= 3) throw stopped();
    const ses = session.fromPartition('plugin-' + bundle.id + '-' + randomUUID(), { cache: false });
    restrictSession(ses);
    ses.protocol.handle('plugin', (request) => resourceResponse(bundle, 'runtime', request));
    const start = Date.now();
    const src = bundle.origin + '/runtime.html';
    ses.webRequest.onBeforeRequest((details, callback) => {
      const ok = details.resourceType === 'mainFrame' ? details.url === src
        : details.resourceType === 'script' && details.url.startsWith(bundle.origin + '/');
      callback({ cancel: !ok });
    });
    const win = new BrowserWindow({ show: false, skipTaskbar: true, webPreferences: {
      session: ses, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
      preload: path.join(root, 'desktop', 'community-preload.cjs'),
    } });
    const contents = win.webContents;
    const entry = { win, contents, bundle, ses, src };
    runtimes.set(bundle.slot ?? bundle.id, entry);
    bySender.set(contents, entry);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-frame-navigate', (event) => event.preventDefault());
    contents.once('render-process-gone', () => retire(entry, true));
    contents.once('destroyed', () => retire(entry, !closed));
    const started = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    entry.ready = deadline(Promise.all([started, win.loadURL(src)]), 8000)
      .then(() => { bundle.coldMs = Date.now() - start; idle(entry); return entry; })
      .catch((error) => { retire(entry, true); throw error; });
    return entry.ready;
  }

  function senderEntry(event) {
    const entry = bySender.get(event.sender);
    if (!entry || !event.senderFrame || event.senderFrame !== entry.contents.mainFrame || event.senderFrame.url !== entry.src) throw denied();
    return entry;
  }
  ipcMain.on('community:ready', (event) => {
    try { senderEntry(event).resolve(); } catch { /* 忽略失效实例 */ }
  });
  ipcMain.on('community:result', (event, result) => {
    const job = pending.get(result?.id);
    if (!job || job.entry.contents !== event.sender) return;
    try {
      if (senderEntry(event) !== job.entry) return;
      checkMessage(result);
      if (result.ok !== true) {
        const code = ['CALL_CYCLE', 'CALL_DEPTH', 'TIMEOUT', 'FORBIDDEN'].includes(result.code) ? result.code : 'BAD_REQUEST';
        throw fault(code, '插件命令执行失败');
      }
      job.resolve(result.data);
    } catch (error) { job.reject(error); }
  });
  ipcMain.handle('community:runtime', (event, request) => respond(request, () => {
    const entry = senderEntry(event);
    const { bundle } = entry;
    // 试运行只允许完成 ready 握手，不能读取旧版本的业务数据。
    if (bundle.trial) throw denied();
    return checked(bundle, request.method, () => {
      if (!runtimeMethods.has(request.method) || !bundle.options.enabled) throw denied();
      const parent = request.parentId ? pending.get(request.parentId) : null;
      if (request.parentId && parent?.entry !== entry) throw denied();
      if (request.method === 'grants.list') return approvals(bundle);
      const readOnly = (job) => job.entry === entry && (job.command === 'search.query' || job.chain.length > 1);
      if (exportsMethods.has(request.method)) {
        // 链路由主进程创建并按未完成请求绑定。独立定时器不能伪造入口或重新起链。
        if (!parent || parent.command === 'search.query') throw denied();
        return cross(bundle, request.method, request.params, parent.chain);
      }
      if (request.method === 'storage.read') return storage().run(bundle, request.method, request.params);
      if (parent ? readOnly(parent) : [...pending.values()].some(readOnly)) throw denied();
      if (['notify.push', 'task.report'].includes(request.method)) return contribution(bundle, request.method, request.params);
      if (request.method === 'log.write') {
        storage().log(bundle, request.params?.message);
        return true;
      }
      return storage().run(bundle, request.method, request.params);
    });
  }));

  function contribution(bundle, method, params) {
    if (!allowed(bundle, method)) throw denied();
    return method === 'task.report' ? feature(bundle).report(params) : feature(bundle).push(params);
  }

  async function dispatch(bundle, command, payload, instanceId = null, timeout = 10000, query = null, chain = [bundle.id]) {
    if (command !== 'search.query' && !bundle.manifest.commands.includes(command)) throw denied();
    const entry = await runtime(bundle);
    if (query && (query.generation !== generation || Date.now() >= query.deadline)) { idle(entry); throw expired(); }
    if (instanceId) current(instanceId);
    if (!bundle.options.enabled || (command === 'search.query' && !bundle.options.search)) throw denied();
    const id = randomUUID();
    try {
      return await deadline(new Promise((resolve, reject) => {
        pending.set(id, { entry, instanceId, command, chain, resolve, reject });
        entry.contents.send('community:command', { id, command, payload });
      }), timeout);
    } finally { pending.delete(id); idle(entry); }
  }

  function leave() {
    if (!page) return;
    const { bundle, instanceId } = page;
    page = null;
    for (const job of pending.values()) if (job.instanceId === instanceId) job.reject(denied());
    const entry = runtimes.get(bundle.id);
    if (entry) idle(entry);
  }

  async function invoke(request) {
    const { method, params, instanceId, id } = request;
    const instance = current(instanceId);
    if (!instance.ready || typeof id !== 'string' || !id || id.length > 80 || !params || typeof params !== 'object') throw denied();
    const key = instanceId + '/' + id;
    if (requests.has(key) || requests.size >= 32) throw fault('BAD_REQUEST', '请求重复或过多');
    requests.add(key);
    const { bundle } = instance;
    try {
      if (bundle.trial) throw denied();
      if (exportsMethods.has(method)) return await cross(bundle, method, params);
      if (method === 'config.get') return bundle.options.config || {};
      if (method === 'page.navigate') {
        const target = targetFor(bundle, params);
        if (!target) throw denied();
        return target;
      }
      if (storageMethods.has(method)) return storage().run(bundle, method, params);
      if (method === 'command.query') {
        if (params.command === 'search.query') throw denied();
        return await dispatch(bundle, params.command, params.payload, instanceId);
      }
      if (method === 'ui.describe') return headerChange(method, params);
      if (['task.report', 'notify.push'].includes(method)) return contribution(bundle, method, params);
      if (!allowed(bundle, method)) throw denied();
      if (['ui.setBadge', 'ui.setActions'].includes(method)) return headerChange(method, params);
      if (method === 'ui.toast' || method === 'ui.confirm') {
        if (typeof params.message !== 'string' || !params.message.trim() || params.message.length > 200) throw fault('BAD_REQUEST', '提示文字无效');
        const now = Date.now();
        bundle.prompts ??= new Map();
        const recent = (bundle.prompts.get(method) || []).filter((time) => now - time < 60000);
        if (recent.length >= 3) throw denied();
        bundle.prompts.set(method, [...recent, now]);
        return { message: params.message };
      }
      throw denied();
    } finally { requests.delete(key); }
  }

  ipcMain.handle('community:page', (event, message) => respond(message, async () => {
    if (!isMainDocument(event) || closed) throw denied();
    if (message.type === 'cancelSearch') {
      generation++;
      for (const item of pending.values()) if (item.command === 'search.query') item.reject(expired());
      return true;
    }
    if (message.type === 'list') return [...registry.values()].map(describe);
    if (message.type === 'details') {
      const bundle = registry.get(message.pluginId);
      if (!bundle) throw denied();
      const entry = runtimes.get(bundle.id);
      const pid = entry?.contents.getOSProcessId();
      const memoryKB = pid ? electron.app.getAppMetrics().find(m => m.pid === pid)?.memory?.workingSetSize : null;
      return { ...describe(bundle), coldMs: bundle.coldMs ?? null, memoryKB, crashes: crashes.get(bundle.id) || 0,
        publisherId: bundle.publisherId, audit: ledger?.history(bundle.id) || [], logs: storage().logs(bundle) };
    }
    if (['configure', 'search', 'cancel', 'markRead'].includes(message.type)) {
      const bundle = registry.get(message.pluginId);
      if (!bundle) throw denied();
      const shell = feature(bundle);
      const options = bundle.options;
      if (message.type === 'markRead') {
        storage().markRead(bundle, message.id);
        return true;
      }
      if (message.type === 'configure') {
        if (bundle.item && !options.installed && message.action !== 'clear') throw denied();
        const next = { ...options };
        if (message.action === 'enable' && bundle.item) {
          if (bundle.blocked || !options.installed || catalog.reason(bundle.item)) throw denied();
          verifiedRelease(ledger, bundle.item);
          await verifyInstalled(bundle.directory, bundle.item);
          if (options !== bundle.options || ledger.current(bundle.id)?.sha256 !== bundle.item.sha256 ||
            bundle !== registry.get(bundle.id) || catalog.reason(bundle.item)) throw denied();
        }
        if (message.action === 'enable') { next.enabled = true; next.installed = true; }
        else if (message.action === 'disable' || message.action === 'clear') next.enabled = false;
        else if (message.action === 'config' && typeof message.value === 'boolean' && Object.hasOwn(bundle.manifest.config, message.key)) {
          next.config = { ...options.config, [message.key]: message.value };
        } else if (message.action === 'revoke' && bundle.item && typeof message.value === 'string') {
          if (!ledger.revoke(bundle.id, message.value)) throw denied();
          if (message.value === 'search.provide') next.search = false;
        }
        else if (message.action === 'uninstall') {
          next.enabled = next.installed = next.search = false;
        } else if (message.action === 'search' && options.enabled && bundle.manifest.permissions.includes('search.provide')) {
          next.search = message.value === true;
        } else throw denied();
        if (next.enabled !== options.enabled) bundle.epoch = randomUUID();
        storage().saveOptions(bundle, next);
        bundle.options = next;
        if (!next.enabled) {
          if (page?.bundle === bundle) leave();
          const entry = runtimes.get(bundle.id);
          if (entry) retire(entry);
          shell.interrupt();
          crashes.delete(bundle.id);
        }
        if (!next.installed || message.action === 'clear') {
          if (message.clear === true || message.action === 'clear') {
            storage().clear(bundle);
            next.config = Object.fromEntries(Object.entries(bundle.manifest.config).map(([k, v]) => [k, v.default]));
            storage().saveOptions(bundle, next);
          }
          if (message.clear === true || message.action === 'clear') {
            await shared.clearStorageData({ origin: bundle.origin });
          }
          if (bundle.item && !next.installed && message.action === 'uninstall') {
            ledger.uninstall(bundle.id);
            const base = path.join(pluginsDir, '.versions');
            const directory = path.join(base, bundle.id);
            for (const folder of [pluginsDir, base, directory]) {
              if ((await lstat(folder)).isSymbolicLink()) throw denied();
            }
            await rm(directory, { recursive: true, force: true });
            bundle.files.clear();
          }
        }
        return describe(bundle);
      }
      if (!options.enabled) throw denied();
      if (message.type === 'cancel') { shell.cancel(message.id); return true; }
      if (!options.search || !allowed(bundle, 'search.provide') ||
        typeof message.query !== 'string' || [...message.query.trim()].length < 2 || message.query.length > 256) throw denied();
      const timeout = Number.isInteger(message.timeout) ? Math.max(1, Math.min(250, message.timeout)) : 250;
      const query = { generation, deadline: Date.now() + timeout };
      const result = await deadline(dispatch(bundle, 'search.query', { query: message.query, limit: 5 }, null, timeout, query), timeout);
      if (query.generation !== generation) return [];
      if (options !== bundle.options || !options.enabled || !options.search) return [];
      return providerItems(bundle, result);
    }
    if (message.type === 'open') {
      const bundle = registry.get(message.pluginId);
      const target = bundle?.manifest.pages.find((p) => p.id === message.pageId);
      if (!target || !bundle.options?.enabled) throw denied();
      leave();
      const nonce = randomUUID();
      const src = bundle.origin + '/' + target.entry.split('/').map(encodeURIComponent).join('/') + '?nonce=' + nonce;
      page = { bundle, nonce, instanceId: randomUUID(), src, issued: Date.now(), ready: false };
      if (message.retry) crashes.delete(bundle.id);
      return { nonce, src, origin: bundle.origin, instanceId: page.instanceId };
    }
    if (message.type === 'call') return checked(current(message.instanceId).bundle, message.method, () => invoke(message));
    const active = current(message.instanceId);
    if (message.type === 'close') { leave(); return true; }
    if (message.type === 'ready') {
      if (active.ready || active.nonce !== message.nonce || Date.now() - active.issued > 8000) throw denied();
      active.ready = true;
      await runtime(active.bundle);
      current(active.instanceId);
      return true;
    }
    throw denied();
  }));

  main.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) leave();
  });
  function close() {
    if (closed) return;
    closed = true;
    leave();
    for (const entry of runtimes.values()) retire(entry);
    shared.protocol.unhandle('plugin');
    ipcMain.removeHandler('community:page');
    ipcMain.removeHandler('community:runtime');
    ipcMain.removeAllListeners('community:ready');
    ipcMain.removeAllListeners('community:result');
    store?.close();
  }
  main.once('destroyed', close);
  function deactivate(bundle) {
    if (page?.bundle === bundle) leave();
    const entry = runtimes.get(bundle.id);
    if (entry) retire(entry);
    bundle.shell?.interrupt();
    if (!main.isDestroyed()) main.send('community:invalidate', bundle.id);
  }
  function register(bundle, item, fresh) {
    const previous = registry.get(item.id);
    if (previous) deactivate(previous);
    bundle.item = item;
    feature(bundle);
    bundle.blocked = catalog.reason(item);
    bundle.options.installed = true;
    bundle.options.dataVersion = bundle.manifest.dataVersion ?? 1;
    if (fresh) { bundle.options.enabled = true; bundle.options.search = false; }
    if (bundle.blocked) bundle.options.enabled = false;
    storage().saveOptions(bundle, bundle.options);
    registry.set(item.id, bundle);
    crashes.delete(item.id);
  }
  async function restore() {
    for (const item of ledger?.installed() || []) {
      if (item.publisherId === 'official' || item.id === bundled.id) continue;
      try {
        verifiedRelease(ledger, item);
        const dir = path.join(pluginsDir, '.versions', item.id, item.treeHash);
        await verifyInstalled(dir, item);
        register(readCommunityBundle(dir, item.publisherId, item.treeHash), item, false);
      } catch (error) { host.recordLog('error', item.id + ' 未加载，' + error.message); }
    }
  }
  async function checkCandidate(item, dir) {
    const bundle = readCommunityBundle(dir, item.publisherId, item.treeHash);
    const prior = registry.get(item.id);
    const stored = storage().options(bundle);
    if ((storage().usage(bundle) > 0 || (prior?.options.installed && prior.publisherId === bundle.publisherId)) &&
        (stored.dataVersion ?? 1) !== (bundle.manifest.dataVersion ?? 1)) {
      throw new Error('当前插件数据版本不兼容，已保留原版本');
    }
    const probe = { ...bundle, slot: randomUUID(), trial: true, options: { enabled: true } };
    const trial = await runtime(probe);
    retire(trial);
    return bundle;
  }
  function block() {
    for (const bundle of registry.values()) {
      if (!bundle.item) continue;
      bundle.blocked = catalog.reason(bundle.item);
      if (bundle.blocked && bundle.options.enabled) {
        bundle.options.enabled = false;
        storage().saveOptions(bundle, bundle.options);
        deactivate(bundle);
      }
    }
  }
  async function clearPageStorage(bundle) {
    await shared.clearStorageData({ origin: bundle.origin });
  }
  return { allowFrameRequest, close, block, restore, register, checkCandidate, clearPageStorage, providers: () =>
    [host.companyProvider(), ...[...registry.keys()].map(provider)].filter(Boolean) };
}
