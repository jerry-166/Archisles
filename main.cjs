const electron = require('electron');
electron.protocol.registerSchemesAsPrivileged([
  { scheme: 'plugin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'celebration', privileges: { standard: true, secure: true } },
]);
const { app, BrowserWindow, ipcMain, dialog, Notification, shell, safeStorage, session } = electron;
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { readFileSync, readdirSync, existsSync } = require('node:fs');
const { writeFile, rename, unlink } = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');

// Electron 自动通知注册也按应用名称选择快捷方式；开发版名称必须与正式版分开。
// 沿用原目录，保留数据库、加密配置和插件。
const legacyDirectory = app.isPackaged ? '行动工作台' : '行动工作台（开发）';
app.setName(app.isPackaged ? 'Archisles' : 'Archisles（开发）');
app.setPath('userData', process.env.CLIENT_DATA_DIR ? path.resolve(process.env.CLIENT_DATA_DIR)
  : path.join(app.getPath('appData'), legacyDirectory));
const notificationAppId = app.isPackaged ? 'local.campus.action-workbench' : 'local.campus.action-workbench.dev';
app.setAppUserModelId(notificationAppId);
app.setToastActivatorCLSID(app.isPackaged ? '{0B618BF1-E7C1-4AFE-BAD4-069C5EBEB9B0}' : '{33789746-70B1-47B1-8FB9-878060F16E4C}');
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
let window;
let host;
let userPluginsDir;
let storeSession;
// 插件商店用独立会话下载：Chromium 网络栈会使用系统代理，Node fetch 不会。
function storeFetch(url, init) {
  storeSession ||= session.fromPartition('plugin-store', { cache: false });
  return storeSession.fetch(url, init);
}
let desktopNotifications;
let shuttingDown = false;
let pickerOpen = false;
let backupImporting = false;
let dashboardApi = null;
let dashboardDb = null;
let dashboardError = null;
let dashboardWriteApi = null;
let dashboardWriteError = null;
// 写入层自己那条连接也要留着，插件数据镜像前必须先关掉，否则新记录写不进去（库被占用）。
let dashboardWriterDb = null;
// 招聘来源存储（recruitment_sources / wechat_messages / job_postings 扩展列）：懒打开，镜像与导入前同样关掉。
let recruitmentStore = null;
// 插件库 → 客户端库的镜像：启动时同步一次，之后插件每次落盘再增量同步，避免看板一直显示旧快照。
let mirrorSignature = '';
let mirrorTimer = null;
const indexPath = path.join(__dirname, 'renderer', 'index.html');
const indexUrl = pathToFileURL(indexPath).href;
const indexPathname = new URL(indexUrl).pathname;
// 插件商店索引默认指向本仓库的 GitHub raw；本地开发可用环境变量换成本地文件服务器。
const profile = require('./core/release-profile.json');
const pluginStoreIndexUrl = (app.isPackaged ? null : process.env.CLIENT_PLUGIN_STORE_URL)
  || profile.indexUrl || '未配置正式商店';
// 渲染进程用 history.replaceState 给每个页面加 #hash，来源校验必须忽略 hash 与查询串，
// 只认「同一个本地文档」，否则切换页面后所有请求都会被判为来源无效。
const isMainDocument = (event) => {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false;
  try { const url = new URL(event.senderFrame.url); return url.protocol === 'file:' && url.pathname === indexPathname; }
  catch { return false; }
};
// persist.js 落盘用到的五个键；其余键一律拒绝，避免渲染进程把任意内容写进用户目录。
const UI_STATE_KEYS = new Set(['ui_prefs', 'profile', 'notification_read', 'todo_order', 'journal']);
const uiStatePath = () => path.join(app.getPath('userData'), 'ui-state.json');
const pickerFilters = new Map([
  ['mail', ['json', 'eml']],
  ['recruitment', ['json']],
  ['effect', ['mjs']],
  ['asset', ['png', 'webp']],
]);

function readUiState() {
  try {
    const parsed = JSON.parse(readFileSync(uiStatePath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

async function writeUiState(key, value) {
  if (!UI_STATE_KEYS.has(key)) throw new Error('未知的界面状态键');
  const text = JSON.stringify(value ?? null);
  if (text.length > 1_000_000) throw new Error('界面状态过大');
  const state = readUiState();
  state[key] = value ?? null;
  await writeFile(uiStatePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return { ok: true };
}

// 客户端自己的数据库：开发态放在 client/data/，打包后放在用户数据目录，永不读写 web 端的 data/dashboard.db。
// 第一次启动若还没有库，就从 web 端数据只读克隆一份（VACUUM INTO，不动源库）。
let dashboardFile = null;
async function getDashboardFile() {
  if (dashboardFile) return dashboardFile;
  const { resolveDashboardDatabase, resolveWebDatabase } = await import('./shared/dashboard-read.js');
  const { importFromWebDatabase } = await import('./shared/dashboard-import.js');
  const roots = [__dirname, path.dirname(process.execPath)];
  const fallback = path.join(app.isPackaged ? app.getPath('userData') : __dirname, 'data', 'workbench.db');
  const file = resolveDashboardDatabase({ roots, fallback });
  if (!existsSync(file)) {
    const source = resolveWebDatabase({ roots });
    if (source) {
      importFromWebDatabase({ source, target: file });
    } else {
      const { createEmptyDashboard } = await import('./shared/dashboard-empty.js');
      createEmptyDashboard(file);
    }
  }
  dashboardFile = file;
  return file;
}

// 求职数据只读层：首次读取时定位并打开本地 SQLite，之后复用同一个连接。
async function getDashboardApi() {
  if (dashboardApi || dashboardError) return dashboardApi;
  try {
    const { openDashboardDatabase, createDashboardReader, createDashboardApi } = await import('./shared/dashboard-read.js');
    const file = await getDashboardFile();
    // 连接只建一次；库被替换或插件启停需要重建读取层时，复用这个句柄。
    if (!dashboardDb) dashboardDb = openDashboardDatabase(file);
    dashboardApi = createDashboardApi(createDashboardReader(dashboardDb));
    console.log(`[dashboard] 已连接客户端数据库：${file}`);
  } catch (error) {
    dashboardError = error;
    console.error('[dashboard] 读取层不可用：', error.message);
  }
  return dashboardApi;
}

// 求职数据写入层：与只读层分开连接，只有用户真的动手改数据时才建立。
// 第一次写入前给库做一次一致性备份（VACUUM INTO，含 WAL），之后不再重复。
async function getDashboardWriteApi() {
  if (dashboardWriteApi || dashboardWriteError) return dashboardWriteApi;
  try {
    const { openDashboardWriter, createDashboardWriter, createDashboardWriteApi } = await import('./shared/dashboard-write.js');
    const file = await getDashboardFile();
    const directory = path.dirname(file);
    if (!readdirSync(directory).some((name) => name.startsWith(`${path.basename(file)}.pre-client-write-`))) {
      const backup = `${file}.pre-client-write-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
      new DatabaseSync(file).prepare('VACUUM INTO ?').run(backup);
      console.log(`[dashboard] 首次写入前已备份：${backup}`);
    }
    dashboardWriteApi = createDashboardWriteApi(createDashboardWriter(dashboardWriterDb = openDashboardWriter(file)));
  } catch (error) {
    dashboardWriteError = error;
    console.error('[dashboard] 写入层不可用：', error.message);
  }
  return dashboardWriteApi;
}

async function getRecruitmentStore() {
  if (recruitmentStore) return recruitmentStore;
  const { createRecruitmentStore } = await import('./shared/recruitment-store.js');
  const file = await getDashboardFile();
  recruitmentStore = createRecruitmentStore({ databaseFile: file });
  return recruitmentStore;
}

/** 暴露给招聘插件的存储方法（插件运行时里 await 调用）；全部指向同一个懒加载连接。 */
function recruitmentStoreService() {
  const names = ['listSources', 'getSource', 'saveSource', 'updateSource', 'removeSource', 'insertMessages', 'listMessages',
    'saveCandidates', 'listCandidates', 'getCandidate', 'resolveCandidate', 'ingestPostings', 'ingestSma', 'summary',
    'archiveLegacyPostings', 'cleanupMessages', 'getPosting', 'updatePostingStatus', 'recoverPosting', 'refilterPostings'];
  const service = {};
  for (const name of names) service[name] = async (...args) => (await getRecruitmentStore())[name](...args);
  return service;
}

/** 关掉读写层连接：镜像前要让出手上的库句柄，下次取数时会自动重连。 */
function closeDashboardConnections() {
  try { dashboardDb?.close(); } catch { /* 句柄已失效时忽略 */ }
  try { dashboardWriterDb?.close(); } catch { /* 句柄已失效时忽略 */ }
  try { recruitmentStore?.close(); } catch { /* 句柄已失效时忽略 */ }
  dashboardDb = null; dashboardApi = null; dashboardError = null;
  dashboardWriterDb = null; dashboardWriteApi = null; dashboardWriteError = null;
  recruitmentStore = null;
}

/**
 * 把邮件插件里的真实记录并进客户端库。
 * 插件是真正在跑同步的那一套（邮箱增量、事件抽取都在插件里），看板只读 workbench.db；
 * 两边不打通时页面就会停在克隆过来的旧快照上。这里做单向、幂等、只增不改的镜像。
 */
async function syncMailPlugin(reason) {
  if (!host || backupImporting) return;
  try {
    const { mirrorMailPlugin, mailPluginSignature } = await import('./shared/plugin-mirror.js');
    const state = await host.exportState();
    const signature = mailPluginSignature(state);
    if (!signature || signature === mirrorSignature) return;
    const file = await getDashboardFile();
    closeDashboardConnections();
    if (backupImporting) return;
    const outcome = mirrorMailPlugin({ databaseFile: file, state, log: (message) => console.log(`[mirror] ${message}`) });
    if (outcome.skipped) return;
    mirrorSignature = signature;
    if (outcome.changed && window && !window.isDestroyed()) window.webContents.send('client:changed');
    if (outcome.changed) console.log(`[mirror] 已同步插件数据（${reason}）`);
  } catch (error) {
    console.error('[mirror] 插件数据同步失败：', error.message);
  }
}

/** 插件写库很频繁，合并成一次延后执行，避免每写一条就重开一次数据库。 */
function scheduleMailSync() {
  if (backupImporting) return;
  if (mirrorTimer) clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => { mirrorTimer = null; syncMailPlugin('插件写入'); }, 1200);
}

/** Top Todo / 日程写入后立刻重算成长事实，避免成就进度要等重启才更新。 */
async function reconcileGrowth(operation) {
  if (!host || !/^(?:todo|event)\./.test(String(operation || ''))) return;
  try {
    await host.invoke('growth-archive', 'growth.reconcile');
    if (window && !window.isDestroyed()) window.webContents.send('client:changed');
  } catch (error) { console.warn('[growth] 写入后重算失败：', error.message); }
}


async function choosePath(kind, defaultPath) {
  const directory = kind === 'directory';
  const extensions = pickerFilters.get(kind);
  if (!directory && !extensions) throw new Error('不支持此选择类型');
  if (pickerOpen) return null;
  pickerOpen = true;
  try {
    const result = await dialog.showOpenDialog(window, {
      title: directory ? '选择资料目录' : '选择要导入的文件',
      properties: [directory ? 'openDirectory' : 'openFile'],
      ...(extensions && { filters: [{ name: '支持的文件', extensions }] }),
      ...(typeof defaultPath === 'string' && path.isAbsolute(defaultPath) && { defaultPath }),
    });
    return result.canceled ? null : result.filePaths[0] || null;
  } finally { pickerOpen = false; }
}

app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } });
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (shuttingDown || !host) return;
  event.preventDefault(); shuttingDown = true;
  desktopNotifications?.dispose();
  host.close().finally(() => { closeDashboardConnections(); app.quit(); });
});

if (locked) app.whenReady().then(async () => {
  const { makeBackup, parseBackup, restoreBackup, recoverRestore } = await import('./core/client-backup.js');
  const localDir = app.getPath('userData');
  const localBusiness = path.join(localDir, 'data', 'workbench.db');
  recoverRestore(localDir);
  const { createHost } = await import('./core/host.js');
  const { createDesktopNotifications, refreshLegacyIcons } = await import('./desktop/notifications.js');
  if (process.platform === 'win32' && process.env.CLIENT_TESTING !== '1') {
    await refreshLegacyIcons({ app, shell, appId: notificationAppId }).catch(() => {
      console.warn('旧快捷方式图标未能更新，继续启动。');
    });
  }
  desktopNotifications = createDesktopNotifications({ app, shell, Notification, appId: notificationAppId,
    testing: process.env.CLIENT_TESTING === '1' && process.env.CLIENT_NATIVE_PROBE !== '1' });
  userPluginsDir = !app.isPackaged && process.env.CLIENT_USER_PLUGINS_DIR
    ? path.resolve(process.env.CLIENT_USER_PLUGINS_DIR)
    : path.join(app.getPath('userData'), 'plugins');
  host = await createHost({
    pluginIds: process.env.CLIENT_PLUGIN_IDS?.split(',').filter(Boolean) || null,
    dataDir: app.getPath('userData'),
    pluginsDir: !app.isPackaged && process.env.CLIENT_PLUGINS_DIR ? path.resolve(process.env.CLIENT_PLUGINS_DIR) : path.join(__dirname, 'plugins'),
    userPluginsDir,
    services: {
      async pickDirectory() {
        const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
        return result.canceled ? null : result.filePaths[0];
      },
      async pickFile(extensions = ['json']) {
        const result = await dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: '支持的文件', extensions }] });
        return result.canceled ? null : result.filePaths[0];
      },
      async openFile(file) { const error = await shell.openPath(file); if (error) throw new Error(error); },
      // 邮件抽取口径：把客户端库里配置的公司身份组与雇主域名交给邮件插件，不再用抽取层里的旧默认值。
      async identityConfig() {
        try {
          const { openDashboardDatabase } = await import('./shared/dashboard-read.js');
          const { loadIdentityConfig } = await import('./domain/server/mailIdentityConfig.js');
          const database = openDashboardDatabase(await getDashboardFile());
          try { return loadIdentityConfig(database); } finally { database.close(); }
        } catch (error) {
          console.warn('[mail] 身份配置读取失败，改用内置默认值：', error.message);
          return null;
        }
      },
      // 公司档案状态：成长档案用它判断「上层状态覆盖下层」的成就。
      async careerCompanies() {
        try {
          const api = await getDashboardApi();
          if (!api) return [];
          const companies = api('/companies');
          if (!companies?.ok) return [];
          const events = api('/events');
          const interviews = events?.ok ? events.data.filter((event) => event.event_type === 'interview') : [];
          return companies.data.map((company) => ({
            ...company,
            latest_interview: interviews
              .filter((event) => String(event.company_id) === String(company.id))
              .sort((a, b) => String(b.start_time || b.end_time || b.created_at).localeCompare(String(a.start_time || a.end_time || a.created_at)) || Number(b.id) - Number(a.id))[0] || null,
          }));
        } catch (error) {
          console.warn('[growth] 公司档案读取失败：', error.message);
          return [];
        }
      },
      /**
       * 插件能写的公司档案操作：只开放「补公司、加别名、删别名」这三件，
       * 学习资料用它把文件名里的公司补进档案，不给插件开通用的库写入。
       */
      async dashboardWrite({ operation, payload } = {}) {
        const allowed = new Set(['company.create', 'company.alias.add', 'company.alias.remove']);
        if (!allowed.has(operation)) return { ok: false, error: '插件不支持这个公司档案写入操作' };
        const api = await getDashboardWriteApi();
        if (!api) return { ok: false, error: dashboardWriteError ? dashboardWriteError.message : '写入层不可用' };
        const result = await api(operation, typeof payload === 'object' && payload ? payload : {});
        if (result?.ok) await reconcileGrowth(operation);
        return result;
      },
      // 主库里的历史成长事实：成就不能只看插件最近同步进来的几封邮件。
      // 读取时再补一层当前业务事实，用户新建/完成 Top Todo 后不必等下一次全量同步才能解锁成就。
      async growthFacts() {
        try {
          const { readGrowthFacts } = await import('./shared/growth-facts.js');
          return readGrowthFacts(await getDashboardFile());
        } catch (error) {
          console.warn('[growth] 成长事实读取失败：', error.message);
          return [];
        }
      },
      async openExternal(url) {
        const parsed = new URL(url);
        if (!['https:', 'http:', 'obsidian:'].includes(parsed.protocol)) throw new Error('不支持此链接类型');
        await shell.openExternal(parsed.href);
      },
      secrets: {
        encrypt(value) { if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密存储不可用，未保存授权码'); return safeStorage.encryptString(value).toString('base64'); },
        decrypt(value) { try { return safeStorage.decryptString(Buffer.from(value, 'base64')); } catch { throw new Error('授权码无法解密，请在当前系统重新配置'); } },
      },
      // 招聘插件（微信群招聘接入）：来源表、消息、候选与岗位明细统一存客户端自己的 workbench.db。
      recruitmentStore: recruitmentStoreService(),
      // 插件运行目录：招聘插件的 WDA 本地兜底通道把解密快照与扫描脚本放在这里，不写微信源库。
      dataDir: app.getPath('userData'),
    },
    async onNotification(notification, preferences) {
      const result = await desktopNotifications.deliver(notification, preferences.nativeNotifications);
      host?.recordLog(result.status === 'shown' || result.status === 'unconfirmed' ? 'info' : 'warn',
        `Windows 通知：${notification.title || '未命名'} · ${result.message || result.status}`);
      if (['failed', 'unsupported'].includes(result.status)) throw new Error(result.message);
    },
  });
  // 启动时就把招聘来源表补齐（旧库首次升级会在这里建表/回填 source_id），页面随后就能按来源分页查询。
  try { await getRecruitmentStore(); } catch (error) { console.warn('[recruitment] 招聘来源表初始化失败：', error.message); }
  window = new BrowserWindow({
    width: 1240, height: 860, minWidth: 680, minHeight: 580, backgroundColor: '#faf8ee',
    title: 'Archisles', icon: path.join(__dirname, 'assets/archisles/icons/app-256.png'), autoHideMenuBar: true, show: false,
    webPreferences: { additionalArguments: ['--workbench-version=' + app.getVersion()], preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  // Windows 外壳无法从 asar 中读取 ICO。正式版使用 EXE 内嵌图标，开发版指向磁盘文件。
  if (process.platform === 'win32') {
    window.setAppDetails({
      appId: notificationAppId,
      appIconPath: app.isPackaged ? process.execPath : path.join(__dirname, 'assets/archisles/icons/archisles.ico'),
      appIconIndex: 0,
      relaunchCommand: app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${app.getAppPath()}"`,
      relaunchDisplayName: app.getName(),
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 字号设置存的是缩放比例（0.9–1.2），首屏之前就应用，避免打开时先闪一下小字
  const savedZoom = Number(readUiState().ui_prefs?.zoom);
  if (Number.isFinite(savedZoom) && savedZoom >= 0.9 && savedZoom <= 1.2) window.webContents.setZoomFactor(savedZoom);
  window.webContents.on('will-navigate', (event, url) => { if (url !== indexUrl) event.preventDefault(); });
  const { createCommunity } = await import('./desktop/community.js');
  const { createStore } = await import('./desktop/store.js');
  const { createEffectFrames } = require('./desktop/effect-frames.cjs');
  const effectFrames = createEffectFrames({ parent: window });
  const store = createStore({ host, window, pluginsDir: userPluginsDir, url: pluginStoreIndexUrl, fetchImpl: storeFetch });
  const community = createCommunity({ electron, host, root: __dirname, dataDir: app.getPath('userData'), window, isMainDocument,
    pluginsDir: userPluginsDir, catalog: store.catalog });
  store.attach(community);
  await community.restore();
  window.once('closed', () => { community.close(); effectFrames.close(); app.quit(); });
  window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    let allowed = community.allowFrameRequest(details);
    if (details.frame?.url?.startsWith('plugin:')) {
      callback({ cancel: !allowed && !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(details.url) });
      return;
    }
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(details.url) || details.url.startsWith('blob:file:')) allowed = true;
    if (details.url.startsWith('file:')) {
      try {
        const relative = path.relative(__dirname, fileURLToPath(details.url));
        allowed = relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      } catch {}
    }
    callback({ cancel: !allowed });
  });
  const handlers = {
    snapshot: ({ view }) => host.snapshot({ view }),
    pickPath: ({ kind, defaultPath }) => choosePath(kind, defaultPath),
    invoke: ({ pluginId, command, payload }) => host.invoke(pluginId, command, payload),
    async effectFrame({ id, level, reducedMotion, payload }) {
      // 代码与图片留在主进程，避免超过通用 IPC 限额，也不接受渲染进程提交的任意脚本。
      const { code, assets } = await host.invoke('celebration', 'effect.code', { id, level, forFrame: true });
      return effectFrames.create({ code, assets, level, reducedMotion, payload });
    },
    releaseEffectFrame: ({ token }) => effectFrames.release(token),
    setEnabled: ({ pluginId, enabled }) => host.setEnabled(pluginId, enabled),
    uninstall: ({ pluginId, deleteData }) => host.uninstall(pluginId, { deleteData }),
    reinstall: ({ pluginId }) => host.reinstall(pluginId),
    pluginStoreIndex: () => store.index(),
    installFromStore: (request) => store.install(request),
    approveInstall: (request) => store.approve(request),
    revokePluginApproval: ({ pluginId, request }) => host.revokeApproval(pluginId, request),
    setPluginConfig: ({ pluginId, config }) => host.setPluginConfig(pluginId, config),
    // 求职数据只读层：返回 {ok,data} 或 {ok:false,error}，由 preload 原样交给渲染进程。
    async dashboardApi({ path: target }) {
      const api = await getDashboardApi();
      if (!api) return { ok: false, error: dashboardError ? dashboardError.message : '读取层不可用' };
      if (target.startsWith('/inbox-index?')) {
        try {
          const { inboxPage } = await import('./shared/inbox-index.js');
          const params = new URLSearchParams(target.split('?')[1]);
          const store = (await host.exportState()).plugins?.['mail-workflow'];
          const tables = store?.enabled === false || params.get('plugin') !== '1' ? null : store?.data?.database?.tables;
          await getDashboardApi();
          return { ok: true, data: inboxPage(dashboardDb, tables, params) };
        } catch (error) { return { ok: false, error: error.message }; }
      }
      return api(target);
    },
    // 求职数据写入层：只接受白名单操作名，写库前已做一次备份。
    async localExtraction(request) {
      const { localExtraction } = await import('./shared/local-extraction.js');
      return localExtraction(request);
    },
    async dashboardWrite({ operation, payload }) {
      const api = await getDashboardWriteApi();
      if (!api) return { ok: false, error: dashboardWriteError ? dashboardWriteError.message : '写入层不可用' };
      if (['event.time','event.status','event.delete','event.verify'].includes(operation)) {
        const db = dashboardWriterDb;
        const link = db.prepare("SELECT 1 FROM sqlite_master WHERE name='synced_events'").get()
          && db.prepare('SELECT s.* FROM synced_events s JOIN events e ON e.id=s.local_id AND e.message_id=s.message_id WHERE e.id=?').get(Number(payload.id));
        if (link) {
          try {
            const source = (await host.exportState()).plugins?.['mail-workflow']?.data?.database?.tables?.events?.find(row => row.id === link.plugin_id && row.message_id === link.message_id);
            if (!source) throw new Error('邮件来源已变化，请刷新后重试');
            await host.invoke('mail-workflow', operation, { ...payload, id: link.plugin_id });
            await syncMailPlugin('手动修改安排');
            await reconcileGrowth(operation);
            return { ok: true, data: { id: payload.id } };
          } catch (error) { return { ok:false, error:error.message }; }
        }
      }
      const result = await api(operation, payload);
      if (result?.ok) await reconcileGrowth(operation);
      return result;
    },
    // 从 web 端数据导入客户端自己的库；源库只读，覆盖前先备份客户端现有库。
    async dashboardImport({ source, overwrite = false }) {
      try {
        const { resolveDashboardDatabase } = await import('./shared/dashboard-read.js');
        const { importFromWebDatabase } = await import('./shared/dashboard-import.js');
        const roots = [__dirname, path.dirname(process.execPath)];
        const target = dashboardFile || resolveDashboardDatabase({ roots, fallback: path.join(app.isPackaged ? app.getPath('userData') : __dirname, 'data', 'workbench.db') });
        const result = importFromWebDatabase({ source: path.resolve(String(source || '')), target, overwrite });
        // 库文件被替换后，读写层要重新建立连接（旧句柄必须先关，否则会继续指向被替换的文件）
        closeDashboardConnections();
        dashboardFile = target;
        return { ok: true, data: result };
      } catch (error) { return { ok: false, error: error.message || '导入失败' }; }
    },
    uiSave: ({ key, value }) => writeUiState(key, value),
    // 界面字号：整页缩放，字号/行高/间距一起变，比单独放大 font-size 更稳
    uiZoom: ({ factor }) => {
      const safe = Math.min(1.2, Math.max(0.9, Number(factor) || 1));
      if (!window.isDestroyed()) window.webContents.setZoomFactor(safe);
      return safe;
    },
    async setPreferences({ preferences }) {
      if (preferences?.nativeNotifications === true) await desktopNotifications.prepare();
      return host.setPreferences(preferences);
    },
    async testNotification() {
      const state = await host.snapshot();
      const result = await desktopNotifications.deliver({ title: 'Archisles · 通知测试', body: '这是一条测试通知。任务完成后，也会通过这个渠道提醒你。' }, state.preferences.nativeNotifications);
      host.recordLog(['shown', 'unconfirmed'].includes(result.status) ? 'info' : 'warn', `Windows 通知测试：${result.message || result.status}`);
      return result;
    },
    markRead: ({ id, read }) => host.markNotificationsRead(id, read),
    openDataDirectory: () => shell.openPath(app.getPath('userData')),
    // 渲染进程里的外链一律交给系统浏览器；只放行 http/https，不接受 file: 与自定义协议。
    async openExternal({ url }) {
      const parsed = new URL(String(url || ''));
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('只支持打开 http/https 链接');
      await shell.openExternal(parsed.href);
      return parsed.href;
    },
    async exportBackup() {
      const result = await dialog.showSaveDialog(window, { title: '导出工作台备份', defaultPath: `Archisles-备份-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'JSON 备份', extensions: ['json'] }] });
      if (result.canceled || !result.filePath) return false;
      const target = path.resolve(result.filePath);
      if (path.extname(target).toLowerCase() !== '.json' ||
        ['state.json', 'state.previous.json', 'ui-state.json', 'restore.pending.json'].some(name =>
          target.toLowerCase() === path.join(localDir, name).toLowerCase())) throw new Error('请选择独立的 JSON 备份文件');
      const business = dashboardFile || (existsSync(localBusiness) ? localBusiness : null);
      const backup = makeBackup(localDir, await host.exportState(), business);
      const scratch = target + '.' + require('node:crypto').randomUUID() + '.tmp';
      try {
        await writeFile(scratch, JSON.stringify(backup), { encoding: 'utf8', flag: 'wx', flush: true });
        await rename(scratch, target);
      } finally { await unlink(scratch).catch(() => {}); }
      return true;
    },
    async importBackup() {
      if (backupImporting) throw new Error('正在导入备份，请稍候');
      const picked = await dialog.showOpenDialog(window, { title: '导入工作台备份', properties: ['openFile'], filters: [{ name: 'JSON 备份', extensions: ['json'] }] });
      if (picked.canceled || !picked.filePaths[0]) return { status: 'cancelled' };
      const source = path.resolve(picked.filePaths[0]);
      let incoming;
      try { incoming = JSON.parse(readFileSync(source, 'utf8')); }
      catch { throw new Error('备份文件不是有效的 JSON'); }
      const parsed = parseBackup(incoming);
      const pluginCount = Object.keys(parsed.state.plugins).length;
      if (parsed.business) {
        const { resolveDashboardDatabase } = await import('./shared/dashboard-read.js');
        const configured = dashboardFile || resolveDashboardDatabase({
          roots: [__dirname, path.dirname(process.execPath)], fallback: localBusiness });
        if (path.resolve(configured).toLowerCase() !== localBusiness.toLowerCase()) {
          throw new Error('当前业务库使用自定义路径。为避免覆盖外部数据库，完整恢复仅允许使用客户端默认数据目录。');
        }
      }
      const scope = parsed.business ? '含业务库、界面及社区私有数据' : parsed.community ? '含界面及社区私有数据，保留当前业务库' : '旧版 JSON，仅替换内置状态，保留当前业务库与社区私有数据';
      const confirm = await dialog.showMessageBox(window, {
        type: 'warning', title: '导入备份', defaultId: 0, cancelId: 0,
        buttons: ['取消', '导入并重启'],
        message: `将用这份备份替换当前数据（${pluginCount} 个插件）？`,
        detail: `${scope}。插件授权将失效。当前数据会先备份到用户目录，导入完成后应用自动重启。\n来源：${source}`
      });
      if (confirm.response !== 1) return { status: 'cancelled' };
      if (backupImporting) throw new Error('正在导入备份，请稍候');
      backupImporting = true;
      let before;
      try {
        clearTimeout(mirrorTimer);
        community.close();
        await host.close();
        closeDashboardConnections();
        before = restoreBackup(localDir, incoming);
      } catch (error) {
        throw new Error('导入失败，将重新启动。' + error.message);
      } finally {
        setTimeout(() => { app.relaunch(); app.exit(0); }, 900);
      }
      return { status: 'imported', backup: before };
    },
    async localGuide() {
      const { buildLocalGuide } = await import('./core/local-guide.js');
      return buildLocalGuide({ root: __dirname, appVersion: app.getVersion() });
    },
    async prGuide() {
      const { buildPrGuide, PR_CONFIRMATION_ITEMS, PR_CONFIRMATION_VERSION } = await import('./core/pr-submission.js');
      return { markdown: buildPrGuide(), items: PR_CONFIRMATION_ITEMS, version: PR_CONFIRMATION_VERSION };
    },
    async copyText(request) {
      if (typeof request.text !== 'string' || !request.text || request.text.length > 300000) throw new Error('复制内容无效');
      electron.clipboard.writeText(request.text);
      return true;
    },
  };
  ipcMain.handle('client:request', async (event, request) => {
    try {
      if (!isMainDocument(event)) throw new Error('请求来源无效');
      if (backupImporting) throw new Error('正在恢复工作台');
      if (!request || typeof request !== 'object' || JSON.stringify(request).length > 65536 || !Object.hasOwn(handlers, request.type)) throw new Error('请求无效');
      return { ok: true, data: await handlers[request.type](request) };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 启动时同步取一次界面状态，避免首屏先渲染默认值再回填。
  ipcMain.on('ui:load', (event) => { event.returnValue = isMainDocument(event) ? readUiState() : {}; });
  // 首屏之前先把插件里的真实记录并进本地库，否则打开就是克隆过来的旧快照。
  await syncMailPlugin('启动');
  host.subscribe(() => {
    scheduleMailSync();
    if (!window.isDestroyed()) window.webContents.send('client:changed');
  });
  window.once('ready-to-show', () => { if (process.env.CLIENT_TESTING !== '1') window.show(); });
  await window.loadFile(indexPath);
}).catch(async (error) => {
  console.error(error);
  if (process.env.CLIENT_TESTING !== '1') dialog.showErrorBox('工作台启动失败', `${error.message}\n\n已有数据不会被自动清空。`);
  await host?.close(); app.exit(1);
});
