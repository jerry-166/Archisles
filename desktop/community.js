import { lstat, rm } from 'node:fs/promises';
import { verifyInstalled } from '../core/plugin-store.js';
import { verifiedRelease } from '../core/store-catalog.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openCommunityStorage, checkMessage, fault } from '../core/community-storage.js';
import { createExportGateway } from '../core/plugin-exports.js';
import { createShellState, headerChange, providerItems, targetFor } from '../core/community-shell.js';
import { readCommunityBundle, resourceResponse } from '../core/community-resources.js';
import { createLocalLibrary } from '../core/local-plugin.js';
import { createSubmissionService } from '../core/submission.js';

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
    const limit = ['localConfirm', 'submissionInspect', 'submissionSubmit', 'submissionRevise', 'submissionPrExport'].includes(request?.type) ? 30000 : 10000;
    const result = { ok: true, data: await deadline(Promise.resolve().then(work), limit) };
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
  const local = createLocalLibrary({
    directory: path.join(dataDir, 'local-plugins'),
    isBlocked: ({ id, sha256: digest }) => catalog?.reason({ id, sha256: digest }) || '',
    lookupStore: (id) => {
      const item = ledger?.current?.(id);
      if (!item || item.publisherId === 'official') return null;
      const installed = registry.get(id);
      return { id, name: installed?.manifest?.name || item.name || id, version: item.version || '', enabled: !!installed?.options?.enabled };
    },
  });
  const submissions = createSubmissionService({
    directory: path.join(dataDir, 'submissions'),
    localLibrary: local,
  });
  const provider = (id) => {
    if (id === 'mail-workflow') return host.companyProvider();
    const bundle = registry.get(id);
    if (!bundle?.item || !bundle.options?.enabled) return null;
    return { ...bundle.item, enabled: true, epoch: bundle.epoch, manifest: bundle.manifest,
      query: (command, payload, chain) => dispatch(bundle, command, payload, null, 10000, null, chain) };
  };
  const gateway = ledger && createExportGateway({ ledger, lookup: provider });
  const identity = (bundle) => ({ ...(bundle.item || {}), publisherId: bundle.publisherId || bundle.item?.publisherId,
    id: bundle.id, manifest: bundle.manifest,
    get enabled() { return registry.get(bundle.id) === bundle && bundle.options.enabled; } });
  const approvals = bundle => bundle.item ? ledger.list(bundle.id) : [];
  function allowed(bundle, method) {
    if (bundle.trial || !bundle.options.enabled || !bundle.manifest.permissions.includes(method)) return false;
    if (bundle.local) return bundle.authorized === true && bundle.manifest.permissions.includes(method);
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
    return { id: bundle.id, pluginId: id, name, pages, permissions, version, blocked: bundle.blocked, ...bundle.options, configSchema: bundle.manifest.config,
      approvals: approvals(bundle), managed: !!bundle.item, local: !!bundle.local,
      ...(bundle.local ? { instance: bundle.instance, authorized: !!bundle.authorized, localSource: bundle.localSource || '',
        tampered: bundle.tampered ? true : undefined } : {}),
      jobs: bundle.options.enabled ? shell.jobs() : [],
      notifications: storage().notifications(bundle), usage: storage().usage(bundle) };
  };
  function localStub(entry, { tampered = false, blocked = '', installed = entry.installed !== false } = {}) {
    const manifest = entry.manifest && Array.isArray(entry.manifest.pages) ? entry.manifest : {
      id: entry.pluginId, name: entry.name || entry.pluginId, version: entry.version || '0.0.0', pages: [], permissions: [],
      commands: [], config: {}, purposes: {},
    };
    const stub = { id: entry.instance, pluginId: entry.pluginId, publisherId: entry.publisherId, manifest,
      files: new Map(), origin: 'plugin://' + entry.instance, local: true, instance: entry.instance,
      localSource: entry.source?.label || '', authorized: false, tampered, blocked, directory: null,
      treeHash: entry.treeHash, sha256: entry.sha256, item: null };
    feature(stub);
    stub.options.enabled = false;
    stub.options.installed = installed;
    storage().saveOptions(stub, stub.options);
    return stub;
  }
  function localBundleFrom(entry, directory = null) {
    const bundle = readCommunityBundle(directory || local.directoryFor(entry.instance), entry.publisherId, entry.treeHash);
    bundle.id = entry.instance;
    bundle.pluginId = entry.pluginId;
    bundle.publisherId = entry.publisherId;
    bundle.origin = 'plugin://' + entry.instance;
    bundle.local = true;
    bundle.instance = entry.instance;
    bundle.localSource = entry.source?.label || '';
    bundle.sha256 = entry.sha256;
    bundle.authorized = !!entry.authorized;
    bundle.item = null;
    return bundle;
  }
  function registerLocal(entry, { fresh = false, directory = null } = {}) {
    const bundle = localBundleFrom(entry, directory);
    const previous = registry.get(entry.instance);
    if (previous) deactivate(previous);
    feature(bundle);
    bundle.blocked = catalog?.reason({ id: entry.pluginId, sha256: entry.sha256 }) || '';
    bundle.options.installed = true;
    bundle.options.dataVersion = entry.dataVersion ?? bundle.manifest.dataVersion ?? 1;
    if (fresh) { bundle.options.enabled = true; bundle.options.search = false; }
    if (bundle.blocked || !entry.authorized) bundle.options.enabled = false;
    storage().saveOptions(bundle, bundle.options);
    registry.set(entry.instance, bundle);
    crashes.delete(entry.instance);
    return bundle;
  }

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
    if (bundle.local && !bundle.authorized) throw denied();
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
      if (bundle.local && (!bundle.authorized || !['storage.read', 'storage.mutate', 'log.write', 'grants.list'].includes(request.method))) throw denied();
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
    if (bundle.local && (!bundle.authorized || command === 'search.query')) throw denied();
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
      if (bundle.local && !bundle.authorized) throw denied();
      if (typeof method === 'string' && method.startsWith('review.')) {
        submissions.review.assertReviewer(bundle);
        const params = request.params || {};
        if (method === 'review.sync') return await submissions.review.sync();
        if (method === 'review.queue') return await submissions.review.queue(params);
        if (method === 'review.detail') return await submissions.review.detail(params.id);
        if (method === 'review.claim') return await submissions.review.claim(params.id, params.revision);
        if (method === 'review.release') return await submissions.review.release(params.id, params.revision);
        if (method === 'review.recordTest') return await submissions.review.recordTest(params.id, params);
        if (method === 'review.decide') return await submissions.review.decide(params.id, params);
        throw denied();
      }
      if (exportsMethods.has(method)) {
        if (bundle.local) throw denied();
        return await cross(bundle, method, params);
      }
      if (method === 'config.get') return bundle.options.config || {};
      if (method === 'page.navigate') {
        const target = targetFor(bundle, params);
        if (!target) throw denied();
        return target;
      }
      if (storageMethods.has(method)) {
        if (bundle.local && (!bundle.authorized || !bundle.options.enabled)) throw denied();
        return storage().run(bundle, method, params);
      }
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

  function localProbe(candidate, stagingDir, existing) {
    const instance = existing?.instance || ('local-' + randomUUID().replace(/-/g, '').slice(0, 12));
    const publisherId = existing?.publisherId || instance;
    const bundle = readCommunityBundle(stagingDir, publisherId, candidate.treeHash);
    bundle.id = instance;
    bundle.pluginId = candidate.pluginId;
    bundle.publisherId = publisherId;
    bundle.origin = 'plugin://' + instance;
    bundle.local = true;
    bundle.instance = instance;
    bundle.localSource = candidate.sourceLabel;
    bundle.sha256 = candidate.sha256;
    bundle.authorized = true;
    bundle.item = null;
    return bundle;
  }
  async function trialLocal(candidate, stagingDir, existing) {
    const bundle = localProbe(candidate, stagingDir, existing);
    const probe = { ...bundle, slot: randomUUID(), trial: true, options: { enabled: true } };
    const trial = await runtime(probe);
    retire(trial);
    return bundle;
  }
  async function disableStorePlugin(pluginId) {
    const storeBundle = registry.get(pluginId);
    if (storeBundle && !storeBundle.local && storeBundle.item) {
      const shell = feature(storeBundle);
      const next = { ...storeBundle.options, enabled: false, search: false };
      if (next.enabled !== storeBundle.options.enabled) storeBundle.epoch = randomUUID();
      storage().saveOptions(storeBundle, next);
      storeBundle.options = next;
      if (page?.bundle === storeBundle) leave();
      const entry = runtimes.get(storeBundle.id);
      if (entry) retire(entry);
      shell.interrupt();
      crashes.delete(storeBundle.id);
      return true;
    }
    const item = ledger?.current?.(pluginId);
    if (item && item.publisherId !== 'official') {
      const who = { publisherId: item.publisherId, id: item.id };
      const next = { ...storage().options(who), enabled: false, search: false };
      storage().saveOptions(who, next);
      return true;
    }
    return false;
  }
  async function configureLocal(bundle, shell, message) {
    const entry = await local.get(bundle.instance);
    if (!entry) throw denied();
    const options = bundle.options;
    const next = { ...options, config: { ...options.config } };
    if (message.action === 'enable') {
      if (!entry.authorized || !bundle.authorized) throw fault('FORBIDDEN', '授权已撤销，请重新导入并确认');
      const blocked = catalog?.reason({ id: entry.pluginId, sha256: entry.sha256 }) || '';
      if (blocked) throw fault('FORBIDDEN', '插件已封禁：' + blocked);
      const verified = await local.verify(entry.instance);
      if (!verified.ok) throw fault('FORBIDDEN', verified.reason);
      const storeBundle = registry.get(entry.pluginId);
      if (storeBundle && !storeBundle.local && storeBundle.options?.enabled) {
        throw fault('FORBIDDEN', '商店同 ID 插件正在启用，请先停用商店版本');
      }
      if (!bundle.directory) {
        const active = registerLocal({ ...entry, authorized: true }, { fresh: false, directory: verified.directory });
        active.options.enabled = true;
        active.options.installed = true;
        storage().saveOptions(active, active.options);
        return describe(active);
      }
      bundle.blocked = blocked;
      next.enabled = true;
      next.installed = true;
    } else if (message.action === 'disable') {
      next.enabled = false;
    } else if (message.action === 'config' && typeof message.value === 'boolean' && Object.hasOwn(bundle.manifest.config, message.key)) {
      next.config = { ...options.config, [message.key]: message.value };
    } else if (message.action === 'revoke') {
      await local.revoke(entry.instance);
      bundle.authorized = false;
      next.enabled = false;
    } else if (message.action === 'clear') {
      next.enabled = false;
      next.config = Object.fromEntries(Object.entries(bundle.manifest.config).map(([key, item]) => [key, item.default]));
      storage().clear(bundle);
      await shared.clearStorageData({ origin: bundle.origin });
      if (entry.installed === false) {
        await local.uninstall(entry.instance, { purge: true });
        registry.delete(bundle.id);
        return { ...describe(bundle), removed: true };
      }
      storage().saveOptions(bundle, next);
      bundle.options = next;
      if (page?.bundle === bundle) leave();
      const entryRun = runtimes.get(bundle.id);
      if (entryRun) retire(entryRun);
      shell.interrupt();
      crashes.delete(bundle.id);
      return describe(bundle);
    } else if (message.action === 'uninstall') {
      const retained = message.clear !== true && storage().usage(bundle) > 0;
      next.enabled = false;
      next.installed = false;
      next.search = false;
      if (message.clear === true) {
        storage().clear(bundle);
        await shared.clearStorageData({ origin: bundle.origin });
      } else {
        storage().saveOptions(bundle, next);
      }
      if (page?.bundle === bundle) leave();
      const entryRun = runtimes.get(bundle.id);
      if (entryRun) retire(entryRun);
      shell.interrupt();
      crashes.delete(bundle.id);
      await local.uninstall(entry.instance, { purge: !retained });
      bundle.authorized = false;
      bundle.options = next;
      if (retained) {
        const kept = await local.get(entry.instance);
        const stub = localStub(kept, { blocked: catalog?.reason({ id: kept.pluginId, sha256: kept.sha256 }) || '', installed: false });
        registry.set(entry.instance, stub);
        return describe(stub);
      }
      registry.delete(bundle.id);
      return { ...describe(bundle), removed: true };
    } else throw denied();
    if (next.enabled !== options.enabled) bundle.epoch = randomUUID();
    storage().saveOptions(bundle, next);
    bundle.options = next;
    if (!next.enabled) {
      if (page?.bundle === bundle) leave();
      const entryRun = runtimes.get(bundle.id);
      if (entryRun) retire(entryRun);
      shell.interrupt();
      crashes.delete(bundle.id);
    }
    return describe(bundle);
  }

  ipcMain.handle('community:page', (event, message) => respond(message, async () => {
    if (!isMainDocument(event) || closed) throw denied();
    if (message.type === 'cancelSearch') {
      generation++;
      for (const item of pending.values()) if (item.command === 'search.query') item.reject(expired());
      return true;
    }
    if (message.type === 'list') return [...registry.values()].map(describe);
    if (message.type === 'submissionAuthRequest') return await submissions.auth.requestCode({ email: message.email });
    if (message.type === 'submissionAuthVerify') return await submissions.auth.verify({ email: message.email, code: message.code });
    if (message.type === 'submissionAuthSession') return await submissions.auth.session();
    if (message.type === 'submissionAuthLogout') return await submissions.auth.logout();
    if (message.type === 'submissionDraftSave') return await submissions.drafts.save({ id: message.id, draft: message.draft });
    if (message.type === 'submissionDraftList') return await submissions.drafts.list();
    if (message.type === 'submissionDraftLoad') return await submissions.drafts.load(message.id);
    if (message.type === 'submissionDraftDelete') return await submissions.drafts.remove(message.id);
    if (message.type === 'submissionInspect') {
      const kind = message.kind === 'local' ? 'local' : message.kind === 'zip' ? 'zip' : message.kind === 'folder' ? 'folder' : '';
      if (!kind) throw fault('BAD_REQUEST', '请选择投稿包来源');
      if (kind === 'local') return await submissions.inspectSource({ kind, instance: message.instance });
      let sourcePath = null;
      if (typeof message.path === 'string' && message.path && process.env.CLIENT_TESTING === '1') {
        sourcePath = message.path;
      } else {
        const picked = await electron.dialog.showOpenDialog(window, kind === 'zip'
          ? { title: '选择要投稿的插件 ZIP', properties: ['openFile'], filters: [{ name: '插件 ZIP', extensions: ['zip'] }] }
          : { title: '选择要投稿的插件文件夹', properties: ['openDirectory'] });
        if (picked.canceled || !picked.filePaths?.[0]) return { status: 'cancelled' };
        sourcePath = picked.filePaths[0];
      }
      return await submissions.inspectSource({ kind, path: sourcePath });
    }
    if (message.type === 'submissionCancel') return await submissions.cancelInspect(message.token);
    if (message.type === 'submissionSubmit') return await submissions.submit(message);
    if (message.type === 'submissionMy') return await submissions.mySubmissions();
    if (message.type === 'submissionDetail') return await submissions.submissionDetail(message.id);
    if (message.type === 'submissionRevise') return await submissions.revise(message);
    if (message.type === 'submissionWithdraw') return await submissions.withdraw(message.id);
    if (message.type === 'submissionPrExport') return await submissions.exportPrPackage(message);
    if (message.type === 'submissionReviewStatus') return await submissions.review.status();
    if (message.type === 'submissionReviewUnlock') return await submissions.review.unlock({ code: message.code });
    if (message.type === 'submissionReviewLock') return await submissions.review.lock();
    if (message.type === 'localInspect') {
      let sourcePath = null;
      let kind = message.kind === 'zip' ? 'zip' : 'folder';
      if (message.kind === 'sample') {
        const sample = message.sample === 'review-console' ? 'review-console' : 'reading-counter';
        sourcePath = path.join(root, 'samples', sample);
        kind = 'folder';
      } else if (message.kind !== 'folder' && message.kind !== 'zip') {
        throw fault('BAD_REQUEST', '请选择导入方式');
      } else if (typeof message.path === 'string' && message.path && process.env.CLIENT_TESTING === '1') {
        sourcePath = message.path;
      } else {
        const picked = await electron.dialog.showOpenDialog(window, kind === 'zip'
          ? { title: '选择插件 ZIP', properties: ['openFile'], filters: [{ name: '插件 ZIP', extensions: ['zip'] }] }
          : { title: '选择插件文件夹', properties: ['openDirectory'] });
        if (picked.canceled || !picked.filePaths?.[0]) return { status: 'cancelled' };
        sourcePath = picked.filePaths[0];
      }
      const reimportOf = typeof message.reimportOf === 'string' && message.reimportOf ? message.reimportOf : null;
      if (reimportOf && !await local.get(reimportOf)) throw fault('BAD_REQUEST', '原本地插件不存在，请重新选择');
      return await local.inspect(sourcePath, { kind, reimportOf });
    }
    if (message.type === 'localCancel') {
      await local.cancel(typeof message.token === 'string' ? message.token : '');
      return true;
    }
    if (message.type === 'localConfirm') {
      const token = typeof message.token === 'string' ? message.token : '';
      const candidate = local.candidate(token);
      if (!candidate) throw fault('BAD_REQUEST', '检查结果已过期，请重新选择文件');
      const keepOldData = message.keepOldData === true;
      if (candidate.existing && keepOldData && !candidate.dataVersionCompatible) {
        throw fault('BAD_REQUEST', `新版本数据版本（${candidate.dataVersion}）与当前数据不兼容，只能使用空数据试启动`);
      }
      if (candidate.storeConflict?.enabled && message.disableStore !== true) {
        throw fault('BAD_REQUEST', '商店已启用同 ID 插件，需要确认停用商店版本后再启用本地版本');
      }
      let committed;
      try {
        committed = await local.confirm(token, {
          keepOldData,
          async beforeCommit({ candidate: current, existing, stagingDir }) {
            try { await trialLocal(current, stagingDir, existing); }
            catch (error) { throw fault('BAD_REQUEST', '试启动未通过' + (existing ? '，已保留原版本与数据' : '') + '：' + (error?.message || '无法启动')); }
            if (current.storeConflict) await disableStorePlugin(current.pluginId);
          },
        });
      } catch (error) {
        throw fault('BAD_REQUEST', error.message || '未能启用该插件');
      }
      const bundle = registerLocal(committed.entry, { fresh: true, directory: committed.directory });
      if (candidate.existing && !committed.unchanged && !keepOldData) {
        storage().clear(bundle);
        await shared.clearStorageData({ origin: bundle.origin });
      }
      return describe(bundle);
    }
    if (message.type === 'details') {
      const bundle = registry.get(message.pluginId);
      if (!bundle) throw denied();
      const entry = runtimes.get(bundle.id);
      const pid = entry?.contents.getOSProcessId();
      const memoryKB = pid ? electron.app.getAppMetrics().find(m => m.pid === pid)?.memory?.workingSetSize : null;
      return { ...describe(bundle), coldMs: bundle.coldMs ?? null, memoryKB, crashes: crashes.get(bundle.id) || 0,
        publisherId: bundle.publisherId, audit: ledger?.history(bundle.id) || [], logs: storage().logs(bundle),
        ...(bundle.local ? { localInfo: await local.get(bundle.instance) } : {}) };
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
        if (bundle.local) return await configureLocal(bundle, shell, message);
        if (bundle.item && !options.installed && message.action !== 'clear') throw denied();
        const next = { ...options };
        if (message.action === 'enable' && bundle.item) {
          const localSame = [...registry.values()].find((item) => item.local && item.pluginId === bundle.id && item.options?.enabled);
          if (localSame) throw fault('FORBIDDEN', '本地同 ID 插件正在启用，请先在插件管理停用本地版本');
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
      if (bundle.local && (!bundle.authorized || bundle.tampered || !bundle.directory)) throw denied();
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
    if (fresh) {
      for (const other of registry.values()) {
        if (other.local && other.pluginId === item.id && other.options?.enabled) {
          other.options = { ...other.options, enabled: false };
          storage().saveOptions(other, other.options);
          deactivate(other);
        }
      }
    }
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
    await local.cleanupStaging().catch(() => {});
    let entries = [];
    try { entries = await local.list(); }
    catch (error) { host.recordLog('error', '本地插件读取失败，' + error.message); return; }
    for (const entry of entries) {
      if (entry.integrity === 'uninstalled') {
        const stub = localStub(entry, { blocked: entry.blocked, installed: false });
        registry.set(entry.instance, stub);
        continue;
      }
      if (entry.integrity !== 'ok') {
        const stub = localStub(entry, { tampered: true, blocked: entry.blocked });
        registry.set(entry.instance, stub);
        continue;
      }
      if (!entry.authorized) {
        const stub = localStub(entry, { blocked: entry.blocked });
        registry.set(entry.instance, stub);
        continue;
      }
      try {
        registerLocal(entry, { fresh: false, directory: entry.directory });
      } catch (error) {
        const stub = localStub(entry, { tampered: true, blocked: entry.blocked });
        registry.set(entry.instance, stub);
        host.recordLog('error', entry.pluginId + ' 本地实例未加载，' + error.message);
      }
    }
  }
  async function checkCandidate(item, dir) {
    const localSame = [...registry.values()].find((entry) => entry.local && entry.pluginId === item.id && entry.options?.enabled);
    if (localSame) throw new Error('本地同 ID 插件正在启用，请先在插件管理停用本地版本后再安装商店版本');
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
      if (!bundle.item && !bundle.local) continue;
      bundle.blocked = bundle.local ? (catalog?.reason({ id: bundle.pluginId, sha256: bundle.sha256 }) || '') : catalog.reason(bundle.item);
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
