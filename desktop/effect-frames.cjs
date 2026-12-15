const { randomUUID } = require('node:crypto');
const { BrowserWindow, session } = require('electron');

const bootstrap = `import effect from './effect.js';
const data = JSON.parse(document.getElementById('effect-data').textContent);
const root = document.getElementById('root');
try {
  window.__effectCleanup = effect({
    root,
    level: data.level,
    reducedMotion: data.reducedMotion,
    assetUrl: (id) => data.assets[id] || '',
  }, data.payload);
  window.__effectState = 'ready';
} catch (error) {
  window.__effectState = 'error';
  console.error('本地效果初始化失败', error);
}`;

function page(level, reducedMotion, assets, payload) {
  const data = JSON.stringify({ level, reducedMotion, assets, payload }).replaceAll('<', '\\u003c');
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' celebration:; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'">
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:transparent}#root{position:absolute;inset:0;display:grid;place-items:center;padding:40px;pointer-events:none}</style>
<div id="root"></div>
<script type="application/json" id="effect-data">${data}</script>
<script type="module" src="/bootstrap.js"></script>`;
}

function createEffectFrames({ parent }) {
  const frames = new Map();
  let closed = false;
  const place = (win) => {
    if (!parent || parent.isDestroyed()) return;
    const bounds = parent.getBounds();
    win.setBounds(bounds);
  };
  function respond(request, token) {
    try {
      const url = new URL(request.url);
      if (url.protocol !== 'celebration:' || url.host !== token || request.method !== 'GET') return new Response(null, { status: 403 });
      const frame = frames.get(url.hostname);
      if (!frame) return new Response(null, { status: 404 });
      const headers = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self' celebration:; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'",
      };
      if (url.pathname === '/' || url.pathname === '/index.html') {
        return new Response(page(frame.level, frame.reducedMotion, frame.assets, frame.payload), {
          headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === '/bootstrap.js') {
        return new Response(bootstrap, { headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' } });
      }
      if (url.pathname === '/effect.js') {
        return new Response(frame.code, { headers: { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' } });
      }
      return new Response(null, { status: 404 });
    } catch {
      return new Response(null, { status: 400 });
    }
  }
  return {
    async create({ code, level, reducedMotion = false, assets = {}, payload = {} }) {
      if (closed || typeof code !== 'string' || !code || code.length > 512 * 1024) throw new Error('本地效果代码无效或过大');
      if (typeof level !== 'string' || !level) throw new Error('本地效果层级无效');
      const token = randomUUID();
      const data = { code, level, reducedMotion: !!reducedMotion, assets: assets && typeof assets === 'object' ? assets : {}, payload };
      frames.set(token, data);
      while (frames.size > 30) {
        const oldest = frames.keys().next().value;
        frames.get(oldest)?.win?.destroy();
        frames.delete(oldest);
      }
      // 临时分区只注册这次播放所需的三个资源，不改变主窗口会话。
      const isolated = session.fromPartition('effect-' + token, { cache: false });
      const origin = 'celebration://' + token;
      const src = origin + '/index.html';
      isolated.protocol.handle('celebration', request => respond(request, token));
      isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false));
      isolated.setPermissionCheckHandler(() => false);
      isolated.on('will-download', event => event.preventDefault());
      isolated.webRequest.onBeforeRequest((details, callback) => {
        const allowed = (details.resourceType === 'mainFrame' && details.url === src) ||
          (details.resourceType === 'script' && [origin + '/bootstrap.js', origin + '/effect.js'].includes(details.url)) ||
          (['image', 'font'].includes(details.resourceType) && details.url.startsWith('data:'));
        callback({ cancel: !allowed });
      });
      const win = new BrowserWindow({
        parent: parent || undefined, modal: false, frame: false, transparent: true, resizable: false, movable: false,
        focusable: false, skipTaskbar: true, hasShadow: false, show: false, backgroundColor: '#00000000',
        webPreferences: { session: isolated, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true },
      });
      data.win = win;
      place(win);
      win.setIgnoreMouseEvents(true, { forward: true });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', event => event.preventDefault());
      win.webContents.on('will-frame-navigate', event => event.preventDefault());
      win.webContents.on('will-prevent-unload', event => event.preventDefault());
      const destroy = () => { if (!win.isDestroyed()) win.destroy(); };
      win.webContents.once('render-process-gone', destroy);
      const expiry = setTimeout(destroy, 15000);
      const sync = () => place(win);
      parent?.on('move', sync);
      parent?.on('resize', sync);
      win.once('closed', () => {
        parent?.removeListener('move', sync);
        parent?.removeListener('resize', sync);
        clearTimeout(expiry);
        isolated.protocol.unhandle('celebration');
        frames.delete(token);
      });
      let timer;
      try {
        const ready = async () => {
          await win.loadURL(src);
          return win.webContents.executeJavaScript('window.__effectState === "ready"');
        };
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('本地效果初始化超时')), 5000);
        });
        if (!await Promise.race([ready(), timeout]) || closed || win.isDestroyed()) throw new Error('本地效果初始化失败');
        win.showInactive();
        return { token, url: src };
      } catch (error) {
        destroy();
        throw error;
      } finally { clearTimeout(timer); }
    },
    release(token) {
      const frame = frames.get(token);
      frames.delete(token);
      frame?.win?.destroy();
      return !!frame;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const frame of frames.values()) frame.win?.destroy();
      frames.clear();
    },
  };
}

module.exports = { createEffectFrames };