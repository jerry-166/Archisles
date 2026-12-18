const { contextBridge, ipcRenderer, webUtils } = require('electron');
const request = async (type, data = {}) => {
  const result = await ipcRenderer.invoke('client:request', { type, ...data });
  if (!result.ok) throw new Error(result.error);
  return result.data;
};
contextBridge.exposeInMainWorld('workbench', {
  version: process.argv.find(arg => arg.startsWith('--workbench-version='))?.split('=')[1],
  community: (message) => ipcRenderer.invoke('community:page', message),
  onCommunityShortcut: (callback) => { ipcRenderer.on('community:shortcut', (_event, key) => callback(key)); },
  onStoreApproval: callback => { ipcRenderer.on('store:approval', (_event, message) => callback(message)); },
  approveInstall: (token, value) => request('approveInstall', { token, value }),
  installFromStore: (pluginId, rollback = false) => request('installFromStore', { pluginId, rollback }),
  localGuide: () => request('localGuide'),
  prGuide: () => request('prGuide'),
  copyText: (text) => request('copyText', { text }),
  onCommunityInvalidated: callback => { ipcRenderer.on('community:invalidate', (_event, id) => callback(id)); },
  onCommunityChanged: (callback) => { ipcRenderer.on('community:changed', (_event, id) => callback(id)); },
  onCommunityStopped: (callback) => { ipcRenderer.on('community:stopped', (_event, id) => callback(id)); },
  snapshot: (view) => request('snapshot', { view }),
  /** 启动时同步取一次界面状态（主题、头像、通知已读、事项顺序、手账）。 */
  initial: ipcRenderer.sendSync('ui:load'),
  save: (key, value) => request('uiSave', { key, value }),
  /** 界面字号：传 1 表示标准，0.9–1.4 之间由主进程夹取后整页缩放。 */
  setZoom: (factor) => request('uiZoom', { factor }),
  /**
   * 只读访问本地求职数据库；返回 { ok, data } 或 { ok:false, error }，不抛错。
   * 主进程已把路径白名单化，渲染进程不能借此读取任意文件。
   */
  async api(path) {
    const result = await ipcRenderer.invoke('client:request', { type: 'dashboardApi', path });
    if (!result.ok) return { ok: false, error: result.error };
    return result.data;
  },
  /**
   * 写入本地求职数据库；操作名在主进程白名单化，返回 { ok, data } 或 { ok:false, error }，不抛错。
   */
  async write(operation, payload = {}) {
    const result = await ipcRenderer.invoke('client:request', { type: 'dashboardWrite', operation, payload });
    if (!result.ok) return { ok: false, error: result.error };
    return result.data;
  },
  /**
   * 从一份 web 端数据（dashboard.db）导入客户端自己的数据库；覆盖前会先备份客户端现有库。
   * 返回 { ok, data } 或 { ok:false, error }，不抛错。
   */
  async importDatabase(source, overwrite = false) {
    const result = await ipcRenderer.invoke('client:request', { type: 'dashboardImport', source, overwrite });
    if (!result.ok) return { ok: false, error: result.error };
    return result.data;
  },
  run: (pluginId, command, payload = {}) => request('invoke', { pluginId, command, payload }),
  effectFrame: (options) => request('effectFrame', options),
  releaseEffectFrame: (token) => request('releaseEffectFrame', { token }),
  setEnabled: (pluginId, enabled) => request('setEnabled', { pluginId, enabled }),
  uninstall: (pluginId, deleteData = false) => request('uninstall', { pluginId, deleteData }),
  reinstall: (pluginId) => request('reinstall', { pluginId }),
  pluginStoreIndex: () => request('pluginStoreIndex'),
  revokePluginApproval: (pluginId, permission) => request('revokePluginApproval', { pluginId, request: permission }),
  setPluginConfig: (pluginId, config) => request('setPluginConfig', { pluginId, config }),
  setPreferences: (preferences) => request('setPreferences', { preferences }),
  testNotification: () => request('testNotification'),
  markRead: (id, read) => request('markRead', { id, read }),
  exportBackup: () => request('exportBackup'),
  importBackup: () => request('importBackup'),
  openDataDirectory: () => request('openDataDirectory'),
  /** 用系统默认浏览器打开外部链接；主进程只放行 http/https。 */
  localExtraction: (kind, text) => request('localExtraction', { kind, text }),
  openExternal: (url) => request('openExternal', { url }),
  pathForFile: (file) => webUtils.getPathForFile(file),
  pickPath: (kind, defaultPath) => request('pickPath', { kind, defaultPath }),
  onChange(handler) {
    const listener = () => handler();
    ipcRenderer.on('client:changed', listener);
    return () => ipcRenderer.removeListener('client:changed', listener);
  },
});
