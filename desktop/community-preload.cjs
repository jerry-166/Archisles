const { contextBridge, ipcRenderer } = require('electron');

let handler;
let seq = 0;
async function call(method, params = {}, parentId = null) {
    const result = await ipcRenderer.invoke('community:runtime', { method, params, parentId, id: String(++seq) });
    if (!result.ok) throw Object.assign(new Error(result.error.code + ' · ' + result.error.message), { code: result.error.code });
    return result.data;
}
contextBridge.exposeInMainWorld('pluginRuntime', {
  call: (method, params) => call(method, params),
  start(callback) {
    if (handler || typeof callback !== 'function') throw new Error('后台只允许注册一次');
    handler = callback;
    ipcRenderer.send('community:ready');
  },
});
ipcRenderer.on('community:command', async (_event, { id, command, payload }) => {
  try {
    const data = await handler(command, payload, (method, params) => call(method, params, id));
    ipcRenderer.send('community:result', { id, ok: true, data });
  } catch (error) {
    const code = ['CALL_CYCLE', 'CALL_DEPTH', 'TIMEOUT', 'FORBIDDEN'].find(c => error?.message?.startsWith(c + ' ·'));
    ipcRenderer.send('community:result', { id, ok: false, code });
  }
});
